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
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import {
  positionOpening, newOpening, commitment, openMemo, openWitness, refreshWitness, settleWitness,
  payout, rangeAround, bandNear, rangeOnGrid, openOk, accruedFundingIndex,
  marketPda, accountPda, requestOpenIx, refreshIx, requestCloseIx, settleIx, proofOfIdl, proofOutdated,
  type ZkProgram, type Witness, type Circuit, type ZkProofBytes,
} from "../zk/index.js";
import { initialState, reduce, openPreview, randomAccountId, type MarketView } from "../zk/page/state.js";
import { refundOutdatedPosition } from "../zk/page/outdated.js";
import { marketOwnerOk } from "../zk/page/markets.js";
import type { LiveStatus } from "../zk/watchtower-live.js";
import { SpendGuard, type GuardLimits } from "./limit.js";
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
  /** Signs with the kit's signer, sends and confirms. Returns the signature. */
  send(ixs: TransactionInstruction[]): Promise<string>;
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
  private async ask(what: string) {
    if (this.o.confirm && !(await this.o.confirm(what))) throw new Error("The user did not confirm this trade.");
  }

  /** What an open would commit to at the current mark. Free; sends nothing. */
  async quote(q: QuoteInput): Promise<Quote> {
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

  /** Builds the open proof here and sends request_open. Asks first when confirm-each-trade is on. */
  async open(q: QuoteInput & { ownerUsdc?: PublicKey }): Promise<{ account: string; signature: string }> {
    const quote = await this.quote(q);
    if (!quote.ok) throw new Error(`The open is refused: ${quote.reason ?? "not valid"}.`);
    const C = BigInt(quote.collateral), N = BigInt(quote.notional);
    const openNow = (await this.positions()).filter((p) => p.status === "open" || p.status === "pendingOpen").reduce((s, p) => s + BigInt(p.collateral), 0n);
    const spend = C + BigInt(quote.openFee);
    const refused = this.guard.check(C, openNow) ?? this.guard.overDaily(spend);
    if (refused) throw new Error(refused);
    const proofs = await this.o.chain.proofStatus();
    if (proofs.status !== "match") throw new Error(`Nothing was opened: the program's proofs ${proofs.status === "mismatch" ? "differ from this kit's" : "could not be read"} (${proofs.why}).`);
    await this.ask(`Open a ${q.side} on market ${q.marketId}: collateral ${C}, size ${N}, leverage ${quote.leverage}x.`);

    const { program, owner } = this.o;
    const marketKey = marketPda(program.programId, q.marketId);
    let accountId = randomAccountId(), account = accountPda(program.programId, marketKey, owner, accountId);
    for (let i = 0; i < 8 && (await this.o.chain.account(account)); i++) { accountId = randomAccountId(); account = accountPda(program.programId, marketKey, owner, accountId); }
    if (await this.o.chain.account(account)) throw new Error("Could not find a free account address. Try again.");

    const m = await this.priced(q.marketId);
    if (this.o.expectedAuthority && !marketOwnerOk(m.raw.authority.toBase58(), this.o.expectedAuthority)) throw new Error("This market is not run by the authority this kit trusts.");
    const side = sideNum(q.side);
    const band = rangeAround(m.markQ64, m.view.bandBps), range = rangeAround(m.markQ64, quote.widthBps);
    const fmax = fmaxFor(big(m.raw.maxRatePerHour), big(m.raw.rangeLifetimeSecs));
    const chk = { side, N, C, bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, Fmax: fmax, maintBps: BigInt(m.raw.maintBps), maxLev: BigInt(m.raw.maxLev), maxNotional: big(m.raw.maxNotional) };
    if (!openOk(chk)) throw new Error("The proof's safety check would refuse this position at the current price.");
    // The memo is sealed first: the salt comes from its fresh nonce. newOpening reads it back and throws if it is wrong, before any proof or signature.
    const { memo, posSecret, salt, commitment: cm } = await newOpening(this.o.keys, account, { side, N, tierIndex: q.tierIndex, widthBps: quote.widthBps });
    const w = await openWitness({ posSecret, salt, account, owner, seq: 0n, paramsVersion: BigInt(m.raw.paramsVersion), ...chk });
    const proof = await this.o.prover.prove("open", w);
    const m2 = await this.priced(q.marketId);
    if (!bandNear(m2.view.bandBps, band.lo, band.hi, m2.markQ64) || !rangeOnGrid(m2.view.rangeWidthsBps, range.lo, range.hi, m2.markQ64))
      throw new Error("The price moved too far while proving. Try again.");
    const usdc = q.ownerUsdc ?? getAssociatedTokenAddressSync(new PublicKey(m.raw.usdcMint), owner);
    const ixs = await requestOpenIx(program, {
      marketId: q.marketId, owner, accountId, ownerUsdc: usdc, commitment: be32(cm), tierIndex: q.tierIndex,
      bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, proof, memo, remaining: m.remaining,
    });
    // Checked again and reserved in one step, after the proof: another call may have spent meanwhile. A send that fails
    // keeps the amount reserved, because it may still have landed.
    const now = this.guard.check(C, openNow);
    if (now) throw new Error(now);
    this.guard.reserve(spend);
    const signature = await this.o.chain.send(ixs);
    this.guard.record();
    return { account: account.toBase58(), signature };
  }

  private outdated(a: any): boolean {
    return proofOutdated(a, proofOfIdl(this.o.program.idl));
  }

  private async mine(account: string) {
    const pk = new PublicKey(account);
    const a = await this.o.chain.account(pk);
    if (!a) throw new Error("No such position.");
    if (!(a.owner as PublicKey).equals(this.o.owner)) throw new Error("This position belongs to another key.");
    const memo = openMemo(this.o.keys.memoKey, pk, Uint8Array.from(a.memo));
    if (!memo) throw new Error("This key cannot open this position's memo.");
    const marketId = await this.marketId(a.market as PublicKey);
    if (marketId === null) throw new Error("This position's market is not a market of this program.");
    if (this.outdated(a)) throw new Error("The program was upgraded and no longer accepts proofs for this position. Use refund to take its collateral back.");
    return { pk, a, memo, marketId };
  }

  /** Takes back the collateral of a position opened under other proofs than the program's (refund_outdated). Needs no proof or memo. */
  async refund(account: string): Promise<{ signature: string }> {
    const pk = new PublicKey(account);
    const a = await this.o.chain.account(pk);
    if (!a) throw new Error("No such position.");
    const marketId = await this.marketId(a.market as PublicKey);
    if (marketId === null) throw new Error("This position's market is not a market of this program.");
    if (!this.outdated(a)) throw new Error("This position is not outdated: close and settle it instead.");
    await this.ask(`Take back the collateral of outdated position ${account} on market ${marketId}.`);
    let signature = "";
    await refundOutdatedPosition({
      program: this.o.program, owner: this.o.owner, marketId, account: pk,
      fetchAccount: () => this.o.chain.account(pk),
      fetchMarket: async () => (await this.o.chain.market(marketId)).raw,
      simulate: (ixs) => this.o.chain.simulate(ixs),
      send: async (ixs) => { signature = await this.o.chain.send(ixs); },
    });
    return { signature };
  }

  /** New range around the current mark, same width as at open; proves and sends refresh. */
  async refresh(account: string): Promise<{ signature: string }> {
    const { pk, a, memo, marketId } = await this.mine(account);
    if (Object.keys(a.status)[0] !== "open") throw new Error("This position is no longer open.");
    const m = await this.priced(marketId);
    const range = rangeAround(m.markQ64, memo.widthBps);
    const iProof = accruedFundingIndex(big(m.raw.fundingIndex), Number(m.raw.lastFundingTs), big(m.raw.ratePerHour), big(m.raw.maxRatePerHour), m.now - 10);
    const fmax = fmaxFor(big(m.raw.maxRatePerHour), big(a.rangeLifetimeSecs), big(a.refreshSlackSecs));
    const { posSecret, salt } = await positionOpening(this.o.keys, pk, Uint8Array.from(a.memo));
    const w = await refreshWitness({
      posSecret, salt, side: memo.side, N: memo.N, C: big(a.collateral), account: pk, owner: this.o.owner, seq: big(a.seq), paramsVersion: BigInt(a.paramsVersion),
      E: big(a.entryQ64), Isnap: big(a.fundingSnapshot), Inow: iProof, Fmax: fmax, lo: range.lo, hi: range.hi, maintBps: BigInt(a.maintBps),
    });
    const proof = await this.o.prover.prove("refresh", w);
    return { signature: await this.o.chain.send(await refreshIx(this.o.program, { marketId, owner: this.o.owner, accountId: big(a.accountId), lo: range.lo, hi: range.hi, iProof, proof, remaining: m.remaining })) };
  }

  async close(account: string): Promise<{ signature: string }> {
    const { a, marketId } = await this.mine(account);
    if (Object.keys(a.status)[0] !== "open") throw new Error("Only an open position can be closed.");
    await this.ask(`Close position ${account} on market ${marketId}.`);
    // The program reads the market's price at the request, so it needs the price accounts as they are now.
    const { remaining, pre } = await this.o.chain.closeAccess((await this.o.chain.market(marketId)).raw);
    return { signature: await this.o.chain.send([...pre, ...(await requestCloseIx(this.o.program, { marketId, owner: this.o.owner, accountId: big(a.accountId), remaining }))]) };
  }

  /** Proves the payout and settles once the close has filled (or after a forfeit). */
  async settle(account: string): Promise<{ signature: string; payout: string }> {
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
    const signature = await this.o.chain.send([ata, ...(await settleIx(this.o.program, { marketId, owner: this.o.owner, accountId: big(a.accountId), dest, p: P, proof }))]);
    return { signature, payout: P.toString() };
  }
}
