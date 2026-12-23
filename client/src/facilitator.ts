/**
 * Ringside x402 facilitator (agents spec, section 5; A PR4).
 *
 * x402 v2 `exact` payments in USDC on Solana. A resource server (the paid
 * read API, the credit issuer) quotes a price with a one-time nonce, the
 * agent signs a transaction that pays it, and the resource server asks this
 * facilitator to check it (/verify) and to co-sign as fee payer and send it
 * (/settle). The facilitator pays the network fee only.
 *
 * Checks, each a refusal with a reason (spec section 5):
 *   1. The fee payer is the facilitator and appears in no instruction
 *      (decodeWire and the sponsor's fee-payer verdict).
 *   2. Instructions are only compute budget (unit limit and price under the
 *      caps), one SPL Token TransferChecked of the USDC mint, and one Memo.
 *   3. The transfer goes to the treasury's USDC account for exactly the
 *      quoted amount.
 *   4. The memo is the quote's nonce, and that nonce was never settled
 *      (burned atomically in the spent store at settle).
 *   5. Simulation shows the facilitator's balance drops by the fee only.
 *   6. On mainnet, the paying wallet passes the screen.
 * Plus: the paying wallet signs and is the only other signer, the blockhash
 * is recent, the quote is at least the minimum price, and a daily lamport
 * cap on what the facilitator spends on fees.
 *
 * Only Ringside's own services call it: /verify and /settle take a bearer
 * token (FACILITATOR_TOKEN), unless anonymous mode is on (devnet only).
 * Devnet only until the legal view and the outside audit (decision 9), so
 * main() refuses a mainnet RPC.
 *
 * Logs (spec section 9): the settled signature, amount, payer and nonce.
 * Never what was bought.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  address,
  assertIsFullySignedTransaction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  partiallySignTransaction,
  type Address,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";
import { FileBudget, lockStateFile, MemoryBudget, FilePending, MemoryPending, MemorySpent, FileSpent, RedisBudget, RedisPending, RedisSpent, RespClient, recordWithRetry, type BudgetStore, type PendingStore, type SpentStore } from "./budget.js";
import { DEVNET_GENESIS_HASH, MAINNET_GENESIS_HASH } from "./cluster.js";
import { devnetGate } from "./devnet-gate.js";
import { SPONSOR_PROGRAMS, feePayerVerdict, loadKeypairFile, type SponsorRpc } from "./sponsor.js";
import { bigintJson, decodeWire, quoteAndSimulate, refuse, rpcRetry, type Ix, type Refusal } from "./txpolicy.js";
import { installLogRedaction } from "./logredact.js";

/** CAIP-2 network ids: "solana:" and the first 32 characters of the genesis hash. */
export const X402_NETWORKS = {
  mainnet: `solana:${MAINNET_GENESIS_HASH.slice(0, 32)}`,
  devnet: `solana:${DEVNET_GENESIS_HASH.slice(0, 32)}`,
} as const;

export const MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/** Circle's devnet USDC. */
export const DEVNET_USDC = address("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
export const MAINNET_USDC = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

/** A quote nonce: 16 to 64 base64url characters, chosen by the resource server. */
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;

export interface FacilitatorConfig {
  /** CAIP-2 id of the cluster the RPC serves (X402_NETWORKS). */
  network: string;
  usdcMint: Address;
  usdcDecimals: number;
  /** The treasury wallet (`payTo` in quotes). */
  treasury: Address;
  /** The treasury's USDC token account, where every payment must land. */
  treasuryUsdc: Address;
  /** Smallest quote accepted, in USDC base units. Whether it outweighs the fee (at most maxFeeLamports) depends on the SOL price. */
  minAmount: bigint;
  maxComputeUnits: number;
  maxMicroLamportsPerCu: bigint;
  /** Max network fee (base plus priority) the RPC quotes. */
  maxFeeLamports: bigint;
  /** Lamports the facilitator may spend on fees per UTC day, all instances together when the budget is shared. Counted when the chain charged them. */
  dailyLamports: bigint;
  /** How long a settled nonce stays burned. */
  nonceTtlSeconds: number;
}

export const DEFAULT_LIMITS = {
  minAmount: 1_000n, // 0.001 USDC, the devnet paid-read price (spec section 10)
  maxComputeUnits: 200_000,
  maxMicroLamportsPerCu: 25_000n,
  maxFeeLamports: 15_000n, // two 5k signatures plus at most 5k priority
  dailyLamports: 200_000_000n, // 0.2 SOL
  nonceTtlSeconds: 7 * 86_400,
};

/** x402 v2 PaymentRequirements (the fields this scheme reads). */
export interface PaymentRequirements {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: { feePayer?: string; nonce?: string; [k: string]: unknown };
}

/** x402 v2 PaymentPayload for the Solana exact scheme. */
export interface PaymentPayload {
  x402Version: number;
  resource?: unknown;
  accepted: PaymentRequirements;
  payload: { transaction?: string };
  extensions?: unknown;
}

export type VerifyResponse = { isValid: true; payer: string } | { isValid: false; invalidReason: string; invalidMessage: string; payer?: string };
export type SettleResponse =
  | { success: true; payer: string; transaction: string; network: string; amount: string }
  | { success: false; errorReason: string; errorMessage: string; payer?: string; transaction: string; network: string };

export interface FacilitatorOptions {
  config: Omit<FacilitatorConfig, keyof typeof DEFAULT_LIMITS> & Partial<Pick<FacilitatorConfig, keyof typeof DEFAULT_LIMITS>>;
  spent?: SpentStore;
  /** Sent-but-unconfirmed payments, so a retry can re-poll them. Share it like the spent store. */
  pending?: PendingStore;
  budget?: BudgetStore;
  /** Wallet screening (relayer.ts httpScreen). Required on mainnet. */
  screen?: (addresses: Address[]) => Promise<boolean>;
  /** Kill switch, read on every request. */
  disabled?: () => boolean;
  /** Confirmation wait after sending. */
  confirm?: { timeoutMs?: number; pollMs?: number };
  /**
   * How far back the RPC's signature history reliably reaches (default 1 day; use a history-capable RPC and
   * raise it for longer). A record still unresolved and older than this is never called dropped: the answer
   * stays "unconfirmed" and the nonce stays held. A sweep resolves records long before this. A backstop only: a
   * "not found" also counts only where the node's ledger (minimumLedgerSlot) reaches back to the send slot.
   */
  historyWindowMs?: number;
  /**
   * The RPC node identity pinned at startup (checkRpcNode). With it set, every drop proof reads getIdentity again
   * and answers "unconfirmed" (and calls alert) when it no longer matches: the URL now reaches another node.
   */
  pinnedIdentity?: string;
  /** Least time between two drop proofs of one record (default 30 s). A proof that ends "not proven" is not repeated sooner; the cheap status read still runs on every retry. */
  proofIntervalMs?: number;
  /** Most drop proofs running at once (default 4); past it a record stays unconfirmed until a later try. */
  maxConcurrentProofs?: number;
  /** A block with fewer signatures than this is not proof (0 by default; the service sets 1, as every real block carries vote transactions). */
  minBlockSignatures?: number;
  /** Operator alert for a node that changed under a drop proof (P-H1). Defaults to console.error. */
  alert?: (message: string) => void;
  /** Gap between the two agreeing reads a drop needs (default 1 s), so one lagging node behind a balancer cannot decide alone. */
  dropGapMs?: number;
  /** How long a settle that lost the burn to a twin of the same transaction waits for the twin's record (default 1 s). */
  twinWaitMs?: number;
  now?: () => number;
  /** Settled-payment log line (spec section 9). Defaults to console.log. */
  log?: (line: string) => void;
}

/** payerSig and msgHash bind the record to the exact transaction the payer signed. */
type PendingRecord = { signature: string; payer: string; amount: string; blockhash: string; payerSig: string; msgHash: string;
  /** The network fee, in lamports, added to the day's budget once the transaction is on chain (landed or failed). */
  fee?: string;
  /** An upper bound on the last block height at which this transaction can still land (null if the RPC could not say). */
  lastValid: string | null;
  /** When the payment was first sent (ms). */
  createdAt: number;
  /**
   * A slot at or before the one the transaction can land in (the context slot of the settle-time
   * getLatestBlockhash, read before sending). A "not found" proves nothing unless the node's ledger reaches
   * back to it. Absent or null: a drop can never be proven.
   */
  sendSlot?: string | null;
  /**
   * The final outcome, once resolved, kept for the nonce's life so late retries never depend on RPC history:
   * landed (a repeat settle returns the same success), dropped or failed (the nonce was released).
   */
  outcome?: "landed" | "dropped" | "failed";
};

const bindOf = (tx: { signatures: Record<string, Uint8Array | null>; messageBytes: Uint8Array }, payer: string) => ({
  payerSig: Buffer.from(tx.signatures[payer] ?? new Uint8Array(0)).toString("base64"),
  msgHash: createHash("sha256").update(tx.messageBytes).digest("base64"),
});

type Checked = { ok: true; payer: Address; nonce: string; amount: bigint; signed: Awaited<ReturnType<typeof partiallySignTransaction>>; wire: string; fee: bigint; blockhash: string; lastValid: bigint | null; sendSlot: bigint | null };

/**
 * Blocks past the stored last valid height before a drop is proven: the bound comes from the newest blockhash
 * one node knew, and a node that lags the one that validated the payer's blockhash would under-estimate it.
 */
const DROP_MARGIN_BLOCKS = 150n;
/** The most blocks a drop proof will read: a blockhash is valid for about 150 blocks, plus the margin. Far more means the window is not trusted. */
const MAX_WINDOW_BLOCKS = 4_096;
const BLOCK_FETCH_CONCURRENCY = 8;

const u32 = (d: Uint8Array, o: number) => Buffer.from(d.buffer, d.byteOffset, d.byteLength).readUInt32LE(o);
const u64 = (d: Uint8Array, o: number) => Buffer.from(d.buffer, d.byteOffset, d.byteLength).readBigUInt64LE(o);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The spent-store key for a quote nonce, scoped to this network. */
export const nonceKey = (network: string, nonce: string) => "x402:" + createHash("sha256").update(`${network}\n${nonce}`).digest("hex");

export class Facilitator {
  readonly config: FacilitatorConfig;
  private spent: SpentStore;
  private pending: PendingStore;
  private budget: BudgetStore;
  private inflightLamports = 0n;
  /** Nonce keys whose first settle is still sending or waiting: no retry may call them dropped meanwhile. */
  private settling = new Set<string>();
  /** A sweep still running: the next interval skips, so sweeps never overlap as concurrent resolvers. */
  private sweeping = false;

  constructor(private rpc: SponsorRpc, readonly signer: KeyPairSigner, private opts: FacilitatorOptions) {
    this.config = { ...DEFAULT_LIMITS, ...opts.config } as FacilitatorConfig;
    this.spent = opts.spent ?? new MemorySpent();
    this.pending = opts.pending ?? new MemoryPending();
    this.budget = opts.budget ?? new MemoryBudget();
    const c = this.config;
    if (c.network === X402_NETWORKS.mainnet && !opts.screen) throw new Error("On mainnet the facilitator needs a wallet screen.");
    if (c.treasury === signer.address || c.treasuryUsdc === signer.address) throw new Error("The treasury must not be the facilitator's fee payer.");
    if (c.minAmount <= 0n) throw new Error("minAmount must be positive.");
  }

  get disabled(): boolean {
    return this.opts.disabled?.() ?? false;
  }

  /** GET /supported (x402 v2). */
  supported() {
    return {
      kinds: [{ x402Version: 2, scheme: "exact", network: this.config.network, extra: { feePayer: this.signer.address } }],
      extensions: [],
      signers: { "solana:*": [this.signer.address] },
    };
  }

  /** The quote's own fields, before touching the transaction. */
  private checkRequirements(payload: PaymentPayload, req: PaymentRequirements): Refusal | { ok: true; amount: bigint; nonce: string; wire: string } {
    const c = this.config;
    if (payload?.x402Version !== 2) return refuse(400, "invalid_x402_version", "Only x402 version 2 is supported.");
    if (!req || req.scheme !== "exact") return refuse(400, "invalid_scheme", "Only the exact scheme is supported.");
    if (req.network !== c.network) return refuse(400, "invalid_network", `This facilitator settles on ${c.network} only.`);
    if (req.asset !== c.usdcMint) return refuse(400, "invalid_asset", "Only USDC is accepted.");
    if (req.payTo !== c.treasury) return refuse(400, "invalid_pay_to", "Payments go to the Ringside treasury only.");
    if (req.extra?.feePayer !== this.signer.address) return refuse(400, "invalid_fee_payer", "The quote must name this facilitator as fee payer.");
    if (typeof req.amount !== "string" || !/^[0-9]{1,20}$/.test(req.amount)) return refuse(400, "invalid_amount", "The amount must be a whole number of USDC base units.");
    const amount = BigInt(req.amount);
    if (amount < c.minAmount || amount > 0xffff_ffff_ffff_ffffn) return refuse(400, "invalid_amount", `The amount must be at least ${c.minAmount} base units.`);
    const nonce = req.extra?.nonce;
    if (typeof nonce !== "string" || !NONCE_RE.test(nonce)) return refuse(400, "invalid_nonce", "The quote needs a nonce of 16 to 64 base64url characters.");
    // The agent must have signed against this very quote.
    const a = payload.accepted;
    if (!a || a.scheme !== req.scheme || a.network !== req.network || a.amount !== req.amount || a.asset !== req.asset || a.payTo !== req.payTo || a.extra?.nonce !== nonce) {
      return refuse(400, "accepted_mismatch", "The payment was made against a different quote.");
    }
    const wire = payload.payload?.transaction;
    if (typeof wire !== "string" || wire.length === 0 || wire.length > 8_192) return refuse(400, "invalid_payload", "Send the signed transaction as payload.transaction (base64).");
    return { ok: true, amount, nonce, wire };
  }

  /** Checks 1 to 4 from the wire alone. Exported for tests. */
  inspect(wire: string, amount: bigint, nonce: string): Refusal | { ok: true; payer: Address; tx: Transaction; blockhash: string } {
    const c = this.config;
    const payer = this.signer.address;
    const d = decodeWire(wire, payer, { feePayerName: "facilitator" });
    if (!d.ok) return d;

    // Signers: the facilitator and exactly one paying wallet, which has signed.
    const others = d.signerSlots.filter((a) => a !== payer);
    if (others.length !== 1) return refuse(400, "signers", "The paying wallet must be the only other signer.");
    const wallet = others[0];
    if (!d.tx.signatures[wallet]) return refuse(400, "missing_signature", "Sign with the paying wallet before sending.");

    let transfer: Ix | undefined;
    let memo: Ix | undefined;
    let limit: number | undefined;
    let price: bigint | undefined;
    for (const [i, ix] of d.instructions.entries()) {
      const v = feePayerVerdict(ix, payer);
      if (v) return refuse(v.status, v.code, `Instruction ${i}: ${v.message}`, { instruction: i });
      if (ix.programAddress === SPONSOR_PROGRAMS.computeBudget) {
        const tag = ix.data[0];
        if (tag === 2 && ix.data.length === 5 && limit === undefined) limit = u32(ix.data, 1);
        else if (tag === 3 && ix.data.length === 9 && price === undefined) price = u64(ix.data, 1);
        else return refuse(400, "compute_budget_instruction", `Instruction ${i}: only one unit limit and one unit price are allowed.`, { instruction: i });
      } else if (ix.programAddress === SPONSOR_PROGRAMS.token) {
        if (transfer) return refuse(400, "extra_transfer", `Instruction ${i}: only one transfer is allowed.`, { instruction: i });
        if (ix.data.length !== 10 || ix.data[0] !== 12 || ix.accounts.length !== 4) {
          return refuse(400, "not_transfer_checked", `Instruction ${i}: the token instruction must be a TransferChecked with no extra signers.`, { instruction: i });
        }
        transfer = ix;
      } else if (ix.programAddress === MEMO_PROGRAM) {
        if (memo) return refuse(400, "extra_memo", `Instruction ${i}: only one memo is allowed.`, { instruction: i });
        memo = ix;
      } else {
        return refuse(403, "program_not_allowed", `Instruction ${i}: program ${ix.programAddress} is not allowed in a payment.`, { instruction: i, details: { program: ix.programAddress } });
      }
    }
    const unitLimit = limit ?? 200_000 * d.instructions.filter((ix) => ix.programAddress !== SPONSOR_PROGRAMS.computeBudget).length;
    if (unitLimit > c.maxComputeUnits) return refuse(403, "compute_units_too_high", `Compute unit limit ${unitLimit} is over the ${c.maxComputeUnits} cap.`);
    if ((price ?? 0n) > c.maxMicroLamportsPerCu) return refuse(403, "priority_fee_too_high", `Priority fee ${price} micro-lamports/CU is over the ${c.maxMicroLamportsPerCu} cap.`);
    if (!transfer) return refuse(400, "no_transfer", "The payment needs one USDC TransferChecked.");
    if (!memo) return refuse(400, "no_memo", "The payment needs a memo with the quote's nonce.");

    // TransferChecked accounts: source, mint, destination, authority.
    const [source, mint, dest, authority] = transfer.accounts.map((a) => a.address);
    if (mint !== c.usdcMint) return refuse(400, "invalid_asset", "The transfer must be USDC.");
    if (transfer.data[9] !== c.usdcDecimals) return refuse(400, "invalid_decimals", "The transfer's decimals do not match USDC.");
    if (dest !== c.treasuryUsdc) return refuse(400, "invalid_destination", "The transfer must go to the treasury's USDC account.");
    if (source === dest) return refuse(400, "invalid_source", "The transfer cannot come from the treasury.");
    if (authority !== wallet) return refuse(400, "invalid_authority", "The paying wallet must own the transfer.");
    if (u64(transfer.data, 1) !== amount) return refuse(400, "invalid_amount", "The transfer must be exactly the quoted amount.", { details: { quoted: amount, paid: u64(transfer.data, 1) } });

    // The memo carries the nonce and nothing else; it may name the paying wallet as signer only.
    if (memo.accounts.some((a) => a.address !== wallet)) return refuse(400, "invalid_memo", "The memo may name only the paying wallet.");
    if (Buffer.from(memo.data).toString("utf8") !== nonce) return refuse(400, "invalid_memo", "The memo must be the quote's nonce.");

    const compiled = getCompiledTransactionMessageDecoder().decode(d.tx.messageBytes);
    return { ok: true, payer: wallet, tx: d.tx, blockhash: String(compiled.lifetimeToken) };
  }

  /** Everything /verify checks, RPC included; signs but does not send. */
  private async check(payload: PaymentPayload, req: PaymentRequirements, forSettle = false): Promise<Checked | (Refusal & { payer?: string })> {
    const q = this.checkRequirements(payload, req);
    if (!q.ok) return q;
    const s = this.inspect(q.wire, q.amount, q.nonce);
    if (!s.ok) return s;
    const withPayer = (r: Refusal) => ({ ...r, payer: s.payer });

    let used: boolean;
    try {
      used = await this.spent.isSpent(nonceKey(this.config.network, q.nonce));
    } catch (e) {
      return withPayer(refuse(503, "spent_store_unavailable", "Could not check the nonce. Retry shortly.", { internal: String((e as Error)?.message ?? e) }));
    }
    if (used) return withPayer(refuse(409, "nonce_spent", "This quote was already paid. Ask for a new quote."));
    if (this.opts.screen && !(await this.opts.screen([s.payer]))) return withPayer(refuse(403, "screened", "This wallet cannot pay here."));

    const fresh = await rpcRetry(() => this.rpc.isBlockhashValid(s.blockhash as never, { commitment: "confirmed" }).send());
    if (fresh.value !== true) return withPayer(refuse(400, "stale_blockhash", "Use a recent blockhash. Rebuild and resend."));

    const signed = await partiallySignTransaction([this.signer.keyPair], s.tx);
    try {
      assertIsFullySignedTransaction(signed);
    } catch {
      return withPayer(refuse(400, "missing_signature", "Sign with the paying wallet before sending."));
    }
    const wire = getBase64EncodedWireTransaction(signed);
    const sim = await quoteAndSimulate(this.rpc, this.signer.address, signed.messageBytes, wire, this.config.maxFeeLamports);
    if (!sim.ok) return withPayer(sim);
    if (sim.spent > sim.fee) {
      return withPayer(refuse(403, "spend_too_high", `Would cost the facilitator ${sim.spent} lamports, more than the ${sim.fee} fee.`, { details: { spent: sim.spent, fee: sim.fee } }));
    }
    // The newest blockhash's last valid height bounds this one's: it was made no later than the latest confirmed block.
    // Its context slot is a slot no later than the one this transaction can land in (it is sent after this read).
    let lastValid: bigint | null = null;
    let sendSlot: bigint | null = null;
    if (forSettle) {
      for (let i = 0; i < 3 && (lastValid === null || sendSlot === null); i++) {
        try {
          const latest = await rpcRetry(() => (this.rpc as unknown as { getLatestBlockhash(c: unknown): { send(): Promise<{ context?: { slot?: bigint | number }; value: { lastValidBlockHeight: bigint } }> } }).getLatestBlockhash({ commitment: "confirmed" }).send());
          lastValid = BigInt(latest.value.lastValidBlockHeight);
          sendSlot = latest.context?.slot === undefined || latest.context.slot === null ? null : BigInt(latest.context.slot);
        } catch {
          if (i < 2) await sleep(200);
        }
      }
      // Without both, a drop could never be proven and the nonce would be held for its whole life: send nothing.
      if (lastValid === null || sendSlot === null) return withPayer(refuse(503, "send_failed", "Could not read the chain's current block, so nothing was sent. Retry settle with the same quote."));
    }
    return { ok: true, payer: s.payer, nonce: q.nonce, amount: q.amount, signed, wire, fee: sim.fee, blockhash: s.blockhash, lastValid, sendSlot };
  }

  /** POST /verify: read-only, burns nothing. */
  async verify(payload: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse> {
    if (this.disabled) return { isValid: false, invalidReason: "disabled", invalidMessage: "The facilitator is switched off." };
    const r = await this.check(payload, req);
    if (!r.ok) return { isValid: false, invalidReason: r.code, invalidMessage: r.message, ...(r.payer ? { payer: r.payer } : {}) };
    return { isValid: true, payer: r.payer };
  }

  /** POST /settle: checks again, burns the nonce, co-signs, sends and waits for confirmation. */
  async settle(payload: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    const network = this.config.network;
    const fail = (code: string, message: string, payer?: string, transaction = ""): SettleResponse => ({
      success: false,
      errorReason: code,
      errorMessage: message,
      ...(payer ? { payer } : {}),
      transaction,
      network,
    });
    // A payment already sent is collected before anything that could refuse it (kill switch, fee budget):
    // looking again spends nothing.
    const resumed = await this.resume(payload, req, fail);
    if (resumed) return resumed;
    if (this.disabled) return fail("disabled", "The facilitator is switched off.");

    // Daily fee cap, with the worst case held while this request is in flight.
    const worst = this.config.maxFeeLamports;
    let spentToday: bigint;
    try {
      spentToday = await this.budget.spentToday("global");
    } catch {
      return fail("budget_unavailable", "Could not check the daily fee budget. Retry shortly.");
    }
    if (spentToday + this.inflightLamports + worst > this.config.dailyLamports) return fail("daily_budget", "The facilitator's daily fee budget is used up. Try tomorrow.");
    this.inflightLamports += worst;
    try {
      const r = await this.check(payload, req, true);
      if (!r.ok) {
        // The nonce was burned after this request looked for a stored payment: it may be a twin of this very transaction.
        if (r.code === "nonce_spent") return (await this.twin(payload, req, fail)) ?? fail(r.code, r.message, r.payer);
        return fail(r.code, r.message, r.payer);
      }

      // Atomic burn before sending: of two settles of one quote, only one sends.
      let first: boolean;
      try {
        first = await this.spent.burn(nonceKey(network, r.nonce), this.config.nonceTtlSeconds);
      } catch {
        return fail("spent_store_unavailable", "Could not record the nonce. Retry shortly.", r.payer);
      }
      if (!first) {
        // If the twin that won the burn is sending this very transaction, answer from its record ("unconfirmed",
        // or the success once landed), never "nonce_spent", so a caller does not treat a payment in flight as lost.
        return (await this.twin(payload, req, fail)) ?? fail("nonce_spent", "This quote was already paid. Ask for a new quote.", r.payer);
      }

      // Record the signature before sending, so a retry can find the payment however this request ends.
      const sigKey = nonceKey(network, r.nonce);
      const rec: PendingRecord = { signature: getSignatureFromTransaction(r.signed), payer: r.payer, amount: r.amount.toString(), blockhash: r.blockhash, lastValid: r.lastValid === null ? null : r.lastValid.toString(), sendSlot: r.sendSlot === null ? null : r.sendSlot.toString(), createdAt: this.nowMs(), fee: r.fee.toString(), ...bindOf(r.signed as never, r.payer) };
      try {
        await this.pending.put(sigKey, JSON.stringify(rec), this.config.nonceTtlSeconds);
      } catch {
        await this.release(sigKey);
        return fail("spent_store_unavailable", "Could not record the payment. Retry shortly.", r.payer);
      }

      this.settling.add(sigKey);
      try {
      let signature: string;
      try {
        signature = await rpcRetry(() => this.rpc.sendTransaction(r.wire as never, { encoding: "base64", preflightCommitment: "confirmed" }).send());
      } catch (e) {
        // It may have reached a leader: keep the nonce burned. The fee is counted if it turns out to be on chain.
        return fail("send_failed", "Could not send the payment. Retry settle with the same quote to check again.", r.payer, getSignatureFromTransaction(r.signed));
      }
      signature = signature ?? getSignatureFromTransaction(r.signed);
      if (signature !== rec.signature) {
        rec.signature = signature;
        await this.pending.put(sigKey, JSON.stringify(rec), this.config.nonceTtlSeconds).catch(() => {});
      }

      const outcome = await this.confirm(signature);
      if (outcome === "failed" || outcome === "confirmed") await this.countFee(rec);
      if (outcome === "failed") {
        await this.release(sigKey, { ...rec, outcome: "failed" });
        return fail("transaction_failed", "The payment failed on chain.", r.payer, signature);
      }
      if (outcome !== "confirmed") return fail("unconfirmed", "The payment was sent but is not confirmed yet. Retry settle with the same quote to check again.", r.payer, signature);
      // The record stays (marked confirmed) for the nonce's life: a repeat settle of this very transaction
      // returns the same result, so a lost answer can always be collected again.
      await this.pending.put(sigKey, JSON.stringify({ ...rec, outcome: "landed" }), this.config.nonceTtlSeconds).catch((e) => console.error(`[facilitator] recording a confirmed payment: ${(e as Error)?.message ?? e}`));

      // Spec section 9: signature, amount, payer, nonce. Nothing about what was bought.
      (this.opts.log ?? console.log)(`[facilitator] settled ${JSON.stringify({ signature, amount: r.amount, payer: r.payer, nonce: r.nonce }, bigintJson)}`);
      return { success: true, payer: r.payer, transaction: signature, network, amount: r.amount.toString() };
      } finally {
        this.settling.delete(sigKey);
      }
    } finally {
      this.inflightLamports -= worst;
    }
  }

  /**
   * A settle that lost the nonce to another request: waits briefly for the stored record and answers from it when
   * it is this very transaction (resume). Undefined if no record of this transaction shows up (another payment).
   */
  private async twin(payload: PaymentPayload, req: PaymentRequirements, fail: (code: string, message: string, payer?: string, transaction?: string) => SettleResponse): Promise<SettleResponse | undefined> {
    const until = Date.now() + (this.opts.twinWaitMs ?? 1_000);
    for (;;) {
      const r = await this.resume(payload, req, fail);
      if (r) return r;
      if (Date.now() >= until) return undefined;
      await sleep(25);
    }
  }

  private counted = new Set<string>();
  /** Adds a transaction's fee to the day's budget, once per signature in this process. Only what the chain charged is counted. */
  private async countFee(rec: PendingRecord) {
    if (!rec.fee || this.counted.has(rec.signature)) return;
    if (this.counted.size > 100_000) this.counted.clear();
    this.counted.add(rec.signature);
    await recordWithRetry(this.budget, ["global"], BigInt(rec.fee));
  }

  /** Frees a nonce whose payment is proven not to have landed, so the quote can be paid again. */
  private async release(key: string, tombstone?: PendingRecord) {
    try {
      // The outcome stays readable (7 days) so a late retry of the dead payment is answered from it.
      if (tombstone) await this.pending.put(key, JSON.stringify(tombstone), this.config.nonceTtlSeconds);
      else await this.pending.del(key);
      await this.spent.release?.(key);
    } catch (e) {
      console.error(`[facilitator] releasing nonce: ${(e as Error)?.message ?? e}`);
    }
  }

  /**
   * A settle of a nonce whose first settle ended "unconfirmed". Returns the result once, when the transaction confirms,
   * "transaction_failed" or "transaction_dropped" (and frees the nonce) once it is proven not to land,
   * "unconfirmed" while unknown, and undefined when the nonce has no stored payment (a fresh settle).
   */
  private async resume(payload: PaymentPayload, req: PaymentRequirements, fail: (code: string, message: string, payer?: string, transaction?: string) => SettleResponse): Promise<SettleResponse | undefined> {
    const q = this.checkRequirements(payload, req);
    if (!q.ok) return undefined;
    const key = nonceKey(this.config.network, q.nonce);
    let raw: string | null;
    try {
      raw = await this.pending.get(key);
    } catch {
      return undefined;
    }
    if (!raw) return undefined;
    const rec = JSON.parse(raw) as PendingRecord;
    // Only the payer's own transaction can read the stored result: same message, same signature bytes.
    const s = this.inspect(q.wire, q.amount, q.nonce);
    const b = s.ok && s.payer === rec.payer ? bindOf(s.tx as never, s.payer) : undefined;
    const own = { same: !!b && b.payerSig === rec.payerSig && b.msgHash === rec.msgHash };
    if (!own.same) {
      // Another payer's or another transaction's claim on a live nonce: refused. A dead payment's tombstone does not block a fresh one.
      if (rec.outcome === "dropped" || rec.outcome === "failed") return undefined;
      return fail("nonce_spent", "This quote was already paid.", s.ok ? s.payer : undefined);
    }
    const done = (): SettleResponse => ({ success: true, payer: rec.payer, transaction: rec.signature, network: this.config.network, amount: rec.amount });
    const dead = (code: string, message: string) => fail(code, message, rec.payer, rec.signature);
    // A dead payment's tombstone answers the dead payment itself; any other payment on this nonce is a fresh one.
    if ((rec.outcome === "dropped" || rec.outcome === "failed") && !own.same) return undefined;
    const outcome = await this.resolve(key, rec);
    if (outcome === "landed") return done();
    if (outcome === "dropped") return dead("transaction_dropped", "The payment never landed. Pay a new quote.");
    if (outcome === "failed") return dead("transaction_failed", "The payment failed on chain.");
    return dead("unconfirmed", "The payment is not confirmed yet. Retry settle with the same quote to check again.");
  }

  private nowMs() {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * Resolves a stored payment to its final outcome and stores it for the nonce's life, so late retries never
   * depend on RPC history. Returns "pending" while unknown. Called by a retry (resolve-on-touch) and by sweep().
   * A drop is declared only when: the chain has no trace of the transaction, the node's ledger reaches back
   * to the send slot, the finalized chain is past the last height it could land at (plus a margin), the
   * record is within the history window, and a second read after a short gap agrees on all three. The same
   * proof also shows that the node is still the one pinned at startup (getIdentity) and that its ledger has
   * every block of the landing window, send slot to last valid height, with no gap (P-H1). Anything
   * else, including any RPC error, is pending, and the nonce stays held.
   */
  private async resolve(key: string, rec: PendingRecord): Promise<"landed" | "dropped" | "failed" | "pending"> {
    if (rec.outcome) return rec.outcome;
    // The first settle of this nonce is still waiting: it decides, never a retry or a sweep.
    if (this.settling.has(key)) return "pending";
    // Every outcome is written only over the very record this resolver read: a resolver that read it before a
    // newer payment took the released nonce must not overwrite that payment's record or release its burn.
    const settle = async (outcome: "landed" | "dropped" | "failed") => {
      let cur: PendingRecord | null;
      try {
        const raw = await this.pending.get(key);
        cur = raw ? (JSON.parse(raw) as PendingRecord) : null;
      } catch {
        return "pending" as const;
      }
      if (!cur || cur.signature !== rec.signature || cur.payerSig !== rec.payerSig || cur.msgHash !== rec.msgHash) return outcome === "landed" ? outcome : ("pending" as const);
      if (cur.outcome) return cur.outcome;
      if (outcome !== "dropped") await this.countFee(rec);
      if (outcome === "landed") await this.pending.put(key, JSON.stringify({ ...rec, outcome }), this.config.nonceTtlSeconds).catch((e) => console.error(`[facilitator] recording a confirmed payment: ${(e as Error)?.message ?? e}`));
      else await this.release(key, { ...rec, outcome });
      return outcome;
    };
    const rpcx = this.rpc as unknown as {
      getBlockHeight(c: unknown): { send(): Promise<bigint | number> };
      getSlot(c: unknown): { send(): Promise<bigint | number> };
      getMinimumLedgerSlot(): { send(): Promise<bigint | number> };
      getIdentity(): { send(): Promise<{ identity: string }> };
      getBlocks(a: bigint, b: bigint, c: unknown): { send(): Promise<Array<bigint | number>> };
      getBlock(slot: bigint, c: unknown): { send(): Promise<unknown> };
    };
    const finalizedHeight = async () => BigInt(await rpcRetry(() => rpcx.getBlockHeight({ commitment: "finalized" }).send()));
    // A "not found" is evidence only if this node's ledger reaches back to the send slot. A node with a short
    // history, or one booted from a newer snapshot, has simply not seen it. Read with each not-found, so a
    // failover between the two reads is caught too. A failed call is no proof either.
    const covered = async () => {
      try {
        const min = await rpcRetry(() => rpcx.getMinimumLedgerSlot().send());
        return BigInt(min) <= BigInt(rec.sendSlot as string);
      } catch {
        return false;
      }
    };
    // The node is still the one pinned at startup. Checked inside every proof (P-H1): the startup check cannot
    // see a failover, a re-pointed DNS name or a balancer that sends later reads to another node.
    const sameNode = async () => {
      const pinned = this.opts.pinnedIdentity;
      if (pinned === undefined) return true;
      try {
        const id = String((await rpcRetry(() => rpcx.getIdentity().send())).identity);
        if (id === pinned) return true;
        this.alertNodeChanged(`the RPC node answering is ${id}, not the ${pinned} pinned at startup`);
      } catch {
        /* an unreadable identity proves nothing */
      }
      return false;
    };
    // The direct block scan (P-H1-M): every block from the send slot to the block at lastValid + the drop margin is read
    // and searched for the signature. "listed" is not "present": a block that is listed (rooted) but whose data or
    // transaction statuses are missing would read as "not found" and pass any count check. So any block that fails to
    // fetch, or comes back without its signature list, is no proof; a block that holds the signature is the answer (landed).
    // Heights and parents are checked on the fetched blocks themselves: each block's parent is the previous listed block,
    // the first block's parent lies before the send slot, heights are consecutive, and the last is at or past lastValid + margin.
    // Skipped slots (no block produced) are not holes, so slots are never counted. The window is bounded by the blockhash's
    // validity (about 150 blocks) plus the margin; one that lists far more blocks than that is not proven.
    const scanWindow = async (): Promise<"landed" | "failed" | "clean" | "unproven"> => {
      try {
        const start = BigInt(rec.sendSlot as string);
        const through = BigInt(rec.lastValid as string) + DROP_MARGIN_BLOCKS;
        const fh = await finalizedHeight();
        const fs = BigInt(await rpcRetry(() => rpcx.getSlot({ commitment: "finalized" }).send()));
        if (fh <= through) return "unproven";
        // Slots are at least as many as blocks, so the block at `through` sits at or before this slot (plus slack for the two reads).
        let end = fs - (fh - through) + 32n;
        if (end > fs) end = fs;
        if (end < start) return "unproven";
        const blocks = (await rpcRetry(() => rpcx.getBlocks(start, end, { commitment: "finalized" }).send())).map(BigInt);
        if (blocks.length === 0 || blocks.length > MAX_WINDOW_BLOCKS) return "unproven";
        const cfg = { commitment: "finalized", transactionDetails: "signatures", rewards: false, maxSupportedTransactionVersion: 0 };
        // Streamed: each block's signature list is searched and dropped at once; only its parent and height are kept for the continuity check.
        const parents: bigint[] = new Array(blocks.length);
        const heights: bigint[] = new Array(blocks.length);
        const minSigs = this.opts.minBlockSignatures ?? 0;
        let next = 0, bad = false, hit = -1;
        const worker = async () => {
          while (!bad && hit < 0) {
            const i = next++;
            if (i >= blocks.length) return;
            const blk = (await rpcRetry(() => rpcx.getBlock(blocks[i], cfg).send())) as { blockHeight?: bigint | number | null; parentSlot?: bigint | number; signatures?: string[] } | null;
            if (!blk || !Array.isArray(blk.signatures) || blk.signatures.length < minSigs || blk.blockHeight === null || blk.blockHeight === undefined || blk.parentSlot === undefined) {
              bad = true;
              return;
            }
            if (blk.signatures.includes(rec.signature)) {
              hit = i;
              return;
            }
            parents[i] = BigInt(blk.parentSlot);
            heights[i] = BigInt(blk.blockHeight);
          }
        };
        await Promise.all(Array.from({ length: Math.min(BLOCK_FETCH_CONCURRENCY, blocks.length) }, worker));
        if (hit >= 0) {
          // Found. A transaction in a block can have failed (the fee is charged, nothing moves): only err == null is paid.
          // The block is read again with each transaction's meta; no meta is no answer.
          const full = (await rpcRetry(() => rpcx.getBlock(blocks[hit], { commitment: "finalized", transactionDetails: "accounts", rewards: false, maxSupportedTransactionVersion: 0 }).send())) as { transactions?: Array<{ transaction?: { signatures?: string[] }; meta?: { err?: unknown } | null }> } | null;
          const tx = full?.transactions?.find((t) => t.transaction?.signatures?.includes(rec.signature));
          if (!tx || !tx.meta || typeof tx.meta !== "object" || !("err" in tx.meta)) return "unproven";
          return tx.meta.err === null ? "landed" : "failed";
        }
        if (bad) return "unproven";
        if (parents[0] >= start) return "unproven"; // a block between the send slot and the first listed one is missing
        for (let i = 1; i < blocks.length; i++) {
          if (parents[i] !== blocks[i - 1]) return "unproven";
          if (heights[i] !== heights[i - 1] + 1n) return "unproven";
        }
        return heights[blocks.length - 1] >= through ? "clean" : "unproven";
      } catch {
        return "unproven";
      }
    };
    const first = await this.confirm(rec.signature, true);
    if (first === "confirmed") return settle("landed");
    if (first === "failed") return settle("failed");
    if (first !== "none" || rec.lastValid === null || rec.sendSlot === undefined || rec.sendSlot === null) return "pending";
    if (this.nowMs() - rec.createdAt > (this.opts.historyWindowMs ?? 86_400_000)) return "pending";
    const expired = async () => (await finalizedHeight()) > BigInt(rec.lastValid as string) + DROP_MARGIN_BLOCKS;
    // The drop proof is heavy (a read of every block of the window), so it runs once at a time per record, a finished
    // proof's "not proven" answer is reused for a while, and only so many run at once. The cheap status read above runs every time.
    return this.proveDrop(key, rec.payer, async () => {
      try {
        if (!(await sameNode()) || !(await covered()) || !(await expired())) return "pending";
        // The block scan comes before the last status read, so that read cannot be older than the evidence it is checked against.
        const scan = await scanWindow();
        if (scan === "landed") return settle("landed");
        if (scan === "failed") return settle("failed");
        if (scan !== "clean") return "pending";
        await sleep(this.opts.dropGapMs ?? 1_000);
        const second = await this.confirm(rec.signature, true);
        if (second === "confirmed") return settle("landed");
        if (second === "failed") return settle("failed");
        if (second !== "none" || !(await sameNode()) || !(await covered()) || !(await expired())) return "pending";
      } catch {
        return "pending";
      }
      return settle("dropped");
    });
  }

  private proofs = new Map<string, Promise<"landed" | "dropped" | "failed" | "pending">>();
  private lastProof = new Map<string, number>();
  private proofsRunning = 0;
  /** Single-flight per record, a short memory of "not proven", and a bound on proofs running at once. */
  private proofPayers = new Set<string>();
  private proveDrop(key: string, payer: string, run: () => Promise<"landed" | "dropped" | "failed" | "pending">): Promise<"landed" | "dropped" | "failed" | "pending"> {
    const running = this.proofs.get(key);
    if (running) return running;
    const interval = this.opts.proofIntervalMs ?? 30_000;
    const last = this.lastProof.get(key);
    if (interval > 0 && last !== undefined && Date.now() - last < interval) return Promise.resolve("pending");
    if (this.proofsRunning >= (this.opts.maxConcurrentProofs ?? 4)) return Promise.resolve("pending");
    // One payer holds at most one slot: records signed with nearly expired blockhashes are cheap to make, and many of
    // them must not take every slot from other payers' records. The others wait for their next try.
    if (this.proofPayers.has(payer)) return Promise.resolve("pending");
    this.proofPayers.add(payer);
    this.proofsRunning++;
    const p = run().finally(() => {
      this.proofPayers.delete(payer);
      this.proofsRunning--;
      this.proofs.delete(key);
      if (this.lastProof.size > 10_000) this.lastProof.clear();
      this.lastProof.set(key, Date.now());
    });
    this.proofs.set(key, p);
    return p;
  }

  private lastNodeAlert = 0;
  private alertNodeChanged(detail: string) {
    // One alert a minute at most: a sweep re-proves every open payment each minute.
    const now = Date.now();
    if (now - this.lastNodeAlert < 60_000) return;
    this.lastNodeAlert = now;
    const msg = "RPC node identity changed under a drop proof: " + detail + ". No payment is called dropped until it matches again.";
    if (this.opts.alert) this.opts.alert(msg);
    else console.error("[facilitator] ALERT: " + msg);
  }

  /** Resolves every stored payment that is still open. Run it about once a minute (main does), well inside the RPC history window. */
  async sweep(): Promise<{ checked: number; resolved: number }> {
    let checked = 0, resolved = 0;
    if (this.sweeping) return { checked, resolved };
    this.sweeping = true;
    try {
      for (const [key, raw] of await this.pending.entries("x402:")) {
        if (key.endsWith(":delivered")) continue;
        const rec = JSON.parse(raw) as PendingRecord;
        if (rec.outcome) continue;
        checked++;
        if ((await this.resolve(key, rec)) !== "pending") resolved++;
      }
    } finally {
      this.sweeping = false;
    }
    return { checked, resolved };
  }

  /**
   * Polls a signature. "none" is a clean answer from the RPC that it has no such transaction; "error" is
   * an RPC failure (never proof of anything). A settle waits out the window; a retry checks once with history.
   */
  private async confirm(signature: string, retry = false): Promise<"confirmed" | "failed" | "none" | "unknown" | "error"> {
    const { timeoutMs = 30_000, pollMs = 1_000 } = this.opts.confirm ?? {};
    const deadline = Date.now() + (retry ? 0 : timeoutMs);
    const statuses = this.rpc.getSignatureStatuses as (...a: unknown[]) => { send(): Promise<{ value: Array<{ err?: unknown; confirmationStatus?: string | null } | null> }> };
    try {
      for (;;) {
        const st = (await rpcRetry(() => statuses([signature], ...(retry ? [{ searchTransactionHistory: true }] : [])).send())).value[0];
        const settled = st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized");
        if (st && settled && st.err !== null && st.err !== undefined) return "failed";
        // Paid only when the node says so outright: an err field that is present and null. A status with no err field (a
        // non-conforming layer in front of the node) is neither paid nor evidence of anything: it stays unknown.
        if (st && settled && "err" in st) return "confirmed";
        if (Date.now() >= deadline) return retry && !st ? "none" : "unknown";
        await sleep(pollMs);
      }
    } catch (e) {
      console.error(`[facilitator] confirming ${signature}: ${(e as Error)?.message ?? e}`);
      return "error";
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const MAX_BODY = 32 * 1024;

export interface FacilitatorServerOptions {
  /** Bearer token Ringside's resource servers send. Required unless allowAnonymous (devnet only). */
  token?: string;
  allowAnonymous?: boolean;
}

/** Compares a bearer token in constant time. */
export function bearerMatches(req: IncomingMessage, token: string): boolean {
  const h = req.headers.authorization ?? "";
  const m = /^Bearer (.+)$/.exec(Array.isArray(h) ? h[0] : h);
  if (!m) return false;
  const a = createHash("sha256").update(m[1]).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

export function createFacilitatorServer(f: Facilitator, opts: FacilitatorServerOptions = {}) {
  if (!opts.token && !opts.allowAnonymous) throw new Error("The facilitator needs FACILITATOR_TOKEN; FACILITATOR_ALLOW_ANON=1 is for devnet only.");
  if (opts.token && Buffer.byteLength(opts.token) < 32) throw new Error("FACILITATOR_TOKEN must be at least 32 bytes.");
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body, bigintJson));
  };

  return createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/supported") return json(res, 200, f.supported());
      if (req.method === "GET" && req.url === "/health") return json(res, 200, { ok: true, disabled: f.disabled, feePayer: f.signer.address, network: f.config.network });
      if (req.method === "POST" && (req.url === "/verify" || req.url === "/settle")) {
        if (opts.token && !bearerMatches(req, opts.token)) return json(res, 401, { error: "unauthorized" });
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const c of req) {
          size += (c as Buffer).length;
          if (size > MAX_BODY) return json(res, 413, { error: "body_too_large" });
          chunks.push(c as Buffer);
        }
        let body: { x402Version?: unknown; paymentPayload?: PaymentPayload; paymentRequirements?: PaymentRequirements };
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return json(res, 400, { error: "bad_json" });
        }
        if (!body || typeof body.paymentPayload !== "object" || typeof body.paymentRequirements !== "object") {
          return json(res, 400, { error: "Send { x402Version: 2, paymentPayload, paymentRequirements }." });
        }
        if (req.url === "/verify") return json(res, 200, await f.verify(body.paymentPayload, body.paymentRequirements));
        const out = await f.settle(body.paymentPayload, body.paymentRequirements);
        if (!out.success) console.log(`[facilitator] settle refused ${out.errorReason}`);
        return json(res, 200, out);
      }
      return json(res, 404, { error: "not_found" });
    } catch (e) {
      console.error(`[facilitator] error: ${(e as Error).message}`);
      return json(res, 500, { error: "internal" });
    }
  });
}

/** Hosts whose public URLs are known to spread requests over many nodes. */
const BALANCED_RPC_HOSTS = [/(^|\.)solana\.com$/, /(^|\.)helius-rpc\.com$/, /(^|\.)quiknode\.pro$/, /(^|\.)alchemy\.com$/, /(^|\.)ankr\.com$/, /(^|\.)rpcpool\.com$/, /(^|\.)triton\.one$/, /(^|\.)chainstack\.com$/, /(^|\.)syndica\.io$/, /(^|\.)publicnode\.com$/];

/**
 * The RPC URL's host if it looks like a load-balanced provider pool, else null. The drop proof reads a node's ledger
 * coverage and a transaction's status in separate calls, so both must reach the same node.
 */
export function balancedRpcPool(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  return BALANCED_RPC_HOSTS.some((re) => re.test(host)) ? host : null;
}

// Mainnet needs an operator-run node: a provider endpoint is a pool that can fail over to another node at any time, and the
// drop proof's reads (identity, ledger coverage, blocks, status) must all come from one node whose ledger the operator controls.
const RPC_RULE = "RPC_URL must be one pinned node (never a load-balanced URL) that keeps transaction history (--enable-rpc-transaction-history) and ledger for at least the history window (1 day by default); otherwise a landed payment's drop proof can read the wrong node. The proof re-checks the node's identity and its ledger on every drop, but a provider endpoint can still fail over mid-proof: mainnet needs an operator-run node.";

// ---------------------------------------------------------------------------
// Startup checks: one pinned RPC node with enough ledger, and a shared store for several instances
// ---------------------------------------------------------------------------

/** The RPC reads the startup checks use. */
export type RpcCheckRpc = {
  getIdentity(): { send(): Promise<{ identity: string }> };
  getMinimumLedgerSlot(): { send(): Promise<bigint | number> };
  getBlockTime(slot: bigint, config?: unknown): { send(): Promise<bigint | number | null> };
  getSlot(config?: unknown): { send(): Promise<bigint | number> };
  getSignatureStatuses(sigs: string[], config?: unknown): { send(): Promise<unknown> };
};

export interface RpcCheck {
  ok: boolean;
  /** Why the node cannot be used, if not ok. */
  problems: string[];
  /** Things worth knowing that do not stop the start. */
  notes: string[];
  identity?: string;
}

/** How many times the node's identity is read; two different answers mean the URL reaches more than one node. */
const IDENTITY_READS = 5;

/**
 * Checks at startup that RPC_URL reaches one node that keeps transaction history and whose ledger reaches back
 * at least the history window. The drop proof reads the node's ledger coverage and a transaction's status in
 * separate calls, so they must reach the same node, and a "not found" is evidence only where the ledger covers
 * the send slot.
 * - The node's identity is read several times; two different identities refuse the start.
 * - A host known to be a load-balanced pool is refused unless allowPool is set (then only noted).
 * - A history search that the node refuses (transaction history not enabled) refuses the start.
 * - The oldest block the node keeps must be at least historyWindowMs old.
 */
export async function checkRpcNode(rpc: RpcCheckRpc, opts: { url: string; historyWindowMs?: number; allowPool?: boolean; now?: () => number }): Promise<RpcCheck> {
  const problems: string[] = [];
  const notes: string[] = [];
  const windowMs = opts.historyWindowMs ?? 86_400_000;
  const now = opts.now ?? Date.now;
  const pool = balancedRpcPool(opts.url);
  if (pool) {
    const msg = "RPC_URL host " + pool + " looks like a load-balanced pool, so separate reads can reach different nodes";
    if (opts.allowPool) notes.push(msg + " (allowed by FACILITATOR_ALLOW_RPC_POOL).");
    else problems.push(msg + ". Point RPC_URL at one dedicated node.");
  }
  let identity: string | undefined;
  try {
    const ids = new Set<string>();
    for (let i = 0; i < IDENTITY_READS; i++) ids.add(String((await rpcRetry(() => rpc.getIdentity().send())).identity));
    identity = [...ids][0];
    if (ids.size > 1) problems.push("RPC_URL answered with " + ids.size + " different node identities, so it reaches more than one node. Point it at one dedicated node.");
  } catch (e) {
    problems.push("could not read the RPC node's identity: " + ((e as Error)?.message ?? e));
  }
  try {
    // A signature nobody sent. With history enabled the node answers "not found"; without it, it refuses the search.
    await rpc.getSignatureStatuses(["1".repeat(64)], { searchTransactionHistory: true }).send();
  } catch (e) {
    const m = String((e as Error)?.message ?? e);
    if (/history/i.test(m)) problems.push("the RPC node does not keep transaction history (start it with --enable-rpc-transaction-history).");
    else notes.push("could not check transaction history: " + m);
  }
  try {
    const min = BigInt(await rpcRetry(() => rpc.getMinimumLedgerSlot().send()));
    let oldest: bigint | null = null;
    // The oldest slot can be a skipped slot with no block time; look a little forward.
    for (let i = 0n; i < 64n && oldest === null; i++) {
      try {
        const t = await rpc.getBlockTime(min + i).send();
        if (t !== null && t !== undefined) oldest = BigInt(t);
      } catch {
        /* skipped or not yet available */
      }
    }
    if (oldest === null) notes.push("could not read the time of the node's oldest block; ledger coverage is still checked on every drop proof.");
    else {
      const keptMs = now() - Number(oldest) * 1000;
      if (keptMs < windowMs) {
        problems.push("the RPC node's ledger reaches back only about " + Math.max(0, Math.round(keptMs / 3_600_000)) + " h, less than the history window of " + Math.round(windowMs / 3_600_000) + " h.");
      }
    }
  } catch (e) {
    problems.push("could not read the RPC node's ledger coverage (minimumLedgerSlot): " + ((e as Error)?.message ?? e));
  }
  return { ok: problems.length === 0, problems, notes, identity };
}

/**
 * The store rule for several instances: without Redis, a service keeps its state in files or memory that only one
 * process may use, so it must say it runs alone (SINGLE_INSTANCE=1). Returns the problem, or null.
 */
export function storeChoiceProblem(name: string, redisUrl: string | undefined, singleInstance: string | undefined): string | null {
  if (redisUrl) return null;
  if (/^(1|true|yes|on)$/i.test(singleInstance ?? "")) return null;
  return "no " + name + "_REDIS_URL: set it so several instances share one store, or set " + name + "_SINGLE_INSTANCE=1 to run exactly one process on file stores.";
}

const USAGE = `Set RPC_URL, FACILITATOR_KEYPAIR_PATH, FACILITATOR_TREASURY, FACILITATOR_TREASURY_USDC and FACILITATOR_TOKEN (>= 32 bytes).
Optional: FACILITATOR_PORT (default 8790), FACILITATOR_USDC_MINT (default Circle devnet USDC), FACILITATOR_MIN_AMOUNT (base units),
FACILITATOR_DAILY_LAMPORTS, FACILITATOR_REDIS_URL (shared spent nonces, sent payments and fee budget; needed for more than one instance)
or FACILITATOR_SINGLE_INSTANCE=1 with FACILITATOR_STATE_FILE (file stores for exactly one process),
FACILITATOR_HISTORY_WINDOW_HOURS (default 24), FACILITATOR_ALLOW_RPC_POOL=1 (devnet only: do not refuse a known pool host),
FACILITATOR_DISABLED=1, FACILITATOR_ALLOW_ANON=1 (devnet only: no token). Devnet only until the outside audit.
${RPC_RULE}`;

async function main() {
  installLogRedaction();
  const env = process.env;
  const truthy = (v: string | undefined) => /^(1|true|yes|on)$/i.test(v ?? "");
  const { RPC_URL, FACILITATOR_KEYPAIR_PATH, FACILITATOR_TREASURY, FACILITATOR_TREASURY_USDC } = env;
  if (!RPC_URL || !FACILITATOR_KEYPAIR_PATH || !FACILITATOR_TREASURY || !FACILITATOR_TREASURY_USDC) {
    console.error(USAGE);
    process.exit(1);
  }
  const gate = await devnetGate(() => createSolanaRpc(RPC_URL).getGenesisHash().send());
  if (!gate.ok()) {
    console.error(`[facilitator] This RPC is ${gate.first}. The facilitator runs on devnet only until the legal view and the outside audit.`);
    process.exit(1);
  }
  const anon = truthy(env.FACILITATOR_ALLOW_ANON) && !env.FACILITATOR_TOKEN;
  console.log(`[facilitator] ${RPC_RULE}`);
  const historyWindowMs = env.FACILITATOR_HISTORY_WINDOW_HOURS ? Number(env.FACILITATOR_HISTORY_WINDOW_HOURS) * 3_600_000 : undefined;
  if (historyWindowMs !== undefined && !(historyWindowMs > 0)) {
    console.error("[facilitator] FACILITATOR_HISTORY_WINDOW_HOURS must be a positive number of hours.");
    process.exit(1);
  }
  const rpcCheck = await checkRpcNode(createSolanaRpc(RPC_URL) as unknown as RpcCheckRpc, { url: RPC_URL, historyWindowMs, allowPool: truthy(env.FACILITATOR_ALLOW_RPC_POOL) });
  for (const n of rpcCheck.notes) console.warn(`[facilitator] NOTE: ${n}`);
  if (!rpcCheck.ok) {
    for (const p of rpcCheck.problems) console.error(`[facilitator] RPC_URL refused: ${p}`);
    process.exit(1);
  }
  console.log(`[facilitator] RPC node ${rpcCheck.identity}: one identity on every read, transaction history on, ledger covers the history window.`);
  const storeProblem = storeChoiceProblem("FACILITATOR", env.FACILITATOR_REDIS_URL, env.FACILITATOR_SINGLE_INSTANCE);
  if (storeProblem) {
    console.error(`[facilitator] ${storeProblem}`);
    process.exit(1);
  }
  if (anon) console.warn("[facilitator] WARNING: FACILITATOR_ALLOW_ANON=1 - anyone can ask this fee payer to settle (devnet only).");

  let spent: SpentStore;
  let pending: PendingStore;
  let budget: BudgetStore;
  if (env.FACILITATOR_REDIS_URL) {
    const redis = new RespClient(env.FACILITATOR_REDIS_URL);
    spent = new RedisSpent(redis);
    pending = new RedisPending(redis);
    budget = new RedisBudget(redis, "ringside:facilitator:");
  } else {
    const stateFile = env.FACILITATOR_STATE_FILE ?? "facilitator-state.json";
    // The lock first: the spent set is read only once this process owns the state, and every write re-checks the lock.
    let lock;
    try {
      lock = lockStateFile(stateFile);
    } catch (e) {
      console.error(`[facilitator] ${(e as Error).message}`);
      process.exit(1);
    }
    spent = new FileSpent(`${stateFile}.spent.json`, lock);
    pending = new FilePending(`${stateFile}.pending.json`, lock);
    budget = new FileBudget(stateFile, lock);
    console.warn("[facilitator] FACILITATOR_SINGLE_INSTANCE=1 and no FACILITATOR_REDIS_URL: sent payments, burned nonces and the fee budget are kept in files beside FACILITATOR_STATE_FILE, so they survive a restart. The fee budget's lock refuses a second process on the same state file. Use FACILITATOR_REDIS_URL to run more than one instance.");
  }
  const signer = await createKeyPairSignerFromBytes(loadKeypairFile(FACILITATOR_KEYPAIR_PATH));
  const f = new Facilitator(createSolanaRpc(RPC_URL) as unknown as SponsorRpc, signer, {
    config: {
      network: X402_NETWORKS.devnet,
      usdcMint: address(env.FACILITATOR_USDC_MINT ?? DEVNET_USDC),
      usdcDecimals: 6,
      treasury: address(FACILITATOR_TREASURY),
      treasuryUsdc: address(FACILITATOR_TREASURY_USDC),
      ...(env.FACILITATOR_MIN_AMOUNT ? { minAmount: BigInt(env.FACILITATOR_MIN_AMOUNT) } : {}),
      ...(env.FACILITATOR_DAILY_LAMPORTS ? { dailyLamports: BigInt(env.FACILITATOR_DAILY_LAMPORTS) } : {}),
    },
    spent,
    pending,
    budget,
    disabled: () => truthy(process.env.FACILITATOR_DISABLED) || !gate.ok(),
    ...(historyWindowMs !== undefined ? { historyWindowMs } : {}),
    ...(rpcCheck.identity ? { pinnedIdentity: rpcCheck.identity } : {}),
    minBlockSignatures: 1,
  });
  const port = Number(env.FACILITATOR_PORT ?? 8790);
  // Resolve open payments soon after their last valid height passes, long before any RPC's history runs out.
  setInterval(() => void f.sweep().catch((e) => console.error(`[facilitator] sweep: ${(e as Error)?.message ?? e}`)), 60_000).unref();
  createFacilitatorServer(f, { token: env.FACILITATOR_TOKEN, allowAnonymous: anon }).listen(port, () =>
    console.log(`[facilitator] ${signer.address} on ${f.config.network}, listening on :${port}`),
  );
}

if (process.argv[1]?.endsWith("facilitator.js") || process.argv[1]?.endsWith("facilitator.ts")) void main();
