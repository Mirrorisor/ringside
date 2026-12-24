/**
 * The local agent kit's SDK (agent access plan PR 1; spec in docs/agents.md, section 4).
 *
 * An agent on its own machine quotes, opens, refreshes, closes and settles private positions with the same
 * code the private page uses (client/src/zk). The position secrets are derived on this machine and never
 * leave it: every result here is plain numbers and addresses, never a secret, key, witness or proof.
 *
 * Devnet only until the outside audit: a mainnet configuration is refused here whatever the key. A passkey session
 * key (passkey plan PR 10) and a vault trader key plug in later.
 *
 * Guards: a local spending guard (limit.ts) refuses before anything is sent, and confirm-each-trade (on by default)
 * asks the user before every open, close and refund. Nothing is opened unless the program on chain accepts the
 * proofs this kit's IDL names; a position opened under other proofs can only be refunded.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import {
  positionOpening, newOpening, commitment, openMemo, openWitness, refreshWitness, settleWitness,
  payout, rangeAround, bandNear, rangeOnGrid, openOk, accruedFundingIndex,
  marketPda, accountPda, requestOpenIx, refreshIx, requestCloseIx, settleIx, closeAccountIx, proofOfIdl, proofOutdated,
  type ZkProgram, type Witness, type Circuit, type ZkProofBytes,
} from "../zk/index.js";
import { initialState, reduce, openPreview, randomAccountId, type MarketView } from "../zk/page/state.js";
import { refundOutdatedPosition } from "../zk/page/outdated.js";
import { marketOwnerOk } from "../zk/page/markets.js";
import type { LiveStatus } from "../zk/watchtower-live.js";
import { SpendGuard, type GuardLimits } from "./limit.js";
import { lockStateFile, type StateLock } from "../budget.js";
export { SpendGuard, type GuardLimits, type SpendLimit } from "./limit.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type KitCluster = "devnet" | "localnet" | "mainnet";

/** The keys deriveKeys gives from the sign-in signature. Held in memory only. */
export interface KitKeys { masterSecret: Uint8Array | bigint | any; memoKey: Uint8Array | any }

/** What the kit needs from the chain. `anchorChain` is the real one; tests pass a fake. */
export interface ChainPort {
  /** A market account as Anchor decodes it, its mark (null with a reason when it cannot price a trade now), chain time and price accounts. */
  market(id: number): Promise<{ raw: any; markQ64: bigint | null; markMessage?: string; now: number; remaining: PublicKey[] }>;
  account(pk: PublicKey): Promise<any | null>;
  /** The id stored in the market account at this address, or null when it is not a market of this program. */
  marketIdOf(market: PublicKey): Promise<number | null>;
  /** Every ZkAccount the owner holds in this program. */
  owned(owner: PublicKey): Promise<{ publicKey: PublicKey; account: any }[]>;
  /**
   * Signs with the kit's signer, sends and confirms. Returns the signature. `built` must hear the blockhash's last valid height before
   * anything is sent: a failure without it is taken to mean nothing was sent.
   */
  send(ixs: TransactionInstruction[], built?: (tx: { lastValid: number }) => void): Promise<string>;
  /** Simulates the instructions: whether they would fail, and what they would take from this token account. */
  spendOf(ixs: TransactionInstruction[], tokenAccount: PublicKey): Promise<{ err: unknown; spent: bigint }>;
  /** Whether a transaction with this last valid block height can no longer land (finalized). */
  expired(lastValid: number): Promise<boolean>;
  /** Whether the program on chain accepts the proofs this kit's IDL names (watchtower-live.ts). */
  proofStatus(): Promise<LiveStatus>;
  /** Runs the instructions without sending them (the refund check). */
  simulate(ixs: TransactionInstruction[]): Promise<{ err: unknown; logs?: string[] | null }>;
  /** What a close request on this market needs: its price accounts, and for a launch market the perps crank in front. */
  closeAccess(raw: any): Promise<{ remaining: PublicKey[]; pre: TransactionInstruction[] }>;
}

export interface KitProver { prove(circuit: Circuit, witness: Witness): Promise<ZkProofBytes> }

export interface KitOptions {
  cluster: KitCluster;
  program: ZkProgram;
  chain: ChainPort;
  prover: KitProver;
  owner: PublicKey;
  keys: KitKeys;
  /** The kind of key signing for the kit. A plain wallet is refused on mainnet. */
  keyKind: "wallet" | "session" | "vault-trader";
  guard: GuardLimits;
  /** Where the guard keeps the last 24 hours of opens and spending. Unset: memory only, so a restart forgets them. */
  ledgerFile?: string;
  /** Where warnings for the user go. Default: stderr. */
  warn?: (line: string) => void;
  /** The only market ids this kit opens on. Unset: any market of the program. */
  marketIds?: number[];
  /** The key that runs the markets this kit opens on (the page's VITE_ZK_AUTHORITY). Unset: any market of the program. */
  expectedAuthority?: string;
  /** Asked before every open and close when set. Return false to refuse. Leave undefined only to turn the mode off on purpose. */
  confirm?: (what: string) => Promise<boolean>;
  now?: () => number;
}

export interface QuoteInput { marketId: number; side: "long" | "short"; tierIndex: number; leverage: number; widthIndex: number }
export interface Quote { ok: boolean; reason?: string; collateral: string; notional: string; leverage: number; widthBps: number; openFee: string; capped: boolean }

export interface PositionInfo {
  account: string; marketId: number; status: string; side: "long" | "short" | null; notional: string | null;
  collateral: string; lo: string; hi: string; markQ64: string | null; inRange: boolean | null; rangeExpiry: number;
  /** Set when the program no longer accepts proofs for this position: it can only be refunded. */
  outdated?: true;
}

const big = (x: { toString(): string }) => BigInt(x.toString());
/** The network fee of a transaction with one signature, which is what the kit sends. */
const TX_FEE = 5_000n;
/** Waits between exits of one position once the SOL limit is used up (see `exit`), and when a refresh is needed. */
const RETRY_AFTER_MS = 30_000, AGAIN_AFTER_MS = 60_000, REDUNDANT_AFTER_MS = 600_000;
const NEEDED_SECS = 3_600;
/** From this many refreshes left in the day's SOL limit, each one says so. */
const REFRESHES_LOW = 20n;
export interface Sent { signature: string; warning?: string }
const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0];
const timeLeft = (secs: number) => (secs <= 0 ? "no time left" : `${Math.floor(secs / 3600)} h ${Math.floor((secs % 3600) / 60)} min left`);

export interface OpenPlan {
  marketId: number; side: "long" | "short"; tierIndex: number; leverage: number; widthBps: number;
  /** USDC base units. `total` is what the program takes from the wallet: the tier, which is collateral plus open fee. */
  size: bigint; collateral: bigint; openFee: bigint; total: bigint;
  /** Rent of the position's account, paid in SOL and returned when the settled account is closed. */
  rentLamports: bigint;
  paramsVersion: number; authority: string; usdcMint: string;
  /** The mark the question was made at, and the market's band: a mark further from it than that is not what was approved. */
  markQ64: bigint; bandBps: number;
}

/** Base units as a decimal amount, e.g. 2500000n at 6 places is "2.5". */
export const decimalAmount = (v: bigint, places: number): string => {
  const unit = 10n ** BigInt(places);
  const frac = (v % unit).toString().padStart(places, "0").replace(/0+$/, "");
  return `${v / unit}${frac ? `.${frac}` : ""}`;
};
const usdcText = (v: bigint) => `${decimalAmount(v, 6)} USDC`;

/** A Q64.64 price as a decimal with up to 6 places. */
const priceText = (q64: bigint) => decimalAmount((q64 * 1_000_000n) >> 64n, 6);

/** Rent-exempt minimum of a position account (the network's 6,960 lamports a byte, 128 bytes of overhead). One a session opens is 40 bytes longer. */
export const accountRent = (program: ZkProgram, { sessionOpened = false } = {}): bigint =>
  BigInt(128 + (program.account as any).zkAccount.size + (sessionOpened ? 40 : 0)) * 6_960n;

/** The question put to the user, in full: what is opened, what is taken, what rent is locked. */
export const openText = (p: OpenPlan): string =>
  `open a ${p.side} on market ${p.marketId}: size ${usdcText(p.size)} at ${p.leverage}x, range ±${p.widthBps / 100}%, `
  + `collateral ${usdcText(p.collateral)} plus open fee ${usdcText(p.openFee)}. ${usdcText(p.total)} is taken from your wallet, `
  + `and about rent ${decimalAmount(p.rentLamports, 9)} SOL is locked in the position's account. It opens at a price near ${priceText(p.markQ64)}.`;
const be32 = (x: bigint) => { const out = new Uint8Array(32); let v = x; for (let i = 31; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; } return out; };
const fmaxFor = (maxRate: bigint, lifetime: bigint, slackSecs = 0n) => (maxRate * lifetime) / 3600n + (maxRate * slackSecs) / 3600n;
const sideNum = (s: "long" | "short"): 0 | 1 => (s === "long" ? 0 : 1);

export function toMarketView(m: any, markQ64: bigint): MarketView {
  return {
    markQ64, fundingIndex: big(m.fundingIndex), maxLev: m.maxLev, maintBps: m.maintBps, maxNotional: big(m.maxNotional), bandBps: m.bandBps,
    tiers: m.tiers.map(big), openFee: big(m.openFee), rangeWidthsBps: [...m.rangeWidthsBps], forfeitPenaltyBps: m.forfeitPenaltyBps,
    closeFee: big(m.closeFee), rangeLifetimeSecs: Number(m.rangeLifetimeSecs), maxRatePerHour: big(m.maxRatePerHour),
    openAccounts: Number(m.openAccounts), minPrivatePositions: Number(m.minPrivatePositions),
  } as MarketView;
}

export class AgentKit {
  readonly guard: SpendGuard;
  constructor(private o: KitOptions) {
    if (o.cluster !== "devnet" && o.cluster !== "localnet") throw new Error("The agent kit is devnet only until the outside audit.");
    this.guard = new SpendGuard(o.guard, o.now, o.ledgerFile);
    if (o.ledgerFile) {
      // One kit per spending file. A killed kit's lock goes stale 15 s after its last heartbeat.
      mkdirSync(dirname(o.ledgerFile), { recursive: true, mode: 0o700 });
      this.lock = lockStateFile(o.ledgerFile);
      this.guard.lock = this.lock;
    }
  }
  private lock?: StateLock;

  /** Gives up the spending file (also done on process exit). */
  release(): void { this.lock?.release(); }

  private listed(marketId: number) {
    if (this.o.marketIds && !this.o.marketIds.includes(marketId)) throw new Error("This market is not in the kit's list.");
  }

  private async priced(marketId: number) {
    const m = await this.o.chain.market(marketId);
    if (m.markQ64 === null) throw new Error(m.markMessage ?? "This market cannot price a trade right now.");
    return { ...m, markQ64: m.markQ64, view: toMarketView(m.raw, m.markQ64) };
  }
  /** A market id is accepted only if it derives back to the very address (the PDA equality is the guard). */
  private async marketId(market: PublicKey): Promise<number | null> {
    const id = await this.o.chain.marketIdOf(market);
    return id !== null && marketPda(this.o.program.programId, id).equals(market) ? id : null;
  }
  private opening: Promise<unknown> = Promise.resolve();

  private async ask(what: string) {
    if (this.o.confirm && !(await this.o.confirm(what))) throw new Error("The user did not confirm this trade.");
  }

  /** What an open would commit to at the current mark. Free; sends nothing. */
  async quote(q: QuoteInput): Promise<Quote> {
    this.listed(q.marketId);
    const m = await this.priced(q.marketId);
    let s = initialState({ ok: true, markets: [{ id: q.marketId, coin: `#${q.marketId}` }] });
    s = reduce(s, { type: "market", market: m.view, slot: 0, now: m.now, id: q.marketId });
    s = reduce(s, { type: "form", patch: { side: sideNum(q.side), tierIndex: q.tierIndex, leverage: q.leverage, widthIndex: q.widthIndex } });
    const p = openPreview(s);
    return { ok: p.ok, reason: p.reason, collateral: p.C.toString(), notional: p.N.toString(), leverage: p.leverage, widthBps: p.widthBps, openFee: m.view.openFee.toString(), capped: p.capped };
  }

  async positions(): Promise<PositionInfo[]> {
    const list = await this.o.chain.owned(this.o.owner);
    const marks = new Map<string, bigint | null>();
    const out: PositionInfo[] = [];
    for (const { publicKey, account: a } of list) {
      const marketId = await this.marketId(a.market as PublicKey);
      if (marketId === null) continue;
      const memo = openMemo(this.o.keys.memoKey, publicKey, Uint8Array.from(a.memo));
      const outdated = this.outdated(a);
      let ok = false;
      if (memo && !outdated) {
        const sec = await positionOpening(this.o.keys, publicKey, Uint8Array.from(a.memo));
        ok = Buffer.from(be32(await commitment(sec.posSecret, memo.side, memo.N, sec.salt))).equals(Buffer.from(a.commitment));
      }
      const mk = (a.market as PublicKey).toBase58();
      let mark = marks.get(mk);
      if (mark === undefined) { mark = (await this.o.chain.market(marketId)).markQ64; marks.set(mk, mark); }
      const lo = big(a.lo), hi = big(a.hi);
      out.push({
        account: publicKey.toBase58(), marketId, status: Object.keys(a.status)[0],
        side: ok && memo ? (memo.side === 0 ? "long" : "short") : null, notional: ok && memo ? memo.N.toString() : null,
        collateral: big(a.collateral).toString(), lo: lo.toString(), hi: hi.toString(),
        markQ64: mark == null ? null : mark.toString(), inRange: mark == null ? null : mark >= lo && mark <= hi, rangeExpiry: Number(a.rangeExpiry),
        ...(outdated ? { outdated: true as const } : {}),
      });
    }
    return out;
  }

  /** Everything an open will do, read from one market state. The user approves this, and exactly this is sent. */
  private async plan(q: QuoteInput): Promise<OpenPlan> {
    const quote = await this.quote(q);
    if (!quote.ok) throw new Error(`The open is refused: ${quote.reason ?? "not valid"}.`);
    const { raw, markQ64, view } = await this.priced(q.marketId);
    const collateral = BigInt(quote.collateral), openFee = BigInt(quote.openFee);
    const plan: OpenPlan = {
      marketId: q.marketId, side: q.side, tierIndex: q.tierIndex, leverage: quote.leverage, widthBps: quote.widthBps,
      size: BigInt(quote.notional), collateral, openFee, total: collateral + openFee,
      rentLamports: accountRent(this.o.program), paramsVersion: Number(raw.paramsVersion),
      authority: raw.authority?.toBase58() ?? "", usdcMint: raw.usdcMint.toBase58(), markQ64, bandBps: view.bandBps,
    };
    this.stillAs(plan, raw);
    if (this.o.expectedAuthority && !marketOwnerOk(plan.authority, this.o.expectedAuthority)) throw new Error("This market is not run by the authority this kit trusts.");
    return plan;
  }

  /**
   * Refuses when the market no longer matches what was approved. The proof is made under the approved `params_version` and collateral, so
   * a change after this check makes the program refuse it: only `set_params` changes a tier or a fee, and it bumps the version.
   */
  private stillAs(plan: OpenPlan, raw: any): void {
    if (
      Number(raw.paramsVersion) !== plan.paramsVersion || big(raw.tiers[plan.tierIndex]) !== plan.total || big(raw.openFee) !== plan.openFee ||
      (raw.authority?.toBase58() ?? "") !== plan.authority || raw.usdcMint.toBase58() !== plan.usdcMint
    ) throw new Error("The market changed since the open was shown. Nothing was sent; ask again.");
  }

  /**
   * Builds the open proof here and sends request_open. `approve` is asked about the plan when given (the MCP server passes its question
   * to the user); `confirm` from the options is asked too when set. Opens run one at a time.
   */
  open(q: QuoteInput & { ownerUsdc?: PublicKey }, approve?: (what: string) => Promise<boolean>): Promise<{ account: string; signature: string }> {
    const run = this.opening.then(() => this.openOne(q, approve));
    this.opening = run.catch(() => {});
    return run;
  }

  /** The collateral the chain shows as open plus what is reserved for opens it does not show yet. Settles old reservations on the way. */
  private async openCollateral(): Promise<bigint> {
    // An absence is read as final only after the blockhash has expired, so the expiry is asked before the account is looked for.
    const gone: string[] = [];
    for (const p of this.guard.pendingOpens()) if (p.lastValid !== null && (await this.o.chain.expired(p.lastValid))) gone.push(p.account);
    const listed = await this.positions();
    for (const p of this.guard.pendingOpens()) {
      if (listed.some((x) => x.account === p.account)) this.guard.seenOpen(p.account);
      else if (gone.includes(p.account)) {
        if (await this.o.chain.account(new PublicKey(p.account))) this.guard.seenOpen(p.account);
        else this.guard.droppedOpen(p.account);
      }
    }
    const onChain = listed.filter((p) => p.status === "open" || p.status === "pendingOpen" || p.status === "pendingClose").reduce((s, p) => s + BigInt(p.collateral), 0n);
    return this.guard.pendingOpens().reduce((s, p) => s + p.collateral, onChain);
  }

  private async openOne(q: QuoteInput & { ownerUsdc?: PublicKey }, approve?: (what: string) => Promise<boolean>): Promise<{ account: string; signature: string }> {
    const plan = await this.plan(q);
    const lamports = TX_FEE + plan.rentLamports;
    const refused = this.guard.check(plan.total, await this.openCollateral()) ?? this.guard.overDaily(plan.total) ?? this.guard.overSol("open", lamports);
    if (refused) throw new Error(refused);
    const proofs = await this.o.chain.proofStatus();
    if (proofs.status !== "match") throw new Error(`Nothing was opened: the program's proofs ${proofs.status === "mismatch" ? "differ from this kit's" : "could not be read"} (${proofs.why}).`);
    const what = openText(plan);
    if (approve && !(await approve(what))) throw new Error("The user did not allow this trade.");
    await this.ask(what.charAt(0).toUpperCase() + what.slice(1));

    const { program, owner } = this.o;
    const marketKey = marketPda(program.programId, q.marketId);
    let accountId = randomAccountId(), account = accountPda(program.programId, marketKey, owner, accountId);
    for (let i = 0; i < 8 && (await this.o.chain.account(account)); i++) { accountId = randomAccountId(); account = accountPda(program.programId, marketKey, owner, accountId); }
    if (await this.o.chain.account(account)) throw new Error("Could not find a free account address. Try again.");

    const m = await this.priced(q.marketId);
    this.stillAs(plan, m.raw);
    const moved = m.markQ64 > plan.markQ64 ? m.markQ64 - plan.markQ64 : plan.markQ64 - m.markQ64;
    if (moved * 10_000n > plan.markQ64 * BigInt(plan.bandBps)) throw new Error("The price moved since the open was shown. Nothing was sent; ask again.");
    const side = sideNum(q.side), N = plan.size, C = plan.collateral;
    const band = rangeAround(m.markQ64, m.view.bandBps), range = rangeAround(m.markQ64, plan.widthBps);
    const fmax = fmaxFor(big(m.raw.maxRatePerHour), big(m.raw.rangeLifetimeSecs));
    const chk = { side, N, C, bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, Fmax: fmax, maintBps: BigInt(m.raw.maintBps), maxLev: BigInt(m.raw.maxLev), maxNotional: big(m.raw.maxNotional) };
    if (!openOk(chk)) throw new Error("The proof's safety check would refuse this position at the current price.");
    // The memo is sealed first: the salt comes from its fresh nonce. newOpening reads it back and throws if it is wrong, before any proof or signature.
    const { memo, posSecret, salt, commitment: cm } = await newOpening(this.o.keys, account, { side, N, tierIndex: q.tierIndex, widthBps: plan.widthBps });
    const w = await openWitness({ posSecret, salt, account, owner, seq: 0n, paramsVersion: BigInt(plan.paramsVersion), ...chk });
    const proof = await this.o.prover.prove("open", w);
    const m2 = await this.priced(q.marketId);
    this.stillAs(plan, m2.raw);
    if (!bandNear(m2.view.bandBps, band.lo, band.hi, m2.markQ64) || !rangeOnGrid(m2.view.rangeWidthsBps, range.lo, range.hi, m2.markQ64))
      throw new Error("The price moved too far while proving. Try again.");
    const usdc = q.ownerUsdc ?? getAssociatedTokenAddressSync(new PublicKey(plan.usdcMint), owner);
    const ixs = await requestOpenIx(program, {
      marketId: q.marketId, owner, accountId, ownerUsdc: usdc, commitment: be32(cm), tierIndex: q.tierIndex,
      bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, proof, memo, remaining: m.remaining,
    });
    // Last look before signing: the market once more, and what the transaction would take from the token account.
    this.stillAs(plan, (await this.o.chain.market(q.marketId)).raw);
    const sim = await this.o.chain.spendOf(ixs, usdc);
    if (sim.err) throw new Error("Nothing was sent: the simulation of the open failed.");
    if (sim.spent > plan.total) throw new Error("Nothing was sent: the transaction would take more than the total you approved.");
    // Reserved before the send. A send that fails or times out keeps it until the chain shows the outcome (openCollateral).
    const id = account.toBase58();
    this.guard.reserveOpen({ account: id, collateral: C, spend: plan.total, lamports }, await this.openCollateral());
    let built = false, signature: string;
    try {
      signature = await this.o.chain.send(ixs, ({ lastValid }) => { built = true; this.guard.sentOpen(id, lastValid); });
    } catch (e) {
      // Nothing was built, so nothing can have been sent.
      if (!built) this.guard.droppedOpen(id);
      throw e;
    }
    // It is on chain: from here on its absence is not proof that it never was.
    try { this.guard.sentOpen(id, null); } catch (e) { this.warn(`The open was sent, but the record could not be updated: ${firstLine(e)}`); }
    return { account: id, signature };
  }

  private outdated(a: any): boolean {
    return proofOutdated(a, proofOfIdl(this.o.program.idl));
  }

  private async mine(account: string) {
    const pk = new PublicKey(account);
    const a = await this.o.chain.account(pk);
    if (!a) throw new Error("No such position.");
    if (!(a.owner as PublicKey).equals(this.o.owner)) throw new Error("This position belongs to another key.");
    this.landed(account);
    const memo = openMemo(this.o.keys.memoKey, pk, Uint8Array.from(a.memo));
    if (!memo) throw new Error("This key cannot open this position's memo.");
    const marketId = await this.marketId(a.market as PublicKey);
    if (marketId === null) throw new Error("This position's market is not a market of this program.");
    if (this.outdated(a)) throw new Error("The program was upgraded and no longer accepts proofs for this position. Use refund to take its collateral back.");
    return { pk, a, memo, marketId };
  }

  private tries = new Map<string, { ok?: number; failed?: number; busy?: boolean }>();

  private warn(line: string): void {
    (this.o.warn ?? ((l: string) => process.stderr.write(`ringside-agent: ${l}\n`)))(line);
  }

  /** The chain shows this position, so its open landed. A record that cannot be written stops nothing here. */
  private landed(account: string): void {
    try { this.guard.seenOpen(account); } catch (e) { this.warn(`The record could not be updated: ${firstLine(e)}`); }
  }

  /**
   * Sends a transaction that protects or ends a position: close, settle, refund, reclaim, refresh. The kit's own limit and record never
   * refuse one that is needed: it is counted when it can be and warned about. Past the limit, or with a record that cannot be read or written, only a runaway
   * loop is held, per position: 30 s after a failure; for a refresh also a minute after a success, and ten minutes if it is not needed yet
   * (price in range and over an hour left). A close or a settle has no wait after a success: the next step must be free to follow.
   */
  private async exit(use: "exit" | "refresh", account: string, ixs: TransactionInstruction[], needed = false): Promise<Sent> {
    const id = `${use}:${account}`, now = (this.o.now ?? Date.now)();
    const t = this.tries.get(id) ?? {};
    this.tries.set(id, t);
    const over = this.guard.overSol(use, TX_FEE) ?? this.guard.unwritable();
    if (over) {
      if (t.busy) throw new Error(`This is already being sent. ${over}`);
      if (t.failed !== undefined && now - t.failed < RETRY_AFTER_MS) throw new Error(`The last try failed: wait 30 s before the next. ${over}`);
      if (use === "refresh" && t.ok !== undefined && now - t.ok < (needed ? AGAIN_AFTER_MS : REDUNDANT_AFTER_MS))
        throw new Error(`Refused: this position was refreshed ${needed ? "under a minute" : "under 10 minutes"} ago. ${over}`);
      this.warn(`${over} Sent anyway, to protect or end position ${account}.`);
    }
    let uncounted: string | undefined;
    try { this.guard.countSol(TX_FEE); }
    catch (e) { uncounted = `This transaction could not be counted: ${firstLine(e)}`; this.warn(uncounted); }
    t.busy = true;
    try {
      const signature = await this.o.chain.send(ixs);
      t.ok = now; t.failed = undefined;
      const warning = over ?? uncounted;
      return warning ? { signature, warning } : { signature };
    } catch (e) {
      t.failed = now;
      throw e;
    } finally {
      t.busy = false;
    }
  }

  /** Closes this key's settled position account, which returns its rent. Moves no USDC, so it asks nothing. */
  async reclaim(account: string): Promise<Sent> {
    const pk = new PublicKey(account);
    const a = await this.o.chain.account(pk);
    if (!a) throw new Error("No such position.");
    if (!(a.owner as PublicKey).equals(this.o.owner)) throw new Error("This position belongs to another key.");
    this.landed(account);
    const marketId = await this.marketId(a.market as PublicKey);
    if (marketId === null) throw new Error("This position's market is not a market of this program.");
    if (Object.keys(a.status)[0] !== "done") throw new Error("This position is not settled yet.");
    return this.exit("exit", account, await closeAccountIx(this.o.program, { marketId, owner: this.o.owner, accountId: big(a.accountId) }));
  }

  /** Takes back the collateral of a position opened under other proofs than the program's (refund_outdated). Needs no proof or memo. */
  async refund(account: string): Promise<Sent> {
    const pk = new PublicKey(account);
    const a = await this.o.chain.account(pk);
    if (!a) throw new Error("No such position.");
    const marketId = await this.marketId(a.market as PublicKey);
    if (marketId === null) throw new Error("This position's market is not a market of this program.");
    if ((a.owner as PublicKey).equals(this.o.owner)) this.landed(account);
    if (!this.outdated(a)) throw new Error("This position is not outdated: close and settle it instead.");
    await this.ask(`Take back the collateral of outdated position ${account} on market ${marketId}.`);
    let sent: Sent = { signature: "" };
    await refundOutdatedPosition({
      program: this.o.program, owner: this.o.owner, marketId, account: pk,
      fetchAccount: () => this.o.chain.account(pk),
      fetchMarket: async () => (await this.o.chain.market(marketId)).raw,
      simulate: (ixs) => this.o.chain.simulate(ixs),
      send: async (ixs) => { sent = await this.exit("exit", account, ixs); },
    });
    return sent;
  }

  /** New range around the current mark, same width as at open; proves and sends refresh. */
  async refresh(account: string): Promise<Sent> {
    const { pk, a, memo, marketId } = await this.mine(account);
    if (Object.keys(a.status)[0] !== "open") throw new Error("This position is no longer open.");
    let cover = `Time left in range: ${timeLeft(Number(a.rangeExpiry) - Math.floor((this.o.now ?? Date.now)() / 1000))}.`;
    try {
      const m = await this.priced(marketId);
      const secs = Number(a.rangeExpiry) - m.now;
      const outside = m.markQ64 < big(a.lo) || m.markQ64 > big(a.hi);
      cover = `The price is ${outside ? "outside its range" : "in range"}, ${timeLeft(secs)}.`;
      const needed = outside || secs <= NEEDED_SECS;
      const fresh = `The position is in range. The new range lasts ${timeLeft(Number(a.rangeLifetimeSecs)).replace(" left", "")}.`;
      const range = rangeAround(m.markQ64, memo.widthBps);
      const iProof = accruedFundingIndex(big(m.raw.fundingIndex), Number(m.raw.lastFundingTs), big(m.raw.ratePerHour), big(m.raw.maxRatePerHour), m.now - 10);
      const fmax = fmaxFor(big(m.raw.maxRatePerHour), big(a.rangeLifetimeSecs), big(a.refreshSlackSecs));
      const { posSecret, salt } = await positionOpening(this.o.keys, pk, Uint8Array.from(a.memo));
      const w = await refreshWitness({
        posSecret, salt, side: memo.side, N: memo.N, C: big(a.collateral), account: pk, owner: this.o.owner, seq: big(a.seq), paramsVersion: BigInt(a.paramsVersion),
        E: big(a.entryQ64), Isnap: big(a.fundingSnapshot), Inow: iProof, Fmax: fmax, lo: range.lo, hi: range.hi, maintBps: BigInt(a.maintBps),
      });
      const proof = await this.o.prover.prove("refresh", w);
      const ixs = await refreshIx(this.o.program, { marketId, owner: this.o.owner, accountId: big(a.accountId), lo: range.lo, hi: range.hi, iProof, proof, remaining: m.remaining });
      const sent = await this.exit("refresh", account, ixs, needed);
      const left = this.guard.solLeft("refresh");
      const count = left === null || left < 0n ? 0n : left / TX_FEE;
      if (count > REFRESHES_LOW || sent.warning) return sent.warning ? { ...sent, warning: `${sent.warning} ${fresh}` } : sent;
      const warning = `${count} refreshes left in today's SOL limit. ${fresh}`;
      this.warn(`Position ${account}: ${warning}`);
      return { ...sent, warning };
    } catch (e) {
      const message = `${firstLine(e).slice(0, 200)} ${cover}`;
      this.warn(`Refresh of ${account} not done: ${message}`);
      throw new Error(message);
    }
  }

  async close(account: string): Promise<Sent> {
    const { a, marketId } = await this.mine(account);
    if (Object.keys(a.status)[0] !== "open") throw new Error("Only an open position can be closed.");
    await this.ask(`Close position ${account} on market ${marketId}.`);
    // The program reads the market's price at the request, so it needs the price accounts as they are now.
    const { remaining, pre } = await this.o.chain.closeAccess((await this.o.chain.market(marketId)).raw);
    return this.exit("exit", account, [...pre, ...(await requestCloseIx(this.o.program, { marketId, owner: this.o.owner, accountId: big(a.accountId), remaining }))]);
  }

  /** Proves the payout and settles once the close has filled (or after a forfeit). */
  async settle(account: string): Promise<Sent & { payout: string }> {
    const { pk, a, memo, marketId } = await this.mine(account);
    const st = Object.keys(a.status)[0];
    if (st !== "closed" && st !== "forfeited") throw new Error("This position is not ready to settle yet.");
    const m = await this.o.chain.market(marketId);
    const mint = new PublicKey(m.raw.usdcMint);
    const dest = getAssociatedTokenAddressSync(mint, this.o.owner);
    const P = payout({ side: memo.side, N: memo.N, C: big(a.collateral), E: big(a.entryQ64), M: big(a.closeMarkQ64), Iclose: big(a.closeIndex), Isnap: big(a.fundingSnapshot), maxPayoutMult: BigInt(a.maxPayoutMult) });
    const { posSecret, salt } = await positionOpening(this.o.keys, pk, Uint8Array.from(a.memo));
    const w = await settleWitness({
      posSecret, salt, side: memo.side, N: memo.N, C: big(a.collateral), account: pk, owner: this.o.owner, seq: big(a.seq), paramsVersion: BigInt(a.paramsVersion),
      E: big(a.entryQ64), M: big(a.closeMarkQ64), Isnap: big(a.fundingSnapshot), Iclose: big(a.closeIndex), P, maxPayoutMult: BigInt(a.maxPayoutMult), dest,
    });
    const proof = await this.o.prover.prove("settle", w);
    const ata = createAssociatedTokenAccountIdempotentInstruction(this.o.owner, dest, this.o.owner, mint);
    const sent = await this.exit("exit", account, [ata, ...(await settleIx(this.o.program, { marketId, owner: this.o.owner, accountId: big(a.accountId), dest, p: P, proof }))]);
    return { ...sent, payout: P.toString() };
  }
}
