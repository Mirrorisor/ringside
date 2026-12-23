/**
 * Ringside fee relayer.
 *
 * Pays SOL fees (and order rent) for fresh trading accounts so they never
 * need SOL from a traceable wallet. The client builds a transaction with the
 * relayer as fee payer, signs its own part, and POSTs it here. The relayer
 * co-signs only if every check passes, then submits it.
 *
 * What stops the relayer from being drained:
 *   1. Program allowlist: Rings (shielded pool, registry), Ringside perps
 *      request/cancel, ATA create-idempotent, SPL Token transfers, and
 *      compute budget. Anything else is refused.
 *   2. The relayer's key may appear in an instruction only where it pays
 *      rent (perps `payer`, Rings transact/merge/register `payer`, ATA `payer`)
 *      or receives a refund. Never as a token authority or a system-transfer
 *      source. An ATA is created only for a sponsored mint and only next to a
 *      settlement claim or a Rings withdrawal of at least the minimum into that very
 *      ATA (the owner can reclaim ATA rent, so it is never sponsored beside an order).
 *   3. Simulation, with signatures verified: the relayer's balance may drop
 *      by at most `maxSpendLamports`, fee included, and the network fee alone
 *      is capped.
 *   4. Limits per trading account, per client (count and lamports a day) and global.
 *
 * Privacy: the relayer sees which trading account it sponsors. It does NOT
 * hide who funded it: Rings funding is currently linkable (the shield-in
 * deposit and the withdrawal name the same owner key, OC-01), so a trading
 * account funded through Rings can be tied to its depositor by anyone reading
 * the chain, relayer or not.
 *
 * What is kept, and for how long (the budget store, memory or Redis):
 *   - per trading account ("a:<address>"): hourly request times (entries count
 *     for an hour; the keys can linger 2 to 3 hours) and lamports spent per UTC
 *     day (kept 2 days);
 *   - per client ("c:<hash>"): the same, where the hash is HMAC(day salt, IP)
 *     truncated, never the IP. The day salt is 32 random bytes written to the
 *     store on first use (not at start) with SET NX and a 26 h expiry, and
 *     re-read every minute, so all instances and restarts that day share it
 *     and, once it expires, the live store cannot recompute the hashes. A
 *     Redis snapshot or backup taken within those 26 h keeps the salt and the
 *     c: keys for good, and the IPv4 space can be brute-forced against them
 *     later: exclude Redis from backups or encrypt them. RELAYER_IP_SECRET (32+
 *     characters, optional) adds a second HMAC layer keyed by a secret.
 *     Memory-only stores use a random in-process salt;
 *   - hourly client entries carry a random member and a score set forward by a
 *     random 1 s to 5 min, written in their own step, so a snapshot cannot
 *     match them to an account's entries by time;
 *   - the daily lamport totals of a client and of an account can still be
 *     matched by amount, especially when one IP uses one account. This is not
 *     hidden;
 *   - the separate sponsor service (sponsor.ts) still writes matching
 *     timestamps for client and user. Known, out of scope here;
 *   - the relayer logs signatures and refusal codes, not IPs.
 *
 * v1 transactions (SIMD-0385) are refused unless RELAYER_ACCEPT_V1=1; set it only where the cluster is known to take them.
 */
import { createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { MetadataStore, MAX_METADATA_BODY } from "./metadata.js";
import { MemoryBudget, RedisBudget, RespClient, recordWithRetry, type BudgetStore } from "./budget.js";
import {
  address,
  AccountRole,
  assertIsFullySignedTransaction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  partiallySignTransaction,
  type Address,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";
import { bigintJson, clientIp, decodeWire, quoteAndSimulate, refuse, rpcRetry, type Accepted, type Ix, type Refusal, type SimulationRpc } from "./txpolicy.js";
import { createHash } from "node:crypto";
import { detectCluster, resolveNetwork } from "./cluster.js";
import { assertNetworkMatches, networkFromEnv, programIdsFromEnv } from "./programids.js";
import { installLogRedaction } from "./logredact.js";

export const PROGRAMS = {
  shieldedPool: address("ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW"),
  userRegistry: address("regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ"),
  perps: address(programIdsFromEnv().perps),
  token: address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
  ata: address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
  computeBudget: address("ComputeBudget111111111111111111111111111111"),
};

const anchorIx = (name: string) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8).toString("hex");
const PERPS_IX = { requestOrder: anchorIx("request_order"), cancelOrder: anchorIx("cancel_order"), claimSettlement: anchorIx("claim_settlement") };

export interface RelayerLimits {
  /** Max network fee (base + priority) per transaction. */
  maxFeeLamports: bigint;
  /** Max total drop in the relayer's balance per transaction, fee and rent included. */
  maxSpendLamports: bigint;
  perAccountPerHour: number;
  perAccountDailyLamports: bigint;
  perClientPerHour: number;
  /** Per-IP (client key) lamports a day, fee and rent included. */
  perClientDailyLamports: bigint;
  globalDailyLamports: bigint;
}

export const DEFAULT_LIMITS: RelayerLimits = {
  maxFeeLamports: 200_000n,
  maxSpendLamports: 5_000_000n, // 0.005 SOL: fee plus one position's rent
  perAccountPerHour: 20,
  perAccountDailyLamports: 20_000_000n, // 0.02 SOL
  perClientPerHour: 60,
  perClientDailyLamports: 50_000_000n, // 0.05 SOL
  globalDailyLamports: 5_000_000_000n, // 5 SOL
};

/** The RPC methods the relayer uses, so tests can pass a fake. */
export type RelayerRpc = SimulationRpc;
export type { Accepted, Refusal };

type Decoded = { ok: true; tx: Transaction; feePayer: Address; instructions: Ix[]; signers: Address[] };

/** Decode and run the static checks. Exported for tests. `v1` set: v1 transactions are accepted, within that fee cap. */
export function inspect(wireBase64: string, relayer: Address, sponsoredMints: readonly Address[] = DEFAULT_SPONSORED_MINTS, minRingsWithdrawal = DEFAULT_RINGS_MIN_SPONSORED_WITHDRAWAL, v1?: { maxFeeLamports: bigint }): Decoded | Refusal {
  const d = decodeWire(wireBase64, relayer, { acceptV1: !!v1 });
  if (!d.ok) return d;
  const { tx, feePayer, instructions } = d;
  // A v1 message states its flat fee, so it is capped here too, before any RPC call (the quoted fee is checked again after).
  if (d.v1) {
    const fee = d.v1.priorityFeeLamports + 5_000n * BigInt(d.signerSlots.length);
    if (fee > v1!.maxFeeLamports) return refuse(403, "fee_too_high", `Network fee ${fee} is over the ${v1!.maxFeeLamports} lamport cap.`, { details: { fee, cap: v1!.maxFeeLamports } });
  }
  for (const [i, ix] of instructions.entries()) {
    const relayerAt = ix.accounts.flatMap((a, j) => (a.address === relayer ? [j] : []));
    const verdict = checkInstruction(ix, relayerAt, instructions, sponsoredMints, minRingsWithdrawal);
    if (verdict) return refuse(403, verdict.code, `Instruction ${i}: ${verdict.message}`, { instruction: i });
  }
  const signers = d.signerSlots.filter((a) => a !== relayer);
  if (signers.length === 0) return refuse(400, "no_signer", "A trading account must sign too.");
  return { ok: true, tx, feePayer, instructions, signers };
}

/** Mainnet USDC: the one mint whose ATAs the relayer sponsors unless `sponsoredMints` says otherwise. */
export const MAINNET_USDC = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const DEFAULT_SPONSORED_MINTS: readonly Address[] = [MAINNET_USDC];

// Rings shielded pool instruction tags (first data byte) and where the fee payer legitimately sits
// in each (SDK interface/instructions: transactAccounts, mergeTransactInstruction, depositAccounts).
const POOL_TAG = { createSplInterface: 7, deposit: 15, transact: 16, mergeTransact: 17 } as const;
// transact: payer is account 0. merge_transact: payer is account 2. deposit and create_spl_interface charge
// the depositor/authority, never the relayer, so the relayer may not appear at all. Anything else
// (createCache, closeCache, ring variants, admin) may not involve the relayer except as fee payer.
const POOL_RELAYER_AT: Record<number, number[]> = { [POOL_TAG.transact]: [0], [POOL_TAG.mergeTransact]: [2] };
// Registry data[0]: 0 register (payer is account 2), 1 set_merge_encryption, 2 update_keys.
const REGISTRY_REGISTER = 0;

type IxLike = { programAddress: Address; data: Uint8Array; accounts: { address: Address; role: AccountRole }[] };
const isSigner = (role: AccountRole) => role === AccountRole.READONLY_SIGNER || role === AccountRole.WRITABLE_SIGNER;

/** The Rings pool's CPI authority: the first of the five settlement accounts of an SPL withdrawal. */
const POOL_CPI_AUTHORITY = address("CaM8DbtJ2mSecgaHYo9xeT7VSKq7AnaqEUm5p7e5LW4a");
/** Smallest Rings withdrawal whose recipient ATA the relayer will create (5 USDC, 6 decimals). */
export const DEFAULT_RINGS_MIN_SPONSORED_WITHDRAWAL = 5_000_000n;

/**
 * Total public SPL withdrawal amount in a Rings transact instruction (`interfaceTransfers`, kind 3).
 * The amount is bound into the proof, so the pool rejects data that lies about it. Layout of the data:
 * tag u8, expiry u64, txViewingPk 33, salt 16, count u8, then per transfer kind u8, amount u64 LE and,
 * for the SPL kinds (2, 3), one bump byte. Returns 0 for anything it cannot read.
 */
export function poolSplWithdrawalAmount(data: Uint8Array): bigint {
  const buf = Buffer.from(data);
  let o = 1 + 8 + 33 + 16;
  if (buf.length <= o) return 0n;
  const n = buf[o++]!;
  let total = 0n;
  for (let i = 0; i < n; i++) {
    if (o + 9 > buf.length) return 0n;
    const kind = buf[o]!;
    const amount = buf.readBigUInt64LE(o + 1);
    o += 9;
    if (kind === 2 || kind === 3) o += 1;
    if (kind === 3) total += amount;
  }
  return total;
}

/**
 * The recipient token account of a Rings SPL withdrawal: the settlement block is
 * [cpi authority, mint, spl interface, recipient token account, token program], so the account is
 * two after the mint (mint k, interface k+1, recipient k+2, token program k+3), which must follow the pool's CPI authority and precede the token program.
 */
function poolWithdrawalRecipient(o: IxLike, mint: Address): Address | undefined {
  const k = o.accounts.findIndex((a, j) => a.address === mint && o.accounts[j - 1]?.address === POOL_CPI_AUTHORITY && o.accounts[j + 3]?.address === PROGRAMS.token);
  return k < 0 ? undefined : o.accounts[k + 2]!.address;
}

/**
 * CreateIdempotent costs the payer rent that the owner can reclaim by closing the ATA, so any
 * sponsorship can be farmed in a create/close loop. It is sponsored only for an allowed mint and only
 * where the transaction itself moves real value into the account that cannot be had without cost:
 *   - a claim_settlement signed by the ATA's owner (pays out a stranded ADL payout), or
 *   - a Rings withdrawal of at least `minRingsWithdrawal` whose recipient token account is this ATA.
 * An order (request_order) is NOT a reason: the user pays for the ATA of their own order.
 */
function ataVerdict(ix: IxLike, all: IxLike[], mints: readonly Address[], minRingsWithdrawal: bigint): { code: string; message: string } | null {
  const [, ata, owner, mint, , tokenProgram] = ix.accounts;
  if (!ata || !owner || !mint || tokenProgram?.address !== PROGRAMS.token) return { code: "ata_instruction", message: "malformed CreateIdempotent" };
  if (!mints.includes(mint.address)) return { code: "ata_mint", message: "ATA rent is sponsored only for the market's USDC mint" };
  const paired = all.some((o) => {
    if (o.programAddress === PROGRAMS.perps) {
      const hex = Buffer.from(o.data.subarray(0, 8)).toString("hex");
      return hex === PERPS_IX.claimSettlement && o.accounts[0]?.address === owner.address && isSigner(o.accounts[0].role);
    }
    if (o.programAddress === PROGRAMS.shieldedPool && o.data[0] === POOL_TAG.transact) {
      return poolWithdrawalRecipient(o, mint.address) === ata.address && poolSplWithdrawalAmount(o.data) >= minRingsWithdrawal;
    }
    return false;
  });
  return paired ? null : { code: "ata_unpaired", message: "an ATA is sponsored only with a settlement claim or a Rings withdrawal of at least the minimum, into that account" };
}

function checkInstruction(ix: IxLike, relayerAt: number[], all: IxLike[] = [], mints: readonly Address[] = DEFAULT_SPONSORED_MINTS, minRingsWithdrawal = DEFAULT_RINGS_MIN_SPONSORED_WITHDRAWAL): { code: string; message: string } | null {
  const hex = Buffer.from(ix.data.subarray(0, 8)).toString("hex");
  switch (ix.programAddress) {
    case PROGRAMS.shieldedPool:
      return onlyAt(relayerAt, POOL_RELAYER_AT[ix.data[0] ?? -1] ?? [], "the relayer may only be the fee payer of this Rings instruction");
    case PROGRAMS.userRegistry:
      return onlyAt(relayerAt, ix.data[0] === REGISTRY_REGISTER ? [2] : [], "the relayer may only pay for a registration");
    case PROGRAMS.perps:
      if (hex === PERPS_IX.requestOrder) return onlyAt(relayerAt, [1], "the relayer may only be the rent payer");
      if (hex === PERPS_IX.cancelOrder) return onlyAt(relayerAt, [3], "the relayer may only receive the rent refund");
      // An ADL payout credited to a flat position (RT-02): paid to the owner, no rent, no relayer account.
      if (hex === PERPS_IX.claimSettlement) return onlyAt(relayerAt, [], "the relayer cannot appear in claim_settlement");
      return { code: "perps_instruction", message: "only request_order, cancel_order and claim_settlement are sponsored" };
    case PROGRAMS.ata: {
      if (ix.data.length !== 1 || ix.data[0] !== 1) return { code: "ata_instruction", message: "only CreateIdempotent is sponsored" };
      const pos = onlyAt(relayerAt, [0], "the relayer may only pay for the account");
      if (pos) return pos;
      // Not paid by the relayer (the user pays their own rent): nothing to protect.
      return relayerAt.length ? ataVerdict(ix, all, mints, minRingsWithdrawal) : null;
    }
    case PROGRAMS.token: {
      // Transfer (3) or TransferChecked (12), never with the relayer as authority.
      if (ix.data[0] !== 3 && ix.data[0] !== 12) return { code: "token_instruction", message: "only token transfers are sponsored" };
      return relayerAt.length ? { code: "relayer_authority", message: "the relayer cannot appear in a token transfer" } : null;
    }
    case PROGRAMS.computeBudget:
      return relayerAt.length ? { code: "relayer_account", message: "unexpected relayer account" } : null;
    default:
      return { code: "program", message: `program ${ix.programAddress} is not sponsored` };
  }
}

function onlyAt(relayerAt: number[], allowed: number[], message: string) {
  return relayerAt.every((j) => allowed.includes(j)) ? null : { code: "relayer_position", message };
}

// ---------------------------------------------------------------------------
// Rate limits and budgets: MemoryBudget (one instance) or RedisBudget (shared)
// ---------------------------------------------------------------------------

/** Fee recovery: each sponsored transaction must pay the treasury at least `minAmount` (token base units). */
export interface FeeRecovery {
  /** The treasury's token account that must receive the transfer. */
  treasury: Address;
  minAmount: bigint;
}

/** The token amount a Transfer (3) or TransferChecked (12) sends to `dest`, else 0. */
export function amountTo(ix: { programAddress: Address; data: Uint8Array; accounts: { address: Address }[] }, dest: Address): bigint {
  if (ix.programAddress !== PROGRAMS.token || ix.data.length < 9) return 0n;
  const destIndex = ix.data[0] === 3 ? 1 : ix.data[0] === 12 ? 2 : -1;
  if (destIndex < 0 || ix.accounts[destIndex]?.address !== dest) return 0n;
  return Buffer.from(ix.data).readBigUInt64LE(1);
}

/**
 * Screening through an HTTP service: POST { addresses } → { allowed: boolean }.
 * Answers are cached for an hour. Any error, timeout or unexpected answer
 * refuses (fails closed).
 */
export function httpScreen(url: string, apiKey?: string, fetchImpl: typeof fetch = fetch) {
  const cache = new Map<string, { allowed: boolean; at: number }>();
  return async (addresses: Address[]): Promise<boolean> => {
    const key = [...addresses].sort().join(",");
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 3_600_000) return hit.allowed;
    try {
      const r = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ addresses }),
        signal: AbortSignal.timeout(5_000),
      });
      const body = (await r.json()) as { allowed?: unknown };
      const allowed = r.ok && body.allowed === true;
      cache.set(key, { allowed, at: Date.now() });
      return allowed;
    } catch {
      return false;
    }
  };
}

export interface RelayerOptions {
  limits?: Partial<RelayerLimits>;
  /** Where counts and spend live; defaults to this process's memory. */
  budget?: BudgetStore;
  feeRecovery?: FeeRecovery;
  /** Optional compliance screen on the accounts being sponsored. */
  screen?: (accounts: Address[]) => Promise<boolean>;
  /** Mints whose ATAs the relayer may create (the perps market's USDC). Defaults to mainnet USDC. */
  sponsoredMints?: readonly Address[];
  /** Smallest Rings withdrawal whose recipient ATA is created (base units). Default 5 USDC. */
  ringsMinWithdrawal?: bigint;
  /** Sponsor v1 transactions (SIMD-0385) too. Off until the cluster is known to take them. */
  acceptV1?: boolean;
  /** Optional second layer for client keys: HMAC(HMAC(secret, day salt), ip). At least 32 characters. */
  ipSecret?: string;
}

/**
 * The mints to sponsor ATAs for: SPONSORED_MINTS (comma list, or "none" for no ATA sponsorship) if set, else mainnet USDC on a mainnet
 * cluster. A devnet market has its own mint, so there it must be set; undefined means refuse to start.
 */
export function sponsoredMintsFor(network: "mainnet" | "devnet", env: string | undefined): Address[] | undefined {
  // "none" is an explicit empty list: no ATA is ever sponsored (launchpad-only deployments have no market mint).
  if (env?.trim().toLowerCase() === "none") return [];
  if (env && env.trim()) return env.split(",").map((m) => address(m.trim()));
  return network === "mainnet" ? [MAINNET_USDC] : undefined;
}

const SALT_REFRESH_MS = 60_000;

export class Relayer {
  readonly limits: RelayerLimits;
  private budget: BudgetStore;
  private salt?: { day: number; bytes: Uint8Array; at: number };

  constructor(private rpc: RelayerRpc, readonly signer: KeyPairSigner, private opts: RelayerOptions = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
    this.budget = opts.budget ?? new MemoryBudget();
    if (opts.ipSecret !== undefined && opts.ipSecret.length < 32) throw new Error("ipSecret (RELAYER_IP_SECRET) must be at least 32 characters");
  }

  /**
   * Rotating HMAC of a client identifier (IP), as a limit key. The salt is the store's random salt for
   * the UTC day (see the header), fetched on the first call of a day and on start. With `ipSecret` the
   * key is HMAC(HMAC(secret, salt), ip). The IP itself is never stored.
   */
  async clientKey(ip: string): Promise<string> {
    const day = Math.floor(Date.now() / 86_400_000);
    // Re-read at least every minute, so instances converge on the store's salt even if Redis lost the key.
    if (this.salt?.day !== day || Date.now() - this.salt.at > SALT_REFRESH_MS) this.salt = { day, bytes: await this.budget.daySalt(day), at: Date.now() };
    const key = this.opts.ipSecret ? createHmac("sha256", this.opts.ipSecret).update(this.salt.bytes).digest() : this.salt.bytes;
    return "c:" + createHmac("sha256", key).update(ip).digest("hex").slice(0, 32);
  }

  get feeRecovery() {
    return this.opts.feeRecovery;
  }

  async sponsor(wireBase64: string, client: string): Promise<Accepted | Refusal> {
    const L = this.limits;
    const d = inspect(wireBase64, this.signer.address, this.opts.sponsoredMints ?? DEFAULT_SPONSORED_MINTS, this.opts.ringsMinWithdrawal ?? DEFAULT_RINGS_MIN_SPONSORED_WITHDRAWAL, this.opts.acceptV1 ? this.limits : undefined);
    if (!d.ok) return d;
    const { tx, signers } = d;

    const fr = this.opts.feeRecovery;
    if (fr && fr.minAmount > 0n) {
      const paid = d.instructions.reduce((sum, ix) => sum + amountTo(ix, fr.treasury), 0n);
      if (paid < fr.minAmount) return refuse(402, "fee_recovery", `Include a transfer of at least ${fr.minAmount} to ${fr.treasury} (the sponsorship fee).`);
    }

    // Limits before any RPC call.
    const keys = [...signers.map((s) => `a:${s}`), client];
    for (const s of signers) {
      if ((await this.budget.countLastHour(`a:${s}`)) >= L.perAccountPerHour) return refuse(429, "account_rate", "Too many requests for this account. Try later.");
      if ((await this.budget.spentToday(`a:${s}`)) + L.maxSpendLamports > L.perAccountDailyLamports) return refuse(429, "account_budget", "This account's daily sponsorship is used up.");
    }
    if ((await this.budget.countLastHour(client)) >= L.perClientPerHour) return refuse(429, "client_rate", "Too many requests. Try later.");
    if ((await this.budget.spentToday(client)) + L.maxSpendLamports > L.perClientDailyLamports) return refuse(429, "client_budget", "This client's daily sponsorship is used up.");
    if ((await this.budget.spentToday("global")) + L.maxSpendLamports > L.globalDailyLamports) return refuse(503, "global_budget", "Sponsorship is paused for today.");
    if (this.opts.screen && !(await this.opts.screen(signers))) return refuse(403, "screened", "This account can't be sponsored.");

    // Sign our slot; every other signature must already be there.
    const signed = await partiallySignTransaction([this.signer.keyPair], tx);
    try {
      assertIsFullySignedTransaction(signed);
    } catch {
      return refuse(400, "missing_signature", "Sign with every required key before sending.");
    }
    const wire = getBase64EncodedWireTransaction(signed);

    const q = await quoteAndSimulate(this.rpc, this.signer.address, signed.messageBytes, wire, L.maxFeeLamports);
    if (!q.ok) return q;
    const { spent } = q;
    if (spent > L.maxSpendLamports) return refuse(403, "spend_too_high", `Would cost the relayer ${spent} lamports (cap ${L.maxSpendLamports}).`);

    const signature = await rpcRetry(() => this.rpc.sendTransaction(wire as never, { encoding: "base64", preflightCommitment: "confirmed" }).send());
    await recordWithRetry(this.budget, [...keys, "global"], spent);
    return { ok: true, signature: signature ?? getSignatureFromTransaction(signed), spentLamports: spent };
  }
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const MAX_BODY = 16 * 1024;

export function createRelayerServer(relayer: Relayer, opts: { allowOrigin?: string; trustProxy?: boolean; metadata?: MetadataStore } = {}) {
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, {
      "content-type": "application/json",
      "access-control-allow-origin": opts.allowOrigin ?? "*",
      "access-control-allow-headers": "content-type",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(body, bigintJson));
  };
  // Rightmost X-Forwarded-For hop: the leftmost is client-controlled.
  const ipOf = (req: IncomingMessage) => clientIp(req, opts.trustProxy ? 1 : 0);

  return createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") return json(res, 204, {});
      if (req.method === "GET" && req.url === "/health") return json(res, 200, { ok: true });
      if (req.method === "GET" && req.url === "/v1/info") {
        return json(res, 200, { relayer: relayer.signer.address, limits: relayer.limits, programs: PROGRAMS, feeRecovery: relayer.feeRecovery ?? null });
      }
      if (opts.metadata && req.method === "GET" && req.url?.startsWith("/v1/metadata/")) {
        const f = opts.metadata.serve(req.url.slice("/v1/metadata/".length));
        if (!f) return json(res, 404, { code: "not_found" });
        res.writeHead(200, { "content-type": f.type, "access-control-allow-origin": "*", "cache-control": "public, max-age=31536000, immutable" });
        return res.end(f.body);
      }
      if (opts.metadata && req.method === "POST" && req.url === "/v1/metadata") {
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const c of req) {
          size += (c as Buffer).length;
          if (size > MAX_METADATA_BODY) return json(res, 413, { code: "body_too_large", message: "Image is limited to 1 MB." });
          chunks.push(c as Buffer);
        }
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return json(res, 400, { code: "bad_json" });
        }
        const out = await opts.metadata.create(body, await relayer.clientKey(ipOf(req)));
        return out.ok ? json(res, 200, { uri: out.uri }) : json(res, out.status, { code: out.code, message: out.message });
      }
      if (req.method === "POST" && req.url === "/v1/sponsor") {
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const c of req) {
          size += (c as Buffer).length;
          if (size > MAX_BODY) return json(res, 413, { code: "body_too_large" });
          chunks.push(c as Buffer);
        }
        let body: { transaction?: unknown };
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return json(res, 400, { code: "bad_json" });
        }
        if (typeof body.transaction !== "string") return json(res, 400, { code: "missing_transaction" });
        const out = await relayer.sponsor(body.transaction, await relayer.clientKey(ipOf(req)));
        if (out.ok) {
          console.log(`[relayer] sponsored ${out.signature} spent=${out.spentLamports}`);
          return json(res, 200, { signature: out.signature, spentLamports: out.spentLamports });
        }
        console.log(`[relayer] refused ${out.code}${out.internal ? `: ${out.internal}` : ""}`);
        return json(res, out.status, { code: out.code, message: out.message });
      }
      return json(res, 404, { code: "not_found" });
    } catch (e) {
      const msg = (e as Error).message;
      console.error(`[relayer] error: ${msg}`);
      if (/429|Too Many Requests/i.test(msg)) return json(res, 503, { code: "rpc_busy", message: "The RPC provider is rate-limiting. Retry shortly." });
      return json(res, 500, { code: "internal" });
    }
  });
}

async function main() {
  installLogRedaction();
  const {
    RPC_URL, RELAYER_KEY, RELAYER_KEYPAIR, PORT, ALLOW_ORIGIN, TRUST_PROXY, PINATA_JWT, PINATA_GATEWAY, METADATA_DIR, PUBLIC_URL, NETWORK,
    REDIS_URL, FEE_RECOVERY_TREASURY, FEE_RECOVERY_MIN, SCREENING_URL, SCREENING_KEY, SPONSORED_MINTS, RINGS_MIN_SPONSORED_WITHDRAWAL, RELAYER_IP_SECRET,
  } = process.env;
  if (!RPC_URL || (!RELAYER_KEY && !RELAYER_KEYPAIR)) {
    console.error("Set RPC_URL and RELAYER_KEY (base58) or RELAYER_KEYPAIR (Solana CLI JSON file). Optional: PORT, ALLOW_ORIGIN, TRUST_PROXY=1");
    process.exit(1);
  }
  const secret = RELAYER_KEYPAIR
    ? Uint8Array.from(JSON.parse((await import("node:fs")).readFileSync(RELAYER_KEYPAIR, "utf8")))
    : new Uint8Array(getBase58Encoder().encode(RELAYER_KEY!));
  const signer = await createKeyPairSignerFromBytes(secret);
  const rpc = createSolanaRpc(RPC_URL);
  // Mainnet safeguards (screening warning, IPFS metadata) follow the RPC's real cluster, not NETWORK alone.
  const net = resolveNetwork(NETWORK, await detectCluster(() => rpc.getGenesisHash().send()));
  if (net.error) {
    console.error(`[relayer] ${net.error}. Refusing to start.`);
    process.exit(1);
  }
  if (net.warning) console.warn(`[relayer] WARNING: ${net.warning}`);
  try { assertNetworkMatches(networkFromEnv(), net.network, "relayer"); } catch (e: any) { console.error(`[relayer] ${e.message} Refusing to start.`); process.exit(1); }
  const isMainnet = net.network === "mainnet";
  if (isMainnet && !SCREENING_URL) console.warn("[relayer] WARNING: mainnet without SCREENING_URL — sponsored accounts are not screened");
  // The perps market's USDC mint(s): mainnet USDC on mainnet; any other cluster must name them.
  const sponsoredMints = sponsoredMintsFor(net.network, SPONSORED_MINTS);
  if (!sponsoredMints) {
    console.error(`[relayer] ${net.network} cluster: set SPONSORED_MINTS to the perps market's USDC mint (comma separated), or to "none" for a launchpad-only deployment. Refusing to start rather than refusing every ATA.`);
    process.exit(1);
  }
  if (process.env.RELAYER_IP_SALT) console.warn("[relayer] RELAYER_IP_SALT is set but ignored: it was replaced by RELAYER_IP_SECRET (optional, 32+ characters). The per-IP salt is now random and kept in the budget store.");
  if (RELAYER_IP_SECRET && RELAYER_IP_SECRET.length < 32) { console.error("[relayer] RELAYER_IP_SECRET must be at least 32 characters. Refusing to start."); process.exit(1); }
  if (!REDIS_URL) console.warn("[relayer] no REDIS_URL: the per-IP salt and limits live in this process and reset on restart");
  const relayer = new Relayer(rpc as unknown as RelayerRpc, signer, {
    budget: REDIS_URL ? new RedisBudget(new RespClient(REDIS_URL)) : new MemoryBudget(),
    feeRecovery: FEE_RECOVERY_TREASURY ? { treasury: address(FEE_RECOVERY_TREASURY), minAmount: BigInt(FEE_RECOVERY_MIN ?? "10000") } : undefined,
    screen: SCREENING_URL ? httpScreen(SCREENING_URL, SCREENING_KEY) : undefined,
    sponsoredMints,
    ipSecret: RELAYER_IP_SECRET || undefined,
    // Also sponsor v1 transactions; only where the cluster is known to take them.
    acceptV1: process.env.RELAYER_ACCEPT_V1 === "1",
    ringsMinWithdrawal: RINGS_MIN_SPONSORED_WITHDRAWAL ? BigInt(RINGS_MIN_SPONSORED_WITHDRAWAL) : undefined,
  });
  console.log(`[relayer] limits in ${REDIS_URL ? "Redis (shared)" : "memory (single instance)"}; fee recovery ${FEE_RECOVERY_TREASURY ? `${FEE_RECOVERY_MIN ?? "10000"} to ${FEE_RECOVERY_TREASURY}` : "off"}; screening ${SCREENING_URL ? "on" : "off"}`);
  const metadata = new MetadataStore({
    pinataJwt: PINATA_JWT, gateway: PINATA_GATEWAY, localDir: METADATA_DIR, publicUrl: PUBLIC_URL, mainnet: isMainnet,
  });
  console.log(`[relayer] token metadata: ${PINATA_JWT ? "IPFS via Pinata" : isMainnet ? "NOT CONFIGURED (set PINATA_JWT)" : "local store (devnet)"}`);
  createRelayerServer(relayer, { allowOrigin: ALLOW_ORIGIN, trustProxy: TRUST_PROXY === "1", metadata }).listen(Number(PORT ?? 8787), () =>
    console.log(`[relayer] ${signer.address} listening on :${PORT ?? 8787}`),
  );
}

if (process.argv[1]?.endsWith("relayer.js") || process.argv[1]?.endsWith("relayer.ts")) void main();
