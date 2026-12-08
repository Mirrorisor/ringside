/**
 * Typed client for the private perps market, built against layout.ts (INTERFACE.md v1, PROVISIONAL).
 *
 * The program is not deployed and no IDL exists, so the only implementation is `StubPrivateMarketClient`: an in-memory emulation of the
 * program plus a stub MPC cluster that holds the plaintext state, checks orders with the circuit's rules, and re-encrypts a position to
 * the owner on a reveal request. Everything the stub invents (reveal op, view_ct refresh) is marked PROVISIONAL in layout.ts.
 * Decoders and PDAs are schema-driven and unit tested; instruction/transaction building is NOT done (needs the real IDL).
 */
import { PublicKey } from "@solana/web3.js";
import {
  DISCRIMINATORS, MARKET_MODE, OP_KIND, ORDER_CT_COUNT, PRIV_ACCOUNT_SCHEMA, PRIV_MARKET_SCHEMA, PROVISIONAL_PROGRAM_ID, S, SEEDS, VIEW_CT_COUNT,
  type OpKind, type Schema,
} from "./layout.js";
import { bigIntToLe, decodeOrder, encodeView, leToBigInt, orderBinding, u64le, viewNonceFor } from "./payloads.js";
import { checkSealed, nonceBytes, randomBytes, type PrivateCipher, type X25519Keypair } from "./cipher.js";
import type { Cluster } from "./loader.js";

// ------------------------------------------------------------------ schema-driven (de)serialisation
type Val = number | boolean | bigint | string | Uint8Array | number[][];
const SIZE: Record<string, number> = { u8: 1, bool: 1, u32: 4, u64: 8, u128: 16, i128: 16, pubkey: 32, b32: 32 };
const ctN = (t: string) => (t.startsWith("ct") ? Number(t.slice(2)) : 0);
export const schemaSize = (s: Schema) => 8 + s.reduce((n, [, t]) => n + (ctN(t) ? 32 * ctN(t) : SIZE[t]), 0);

export function decodeBySchema(data: Uint8Array, schema: Schema, disc: readonly number[] | null, what: string): Record<string, Val> {
  if (data.length < 8) throw new Error(`not a ${what} account`);
  if (disc && disc.some((x, i) => data[i] !== x)) throw new Error(`not a ${what} account`);
  if (data.length < schemaSize(schema)) throw new Error(`${what} account data too short (${data.length} < ${schemaSize(schema)})`);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 8;
  const bytes = (n: number) => { const s = data.slice(o, o + n); o += n; return s; };
  const out: Record<string, Val> = {};
  for (const [name, t] of schema) {
    const n = ctN(t);
    if (n) out[name] = Array.from({ length: n }, () => Array.from(bytes(32)));
    else if (t === "u8") out[name] = bytes(1)[0];
    else if (t === "bool") out[name] = bytes(1)[0] !== 0;
    else if (t === "u32") { out[name] = dv.getUint32(o, true); o += 4; }
    else if (t === "u64") { out[name] = dv.getBigUint64(o, true); o += 8; }
    else if (t === "u128") out[name] = leToBigInt(bytes(16));
    else if (t === "i128") { const v = leToBigInt(bytes(16)); out[name] = v >= 1n << 127n ? v - (1n << 128n) : v; }
    else if (t === "pubkey") out[name] = new PublicKey(bytes(32)).toBase58();
    else out[name] = bytes(32);
  }
  return out;
}
/** Inverse of decodeBySchema (tests, fixtures). */
export function encodeBySchema(values: Record<string, Val>, schema: Schema, disc: readonly number[] | null = null): Uint8Array {
  const out: number[] = [...(disc ?? [0, 0, 0, 0, 0, 0, 0, 0])];
  for (const [name, t] of schema) {
    const v = values[name];
    const n = ctN(t);
    if (n) { for (const c of v as number[][]) out.push(...c); }
    else if (t === "u8") out.push(Number(v));
    else if (t === "bool") out.push(v ? 1 : 0);
    else if (t === "pubkey") out.push(...new PublicKey(v as string).toBytes());
    else if (t === "b32") out.push(...(v as Uint8Array));
    else { const w = SIZE[t]; out.push(...bigIntToLe(BigInt.asUintN(w * 8, BigInt(v as bigint | number)), w)); }
  }
  return Uint8Array.from(out);
}

// ------------------------------------------------------------------ views
export interface PrivMarketView {
  address: string; bookNonce: bigint; bookCt: number[][]; version: number; authority: string; id: number; mint: string; vault: string;
  maxLeverage: bigint; maxQty: bigint; maxOiQty: bigint; maintenanceBps: bigint; liqFee: bigint; partialLiq: boolean;
  mark: bigint; index: bigint; markSlot: bigint; maxMarkAgeSlots: bigint; vaultFree: bigint; owedTotal: bigint; lpCapital: bigint; feesPaid: bigint;
  mode: number; busy: boolean; pendingKind: number; pendingComp: string; pendingAccount: string; pendingSinceSlot: bigint;
  lastCallbackSlot: bigint; stallSlots: bigint; bookReady: boolean; nAccounts: bigint; nOpen: bigint; opsDone: bigint; liquidations: bigint;
  /** Not in INTERFACE.md v1. When the program starts exposing a low-anonymity threshold, put it here. */
  minOpenForAnonymity?: number | null;
}
export interface PrivAccountView {
  address: string; nonce: bigint; ct: number[][]; ctVersion: number; owner: string; market: string; accountId: bigint;
  viewPubkey: Uint8Array; viewNonce: bigint; viewCt: number[][]; commitment: Uint8Array; commitSeq: bigint; basis: bigint; seq: bigint;
  pendingDeposit: bigint; owed: bigint; claim: bigint; claimed: boolean; escapePaid: boolean;
}
export const decodePrivMarket = (address: string, data: Uint8Array) => ({ address, ...decodeBySchema(data, PRIV_MARKET_SCHEMA, DISCRIMINATORS.market, "PrivMarket") }) as unknown as PrivMarketView;
export const decodePrivAccount = (address: string, data: Uint8Array) => ({ address, ...decodeBySchema(data, PRIV_ACCOUNT_SCHEMA, DISCRIMINATORS.account, "PrivAccount") }) as unknown as PrivAccountView;
export const marketMode = (m: Pick<PrivMarketView, "mode">) => MARKET_MODE[m.mode] ?? "unknown";

// ------------------------------------------------------------------ PDAs (INTERFACE.md "Accounts")
const enc = (s: string) => new TextEncoder().encode(s);
const pk = (k: string | PublicKey) => (typeof k === "string" ? new PublicKey(k) : k);
export function marketPda(id: number, programId = PROVISIONAL_PROGRAM_ID): PublicKey {
  const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, id, true);
  return PublicKey.findProgramAddressSync([enc(SEEDS.market), b], pk(programId))[0];
}
export const accountPda = (market: string | PublicKey, owner: string | PublicKey, accountId: bigint, programId = PROVISIONAL_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc(SEEDS.account), pk(market).toBytes(), pk(owner).toBytes(), u64le(accountId)], pk(programId))[0];
export const nonceGuardPda = (clientPubkey: Uint8Array, nonce: bigint, programId = PROVISIONAL_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc(SEEDS.nonceGuard), clientPubkey, Uint8Array.from(bigIntToLe(nonce, 16))], pk(programId))[0];

/** Args of `open_position(client_pubkey, client_nonce, order_ct[4])` (after `computation_offset`). The Arcium account set is NOT built here (needs the IDL). */
export function openPositionArgs(a: { clientPubkey: Uint8Array; clientNonce: bigint; orderCt: number[][]; computationOffset?: bigint }) {
  checkSealed({ ciphertexts: a.orderCt, nonce: nonceBytes(a.clientNonce) }, ORDER_CT_COUNT);
  if (a.clientPubkey.length !== 32) throw new Error("bad client pubkey");
  return { computationOffset: a.computationOffset ?? leToBigInt(randomBytes(8)), clientPubkey: Array.from(a.clientPubkey), clientNonce: a.clientNonce, orderCt: a.orderCt.map((c) => [...c]) };
}

// ------------------------------------------------------------------ client interface
export interface OpResult { accountId: bigint; kind: OpKind; ok: boolean | null; seq: bigint; slot: bigint; latencySlots: bigint }

export interface PrivateMarketClient {
  readonly mode: "stub" | "program";
  readonly cluster: Cluster;
  readonly programId: string;
  mxePublicKey(): Promise<Uint8Array>;
  market(id: number): Promise<PrivMarketView>;
  accountsOf(owner: string): Promise<PrivAccountView[]>;
  /** Public OpDone events for the owner's accounts. */
  opResults(owner: string): Promise<OpResult[]>;
  openAccount(a: { owner: string; marketId: number; accountId: bigint; viewPubkey: Uint8Array; amountMicro: bigint }): Promise<{ signature: string }>;
  openPosition(a: { owner: string; marketId: number; accountId: bigint; clientPubkey: Uint8Array; clientNonce: bigint; orderCt: number[][] }): Promise<{ signature: string }>;
  /** PROVISIONAL (layout.ts REVEAL): ask the MPC cluster to re-encrypt the stored position to the account's view_pubkey. */
  requestReveal(a: { owner: string; marketId: number; accountId: bigint }): Promise<{ signature: string }>;
}

// ------------------------------------------------------------------ STUB client
export interface StubOptions {
  cipher: PrivateCipher;
  /** STUB MXE keypair, held by the in-memory "cluster". */
  mxe: X25519Keypair;
  /** Simulated MPC latency before each callback, ms (0 = settle before the call returns). */
  callbackMs?: number;
  programId?: string;
}
interface Secret { free: bigint; pos: bigint; collateral: bigint; salt: bigint }

/** STUB. Emulates the program and the MPC cluster: ops queue (one in flight per market), settle after `callbackMs`, publish only ok. */
export class StubPrivateMarketClient implements PrivateMarketClient {
  readonly mode = "stub" as const;
  readonly cluster = "localnet" as const;
  readonly programId: string;
  private markets = new Map<number, PrivMarketView>();
  private accounts = new Map<string, PrivAccountView>();
  private secrets = new Map<string, Secret>();
  private results: (OpResult & { owner: string })[] = [];
  private guards = new Set<string>();
  private slot = 1000n;
  constructor(private o: StubOptions) {
    this.programId = o.programId ?? PROVISIONAL_PROGRAM_ID;
    this.addMarket({ id: 1, mark: 1_500_000_000_000n, index: 2_000_000_000n });
  }
  addMarket(p: { id: number; mark: bigint; index: bigint; nOpen?: bigint; nAccounts?: bigint; maxLeverage?: bigint }) {
    this.markets.set(p.id, {
      address: marketPda(p.id, this.programId).toBase58(), bookNonce: 0n, bookCt: Array.from({ length: 4 }, () => Array.from(randomBytes(32))), version: 1,
      authority: "11111111111111111111111111111111", id: p.id, mint: "11111111111111111111111111111111", vault: "11111111111111111111111111111111",
      maxLeverage: p.maxLeverage ?? 5n, maxQty: 1n << 44n, maxOiQty: 1n << 50n, maintenanceBps: 800n, liqFee: 5_000_000n, partialLiq: true,
      mark: p.mark, index: p.index, markSlot: this.slot, maxMarkAgeSlots: 150n, vaultFree: 250_000_000n, owedTotal: 0n, lpCapital: 1_000_000_000n, feesPaid: 0n,
      mode: 0, busy: false, pendingKind: 0, pendingComp: "11111111111111111111111111111111", pendingAccount: "11111111111111111111111111111111", pendingSinceSlot: 0n,
      lastCallbackSlot: 0n, stallSlots: 150n, bookReady: true, nAccounts: p.nAccounts ?? 5n, nOpen: p.nOpen ?? 3n, opsDone: 0n, liquidations: 0n,
    });
  }
  setMark(id: number, mark: bigint, index?: bigint) { const m = this.markets.get(id)!; m.mark = mark; if (index !== undefined) m.index = index; m.markSlot = ++this.slot; }
  async mxePublicKey() { return this.o.mxe.publicKey; }
  async market(id: number) { const m = this.markets.get(id); if (!m) throw new Error(`no private market ${id}`); return { ...m }; }
  async accountsOf(owner: string) { return [...this.accounts.values()].filter((a) => a.owner === owner).map((a) => ({ ...a })); }
  async opResults(owner: string) { return this.results.filter((r) => r.owner === owner).map(({ owner: _o, ...r }) => r); }

  private sig() { return `stub-${Array.from(randomBytes(16), (b) => b.toString(16).padStart(2, "0")).join("")}`; }
  private begin(marketId: number, kind: OpKind, account: string) {
    const m = this.markets.get(marketId);
    if (!m) throw new Error(`no private market ${marketId}`);
    if (m.mode === 2) throw new Error("Market is in escape mode.");
    if (m.busy) throw new Error("Another MPC operation is in flight on this market (one at a time). Try again in a moment.");
    m.busy = true; m.pendingKind = OP_KIND[kind]; m.pendingAccount = account; m.pendingSinceSlot = ++this.slot;
    return m;
  }
  private async finish(m: PrivMarketView, owner: string, a: PrivAccountView, kind: OpKind, ok: boolean | null, started: bigint) {
    m.busy = false; m.pendingAccount = "11111111111111111111111111111111"; m.pendingSinceSlot = 0n; m.lastCallbackSlot = ++this.slot; m.opsDone++;
    this.results.push({ owner, accountId: a.accountId, kind, ok, seq: a.seq, slot: this.slot, latencySlots: this.slot - started });
  }
  private run(settle: () => Promise<void>) { return this.o.callbackMs === 0 ? settle() : void setTimeout(() => void settle(), this.o.callbackMs ?? 1500); }

  async openAccount(a: { owner: string; marketId: number; accountId: bigint; viewPubkey: Uint8Array; amountMicro: bigint }) {
    if (a.viewPubkey.length !== 32) throw new Error("bad view pubkey");
    if (a.amountMicro <= 0n) throw new Error("Deposit must be positive.");
    const address = accountPda(this.markets.get(a.marketId)?.address ?? marketPda(a.marketId, this.programId), a.owner, a.accountId, this.programId).toBase58();
    if (this.accounts.has(address)) throw new Error("Account id already used.");
    const m = this.begin(a.marketId, "open_account", address);
    const acct: PrivAccountView = {
      address, nonce: 0n, ct: [], ctVersion: 0, owner: a.owner, market: m.address, accountId: a.accountId, viewPubkey: a.viewPubkey, viewNonce: 0n,
      viewCt: Array.from({ length: VIEW_CT_COUNT }, () => new Array(32).fill(0)), commitment: new Uint8Array(32), commitSeq: 0n, basis: 0n, seq: 1n,
      pendingDeposit: a.amountMicro, owed: 0n, claim: 0n, claimed: false, escapePaid: false,
    };
    this.accounts.set(address, acct);
    const started = this.slot;
    await this.run(async () => {
      this.secrets.set(address, { free: a.amountMicro * S, pos: 0n, collateral: 0n, salt: leToBigInt(randomBytes(16)) });
      this.refreshOpaque(acct); acct.pendingDeposit = 0n; m.nAccounts++;
      await this.finish(m, a.owner, acct, "open_account", true, started);
    });
    return { signature: this.sig() };
  }
  /** New ciphertext and commitment placeholders after a state change (the stub has no real MXE encryption of its own state). */
  private refreshOpaque(a: PrivAccountView) {
    a.nonce = leToBigInt(randomBytes(16)); a.ct = Array.from({ length: 3 }, () => Array.from(randomBytes(32))); a.ctVersion = 1;
    a.commitment = randomBytes(32); a.commitSeq = a.seq;
  }
  private acct(owner: string, marketId: number, accountId: bigint) {
    const m = this.markets.get(marketId);
    const a = m && this.accounts.get(accountPda(m.address, owner, accountId, this.programId).toBase58());
    if (!m || !a) throw new Error("No such private account.");
    return { m, a };
  }

  async openPosition(x: { owner: string; marketId: number; accountId: bigint; clientPubkey: Uint8Array; clientNonce: bigint; orderCt: number[][] }) {
    const args = openPositionArgs(x); // shape check
    const { m, a } = this.acct(x.owner, x.marketId, x.accountId);
    const guard = `${Array.from(x.clientPubkey).join(",")}:${x.clientNonce}`;
    if (this.guards.has(guard)) throw new Error("This (client key, nonce) pair was already used.");
    const seqBefore = a.seq;
    this.begin(x.marketId, "open", a.address); a.seq++;
    this.guards.add(guard); // consumed only once the op is accepted (the program creates the NonceGuard in the same tx)
    const started = this.slot;
    await this.run(async () => {
      let ok = false;
      try {
        const o = decodeOrder(this.o.cipher.decrypt({ ciphertexts: args.orderCt, nonce: nonceBytes(x.clientNonce) }, this.o.mxe.secretKey, x.clientPubkey));
        const st = this.secrets.get(a.address)!;
        const binding = await orderBinding({ programId: this.programId, market: m.address, account: a.address, owner: x.owner, seq: seqBefore });
        const col = o.collateral * S, q = o.qty;
        ok = binding === o.binding && st.pos === 0n && o.qty > 0n && o.qty <= m.maxQty && o.collateral > 0n && col <= st.free && m.mark > 0n && q * m.mark <= col * m.maxLeverage;
        if (ok) {
          st.free -= col; st.collateral = col; st.pos = o.side === 0 ? q : -q;
          a.basis = m.mark - m.index; m.nOpen++; this.refreshOpaque(a);
        }
      } catch { ok = false; }
      await this.finish(m, x.owner, a, "open", ok, started);
    });
    return { signature: this.sig() };
  }

  async requestReveal(x: { owner: string; marketId: number; accountId: bigint }) {
    const { m, a } = this.acct(x.owner, x.marketId, x.accountId);
    if (!a.ctVersion) throw new Error("The account is not initialised yet.");
    this.begin(x.marketId, "reveal", a.address); a.seq++;
    const started = this.slot;
    await this.run(async () => {
      const st = this.secrets.get(a.address)!;
      a.viewNonce = await viewNonceFor(a.address, a.seq);
      a.viewCt = this.o.cipher.encrypt(encodeView(st), this.o.mxe.secretKey, a.viewPubkey, nonceBytes(a.viewNonce)).ciphertexts;
      await this.finish(m, x.owner, a, "reveal", true, started);
    });
    return { signature: this.sig() };
  }
}
