/**
 * Price sources for PAPER perps: reads the real launch curves (Tier 0) and the real Raydium pools (graduated markets)
 * and turns them into the `PriceView` the engine prices from, mirroring `price_view` / `pool_view` in
 * programs/ringside_perps/src/lib.rs. Read-only: it never sends a transaction.
 *
 *   PriceSource   the interface tests fake (discover, read, solUsd).
 *   RpcPriceSource  the real one: any Solana RPC (PAPER_RPC_URL), rate limited.
 *   PriceCache    TTL cache on top of a source, shared by the crank and the API.
 *
 * SOL/USD: the sponsored Pyth feed account on the same RPC (parsed like the program's `pyth::read_sol_usd`), then Hermes when a
 * key is configured (PYTH_API_KEY, as client/src/pyth.ts), then the configured fallback (PAPER_SOL_USD). It only sizes OI caps.
 */
import { OPENING_CROSSED, OPENING_WINDOW, decodeOpening } from "../opening.js";
import { orderMints, WSOL_MINT, decodeCurve, launchPoolAddress, canonicalPoolAddress, poolAccounts, LAUNCH_PROGRAM, NETWORK } from "../graduation.js";
import { poolFeeTotal, poolTwapObs, POOL_TWAP_SECONDS, netOfFees } from "../perps/pool.js";
import { TWAP_WINDOW_SLOTS, SOL_PRICE_MAX_AGE } from "../perps/math.js";
import type { PriceView } from "./engine.js";

const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function b58(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = "";
  while (n > 0n) { s = ALPHA[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x === 0) s = "1" + s; else break; }
  return s;
}

export interface TokenQuote {
  mint: string; curve: string; creator: string; name: string; symbol: string;
  createdSlot: bigint; createdTs: bigint;
  /** Set for a launch with an opening window (absent: it trades from its creation). */
  opening?: CurveOpening;
  /** The curve sold out (Tier 0 markets then only reduce). */ complete: boolean;
  /** The curve migrated to a Raydium pool (the market is Tier 1). */ migrated: boolean;
  virtualSol: bigint; virtualTokens: bigint;
  /** What the engine prices from: curve TWAP / spot / virtual SOL, or the pool's. */
  view: PriceView;
  /** The curve's TWAP over the 750-slot window at the read slot (used to anchor a new market's band). */
  curveTwapQ64: bigint;
  /** Set for an external market (a real pool that is not a Ringside launch, see external.ts). `curve` is then the pool address and `creator` is empty. */
  external?: ExternalInfo;
  /** Set for a Hyperliquid market (hyperliquid.ts). Its Q64 prices are USD per coin, not lamports per base unit (`quote` is then "usd"). */
  quote?: "sol" | "usd";
  hl?: HlInfo;
  /** A source with its own clock (Hyperliquid has no Solana slot) says which slot the quote belongs to; the cache then uses it instead of the read's slot. */
  slot?: bigint;
}
export interface HlInfo {
  /** HL's own name (BTC, kPEPE ...), already validated as [A-Za-z0-9]{1,20}. */ name: string;
  /** HL's max leverage for the coin */ maxLeverage: number;
  /** Delisted on HL: the market only reduces. */ delisted: boolean;
  /** HL open interest in USD (6 dp base units) at markPx, and the unscaled per-side cap derived from it. */ oiUsd: bigint; capUsd: bigint;
  /** HL's 24 h notional volume, USD (display only). */ dayNtlVlm: number;
  /** HL's prevDayPx (its price 24 h ago) as USD per coin, Q64: the real 24 h change is markPx against it. Null when HL gave none. */ prevDayPxQ64?: bigint | null;
}
export interface ExternalInfo { venue: "pumpswap" | "raydium-cpswap" | "raydium-amm" | "meteora-damm2" | "meteora-dlmm"; pool: string; /** token decimals (the engine prices lamports per base unit) */ decimals: number; /** the pool's creation time (GeckoTerminal), when known */ createdMs?: number; /** seconds until the TWAP window is full, while the market is warming */ warmEtaSec?: number; /** added by a user's search (evicted after 24 h without trades) */ onDemand?: boolean }
export interface SolUsd { e6: bigint; ts: bigint; source: "pyth" | "hermes" | "fallback" }
/**
 * An external market the source stopped listing for good-reason (docs/delisting.md): "drained" (real SOL liquidity under the floor for a sustained time),
 * "broken" (the pool cannot be read: closed, emptied, swaps disabled ...), "inactive" (no swap at all for hours) or "unsafe" (the token's mint turned dangerous: a freeze or mint authority, a hook or delegate ... appeared, tokensafety.ts). Open positions on it are VOIDED (no price is
 * needed or carried: nothing about a dead pool's price is trusted).
 */
export interface DelistNotice {
  mint: string; pool: string; symbol: string; name: string; decimals: number; reason: "drained" | "broken" | "inactive" | "unsafe"; detail: string; atMs: number;
}
export interface PriceSource {
  /** Every launch token, with its curve state. May be cached by the source. */
  discover(): Promise<TokenQuote[]>;
  /** Fresh quotes for these mints and the slot they were read at. */
  read(mints: string[]): Promise<{ slot: bigint; quotes: TokenQuote[] }>;
  solUsd(): Promise<SolUsd | null>;
  /** Optional: called by `PriceCache.refresh` on every crank (external sources sample their pools here). Errors are swallowed. */
  tick?(): Promise<void>;
  /** Optional: mints whose pools the source dropped since the last call; the cache forgets them. */
  evicted?(): string[];
  /** Optional: markets the source delisted since the last call (drained, broken or dead pools). The cache forgets them at once; the service settles what is still open on them. */
  delisted?(): DelistNotice[];
  /** Optional: JSON-safe health of the source's external pools (served by /paper/status). */
  status?(): unknown;
  /** Optional: JSON-safe health of the Hyperliquid source (served by /paper/status). */
  hlStatus?(): unknown;
}

// ---- curve maths ------------------------------------------------------------------------------------------------
const U128 = 1n << 128n;
const dv = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const u128 = (v: DataView, o: number) => v.getBigUint64(o, true) | (v.getBigUint64(o + 8, true) << 64n);
const OBSERVATIONS = 32;

export interface CurveFull {
  mint: string; creator: string; name: string; symbol: string;
  virtualSol: bigint; virtualTokens: bigint; realSol: bigint;
  complete: boolean; migrated: boolean; createdSlot: bigint; createdTs: bigint;
  priceCumulative: bigint; lastPriceQ64: bigint; lastSlot: bigint;
  observations: { slot: bigint; cumulative: bigint }[]; obsCount: number;
  opening?: CurveOpening;
}
/** A launch with an opening window: whether its batch has crossed, and if so when and for how many tokens. */
export type CurveOpening = { crossed: false } | { crossed: true; openedSlot: bigint; batchTokensOut: bigint };
/** Curve account layout (graduation.ts `decodeCurve` documents it): the fields the TWAP needs, which `decodeCurve` skips. */
export function decodeCurveFull(key: string, d: Uint8Array): CurveFull {
  const base = decodeCurve(key as never, d);
  const v = dv(d);
  const creator = b58(d.subarray(40, 72));
  let o = 72;
  const strs: string[] = [];
  for (let i = 0; i < 3; i++) { const n = v.getUint32(o, true); strs.push(new TextDecoder().decode(d.subarray(o + 4, o + 4 + n))); o += 4 + n; }
  o += 8 * 7; // virtual_sol .. dev_unlock_ts, at o - 56
  const createdSlot = v.getBigUint64(o + 2, true);
  const priceCumulative = u128(v, o + 18), lastPriceQ64 = u128(v, o + 34), lastSlot = v.getBigUint64(o + 50, true);
  const obsAt = o + 58;
  const observations = Array.from({ length: OBSERVATIONS }, (_, i) => ({ slot: v.getBigUint64(obsAt + i * 24, true), cumulative: u128(v, obsAt + i * 24 + 8) }));
  const obsCount = d[obsAt + OBSERVATIONS * 24 + 1];
  const o2 = decodeOpening(key as never, d);
  const opening: CurveOpening | undefined = o2.openingStatus === OPENING_CROSSED ? { crossed: true, openedSlot: o2.openedSlot, batchTokensOut: o2.batchTokensOut }
    : o2.openingStatus === OPENING_WINDOW ? { crossed: false } : undefined;
  return {
    ...(opening ? { opening } : {}),
    mint: base.mint, creator, name: strs[0], symbol: strs[1], virtualSol: base.virtualSol, virtualTokens: base.virtualTokens, realSol: base.realSol,
    complete: base.complete, migrated: base.migrated, createdSlot, createdTs: base.createdTs, priceCumulative, lastPriceQ64, lastSlot, observations, obsCount,
  };
}
/** `Curve::twap_q64`: the newest observation at least `window` old (else the oldest), cumulative extended to `now` at the last price. */
export function curveTwapQ64(c: CurveFull, now: bigint, window: bigint = TWAP_WINDOW_SLOTS): bigint {
  const cutoff = now > window ? now - window : 0n;
  let best: { slot: bigint; cumulative: bigint } | null = null, oldest: { slot: bigint; cumulative: bigint } | null = null;
  for (let i = 0; i < c.obsCount; i++) {
    const o = c.observations[i];
    if (o.slot <= cutoff && (!best || o.slot > best.slot)) best = o;
    if (!oldest || o.slot < oldest.slot) oldest = o;
  }
  const start = best ?? oldest;
  if (!start || now <= start.slot) return c.lastPriceQ64;
  const dt = now > c.lastSlot ? now - c.lastSlot : 0n;
  const cum = (c.priceCumulative + c.lastPriceQ64 * dt) % U128;
  return ((cum - start.cumulative + U128) % U128) / (now - start.slot);
}
/** `ringside_launch::initial_price_q64`: the curve's launch price (30 virtual SOL on mainnet, 0.5 on devnet). */
export const initialPriceQ64 = (network: "mainnet" | "devnet" = NETWORK): bigint =>
  ((network === "mainnet" ? 30_000_000_000n : 500_000_000n) << 64n) / (1_073_000_000n * 1_000_000n);

/**
 * `ringside_launch::Curve::cross_price_q64`: the curve's price right after a cross that bought
 * `batchTokensOut` (the launch price if it bought nothing).
 */
export function crossPriceQ64(batchTokensOut: bigint, network: "mainnet" | "devnet" = NETWORK): bigint {
  if (batchTokensOut === 0n) return initialPriceQ64(network);
  const vs = network === "mainnet" ? 30_000_000_000n : 500_000_000n, vt = 1_073_000_000n * 1_000_000n;
  const y = vt - batchTokensOut, x = (vs * vt + y - 1n) / y;
  return (x << 64n) / y;
}

/** `price_view` for a market on its curve (Tier 0). */
export const curveView = (c: CurveFull, slot: bigint): PriceView => ({ twap: curveTwapQ64(c, slot), spot: c.lastPriceQ64, solReserve: c.virtualSol, warming: false });

/**
 * `pool_view`: price a graduated token from its Raydium pool. `tokenAmount`/`solAmount` are the vault balances; they are taken net of the
 * pool's accrued fees. Never uses the pool's live price for the TWAP: with no observation history the market is priced at `warmPrice`
 * (flagged warming). Returns null when the pool is unusable (the program's BadPool).
 */
export function poolView(mint: string, pool: Uint8Array, obs: Uint8Array, tokenAmount: bigint, solAmount: bigint, warmPrice: bigint, nowSec: bigint): PriceView | null {
  if (pool.length < 413) return null;
  const tokenIs0 = orderMints(mint as never, WSOL_MINT)[0] === mint;
  const tokens = netOfFees(tokenAmount, poolFeeTotal(pool, !tokenIs0));
  const sol = netOfFees(solAmount, poolFeeTotal(pool, tokenIs0));
  if (tokens <= 0n || sol <= 0n) return null;
  const spot = ((sol << 32n) / tokens) << 32n;
  const t = poolTwapObs(obs, tokenIs0, nowSec);
  if (t && nowSec - t[1] <= POOL_TWAP_SECONDS) return { twap: t[0] << 32n, spot, solReserve: sol, warming: false };
  if (t) return { twap: t[0] << 32n, spot, solReserve: sol, warming: true };
  return { twap: warmPrice, spot, solReserve: sol, warming: true };
}
/** SPL token account amount (offset 64). */
export const tokenAccountAmount = (d: Uint8Array | null): bigint => (d && d.length >= 72 ? dv(d).getBigUint64(64, true) : 0n);

// ---- Pyth --------------------------------------------------------------------------------------------------------
/** Keep in step with client/src/pyth.ts (a test compares them): that module also loads the poster's heavy dependencies, so it is not imported here. */
export const SOL_USD_FEED_ID = "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
export const SPONSORED_SOL_USD = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
const PRICE_UPDATE_V2 = [34, 241, 35, 99, 157, 126, 244, 205];
/** `pyth::read_sol_usd`: SOL/USD with 6 decimals and its publish time, or null when invalid, stale (> `maxAge`), or the confidence is over 2%. */
export function readSolUsd(d: Uint8Array, nowSec: bigint, maxAge = BigInt(SOL_PRICE_MAX_AGE)): { e6: bigint; ts: bigint } | null {
  if (d.length < 101 || PRICE_UPDATE_V2.some((b, i) => d[i] !== b) || d[40] !== 1) return null;
  const feed = Buffer.from(d.subarray(41, 73)).toString("hex");
  if (`0x${feed}` !== SOL_USD_FEED_ID) return null;
  const v = dv(d);
  const price = v.getBigInt64(73, true), conf = v.getBigUint64(81, true), expo = v.getInt32(89, true), ts = v.getBigInt64(93, true);
  if (price <= 0n || nowSec - ts > maxAge || ts > nowSec + 5n || conf * 10_000n > price * 200n) return null;
  const shift = 6 + expo;
  const e6 = shift >= 0 ? price * 10n ** BigInt(shift) : price / 10n ** BigInt(-shift);
  return e6 > 0n && e6 < 1n << 64n ? { e6, ts } : null;
}

// ---- RPC ---------------------------------------------------------------------------------------------------------
export interface PaperRpc {
  getSlot(): Promise<bigint>;
  /** Every Curve account of the launch program. */
  getCurves(): Promise<{ key: string; data: Uint8Array }[]>;
  getMultiple(keys: string[]): Promise<(Uint8Array | null)[]>;
  /** Like `getMultiple` but with each account's owner program (external pools are only trusted when owned by the venue's program). */
  getMultipleInfo?(keys: string[]): Promise<({ data: Uint8Array; owner: string } | null)[]>;
  /** Optional: the cluster's genesis hash (startup cluster check). */
  getGenesisHash?(): Promise<string>;
  /** Optional: whether an account exists on chain (getAccountInfo is not null). */
  accountExists?(key: string): Promise<boolean>;
  /** Optional: the (up to 20) largest token accounts of a mint with their raw balances, largest first (holder concentration, tokensafety.ts). Without it the check is skipped. */
  getTokenLargestAccounts?(mint: string): Promise<{ address: string; amount: bigint }[]>;
}
/** The real RPC (@solana/kit). Only used when PAPER_RPC_URL is configured; tests never reach it. */
export async function kitPaperRpc(url: string): Promise<PaperRpc> {
  const kit = await import("@solana/kit");
  const { createHash } = await import("node:crypto");
  const rpc = kit.createSolanaRpc(url);
  const curveDisc = b58(new Uint8Array(createHash("sha256").update("account:Curve").digest().subarray(0, 8)));
  const b64 = (a: { data: [string, string] } | null) => (a ? new Uint8Array(Buffer.from(a.data[0], "base64")) : null);
  return {
    async getSlot() { return BigInt(await rpc.getSlot({ commitment: "confirmed" }).send()); },
    async getGenesisHash() { return String(await rpc.getGenesisHash().send()); },
    async accountExists(key) { return (await rpc.getAccountInfo(key as never, { encoding: "base64", commitment: "confirmed" }).send()).value !== null; },
    async getTokenLargestAccounts(mint) {
      const r = (await rpc.getTokenLargestAccounts(mint as never, { commitment: "confirmed" }).send()) as unknown as { value: { address: string; amount: string }[] };
      return r.value.slice(0, 20).map((a) => ({ address: String(a.address), amount: BigInt(a.amount) }));
    },
    async getCurves() {
      const res = (await rpc.getProgramAccounts(LAUNCH_PROGRAM, { encoding: "base64", filters: [{ memcmp: { offset: 0n, bytes: curveDisc as never, encoding: "base58" } }] }).send()) as unknown as { pubkey: string; account: { data: [string, string] } }[];
      return res.map((a) => ({ key: a.pubkey, data: b64(a.account)! }));
    },
    async getMultiple(keys) {
      const out: (Uint8Array | null)[] = [];
      for (let i = 0; i < keys.length; i += 100) {
        const r = await rpc.getMultipleAccounts(keys.slice(i, i + 100) as never, { encoding: "base64", commitment: "confirmed" }).send();
        for (const a of r.value as unknown as ({ data: [string, string] } | null)[]) out.push(b64(a));
      }
      return out;
    },
    async getMultipleInfo(keys) {
      const out: ({ data: Uint8Array; owner: string } | null)[] = [];
      for (let i = 0; i < keys.length; i += 100) {
        const r = await rpc.getMultipleAccounts(keys.slice(i, i + 100) as never, { encoding: "base64", commitment: "confirmed" }).send();
        for (const a of r.value as unknown as ({ data: [string, string]; owner: string } | null)[]) out.push(a ? { data: b64(a)!, owner: String(a.owner) } : null);
      }
      return out;
    },
  };
}

/** Serialises RPC calls and spaces them by 1000 / maxRps ms. Shared by every source that reads through one RPC. */
export class RateLimiter {
  private last = 0;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private maxRps: () => number, private nowMs: () => number = Date.now) {}
  run<T>(fn: () => Promise<T>): Promise<T> {
    const gap = 1000 / this.maxRps();
    const run = async () => {
      const wait = this.last + gap - this.nowMs();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.last = this.nowMs();
      return fn();
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }
}

export interface RpcSourceOptions {
  rpc: PaperRpc;
  nowMs?: () => number;
  /** How long the curve list (getProgramAccounts) is reused. Default 60 s. */
  discoveryMs?: number;
  /** At most this many RPC calls per second (default 8); calls wait their turn. */
  maxRps?: number;
  /** Fallback SOL/USD (PAPER_SOL_USD) when neither Pyth nor Hermes gives a fresh price. */
  fallbackSolUsd?: number;
  /** Oldest Pyth price accepted, seconds (default 120, the program's limit). */
  solMaxAgeSec?: number;
  hermesUrl?: string; pythApiKey?: string;
  fetchHermes?: () => Promise<{ e6: bigint; ts: bigint } | null>;
  /** Share one limiter with other sources on the same RPC (default: a private one). */
  limiter?: RateLimiter;
  /** Mainnet only: whether the Ringside launch program exists on chain. When it does not, curve discovery (getProgramAccounts) is skipped and re-checked every `launchRecheckMs`. */
  launchProgramExists?: () => Promise<boolean>;
  launchRecheckMs?: number;
  log?: (m: string) => void;
}
export class RpcPriceSource implements PriceSource {
  private nowMs: () => number;
  private curves: { at: number; list: CurveFull[]; keys: Map<string, string> } | null = null;
  private poolAddr = new Map<string, string>();
  private lim: RateLimiter;
  constructor(private o: RpcSourceOptions) { this.nowMs = o.nowMs ?? Date.now; this.lim = o.limiter ?? new RateLimiter(() => this.o.maxRps ?? 8, this.nowMs); }

  /** Serialises RPC calls and spaces them by 1000 / maxRps ms. */
  private limited<T>(fn: () => Promise<T>): Promise<T> { return this.lim.run(fn); }

  private launchAbsent: { checkedAt: number } | null = null;
  private launchLogged = false;
  /** True when the launch program is known to be missing (checked at most hourly while missing; a failed check counts as present). */
  private async launchMissing(now: number): Promise<boolean> {
    const check = this.o.launchProgramExists;
    if (!check) return false;
    if (this.launchAbsent && now - this.launchAbsent.checkedAt < (this.o.launchRecheckMs ?? 3_600_000)) return true;
    if (!this.launchAbsent && this.curves) return false; // already found once
    let exists = true;
    try { exists = await this.limited(check); } catch { exists = true; }
    if (exists) { this.launchAbsent = null; return false; }
    this.launchAbsent = { checkedAt: now };
    if (!this.launchLogged) { this.launchLogged = true; this.o.log?.("[paper] the Ringside launch program does not exist on this cluster: skipping curve discovery (getProgramAccounts), re-checking hourly"); }
    return true;
  }

  private async loadCurves(force = false): Promise<CurveFull[]> {
    const now = this.nowMs();
    if (await this.launchMissing(now)) { this.curves = { at: now, list: [], keys: new Map() }; return []; }
    if (!force && this.curves && now - this.curves.at < (this.o.discoveryMs ?? 60_000)) return this.curves.list;
    const raw = await this.limited(() => this.o.rpc.getCurves());
    const list: CurveFull[] = [], keys = new Map<string, string>();
    for (const a of raw) {
      try { const c = decodeCurveFull(a.key, a.data); list.push(c); keys.set(c.mint, a.key); } catch { /* an account that does not decode is not a token we can price */ }
    }
    this.curves = { at: now, list, keys };
    return list;
  }

  private toQuote(c: CurveFull, key: string, view: PriceView, slot: bigint): TokenQuote {
    return {
      mint: c.mint, curve: key, creator: c.creator, name: c.name, symbol: c.symbol, createdSlot: c.createdSlot, createdTs: c.createdTs, ...(c.opening ? { opening: c.opening } : {}),
      complete: c.complete, migrated: c.migrated, virtualSol: c.virtualSol, virtualTokens: c.virtualTokens, view, curveTwapQ64: curveTwapQ64(c, slot),
    };
  }

  async discover(): Promise<TokenQuote[]> {
    const list = await this.loadCurves();
    const slot = await this.limited(() => this.o.rpc.getSlot());
    // Migrated tokens are priced from their pool: discovery lists them at the curve's final price (warming) until `read`.
    return list.map((c) => this.toQuote(c, this.curves!.keys.get(c.mint)!, c.migrated ? { twap: finalPrice(c), spot: finalPrice(c), solReserve: c.virtualSol, warming: true } : curveView(c, slot), slot));
  }

  async read(mints: string[]): Promise<{ slot: bigint; quotes: TokenQuote[] }> {
    const slot = await this.limited(() => this.o.rpc.getSlot());
    await this.loadCurves();
    const keys = mints.map((m) => this.curves!.keys.get(m)).filter((k): k is string => !!k);
    const fresh = keys.length ? await this.limited(() => this.o.rpc.getMultiple(keys)) : [];
    const quotes: TokenQuote[] = [];
    const nowSec = BigInt(Math.floor(this.nowMs() / 1000));
    for (let i = 0; i < keys.length; i++) {
      const data = fresh[i];
      if (!data) continue;
      let c: CurveFull;
      try { c = decodeCurveFull(keys[i], data); } catch { continue; }
      let view: PriceView = curveView(c, slot);
      if (c.migrated) view = (await this.poolViewFor(c, nowSec)) ?? { twap: finalPrice(c), spot: finalPrice(c), solReserve: c.virtualSol, warming: true };
      quotes.push(this.toQuote(c, keys[i], view, slot));
    }
    return { slot, quotes };
  }

  /** Launch pool PDA first; a curve that migrated before it existed lives at Raydium's canonical pool (graduation.ts `marketPoolAddress`). */
  private async poolViewFor(c: CurveFull, nowSec: bigint): Promise<PriceView | null> {
    const tryPool = async (addr: string) => {
      const p = await poolAccounts(c.mint as never, addr as never);
      const [pool, obs, tv, sv] = await this.limited(() => this.o.rpc.getMultiple([p.pool, p.observation, p.tokenVault, p.solVault]));
      return pool && obs ? poolView(c.mint, pool, obs, tokenAccountAmount(tv), tokenAccountAmount(sv), finalPrice(c), nowSec) : null;
    };
    const known = this.poolAddr.get(c.mint);
    if (known) return tryPool(known);
    const launch = await launchPoolAddress(c.mint as never);
    const v = await tryPool(launch);
    if (v) { this.poolAddr.set(c.mint, launch); return v; }
    const canon = await canonicalPoolAddress(c.mint as never);
    const w = await tryPool(canon);
    if (w) this.poolAddr.set(c.mint, canon);
    return w;
  }

  async solUsd(): Promise<SolUsd | null> {
    const nowSec = BigInt(Math.floor(this.nowMs() / 1000));
    const maxAge = BigInt(this.o.solMaxAgeSec ?? SOL_PRICE_MAX_AGE);
    try {
      const [d] = await this.limited(() => this.o.rpc.getMultiple([SPONSORED_SOL_USD]));
      const p = d ? readSolUsd(d, nowSec, maxAge) : null;
      if (p) return { ...p, source: "pyth" };
    } catch { /* fall through to the next source */ }
    if (this.o.fetchHermes || this.o.pythApiKey) {
      try {
        const h = await (this.o.fetchHermes ?? (() => fetchHermes(this.o.hermesUrl, this.o.pythApiKey)))();
        if (h && nowSec - h.ts <= maxAge) return { ...h, source: "hermes" };
      } catch { /* fall through */ }
    }
    const f = this.o.fallbackSolUsd;
    return f && f > 0 ? { e6: BigInt(Math.round(f * 1e6)), ts: nowSec, source: "fallback" } : null;
  }
}
const finalPrice = (c: CurveFull): bigint => (c.virtualTokens > 0n ? (c.virtualSol << 64n) / c.virtualTokens : c.lastPriceQ64);

/** Hermes' latest SOL/USD (needs PYTH_API_KEY since Aug 2026), through the same client client/src/pyth.ts uses. */
async function fetchHermes(url = process.env.HERMES_URL ?? "https://hermes.pyth.network", apiKey?: string): Promise<{ e6: bigint; ts: bigint } | null> {
  const { HermesClient } = await import("@pythnetwork/hermes-client");
  const h = new HermesClient(url, apiKey ? { accessToken: apiKey } : {});
  const r = await h.getLatestPriceUpdates([SOL_USD_FEED_ID], { encoding: "hex", parsed: true });
  const p = r.parsed?.[0]?.price;
  if (!p) return null;
  const price = BigInt(p.price), shift = 6 + Number(p.expo);
  const e6 = shift >= 0 ? price * 10n ** BigInt(shift) : price / 10n ** BigInt(-shift);
  return e6 > 0n ? { e6, ts: BigInt(p.publish_time) } : null;
}

// ---- cache -------------------------------------------------------------------------------------------------------
export interface CachedQuote { quote: TokenQuote; slot: bigint; fetchedMs: number }
export interface PriceCacheOptions {
  nowMs?: () => number;
  /** A quote older than this is re-read before a trade. Default 4 s. */
  ttlMs?: number;
  /** Everything is re-read at this interval (default 30 s); markets with positions on every crank. */
  fullRefreshMs?: number;
  /** A trade is refused when the quote could not be refreshed within this. Default 30 s. */
  maxStaleMs?: number;
  /** SOL/USD is re-read at most this often (default 15 s). */
  solTtlMs?: number;
}
export class PriceCache {
  private q = new Map<string, CachedQuote>();
  private sol: { at: number; v: SolUsd | null } | null = null;
  private lastFull = -Infinity;
  private inflight = new Map<string, Promise<void>>();
  /** Delisted markets the service has not settled yet (kept here, not lost, if the crank stops half way). */
  private delistedQ: DelistNotice[] = [];
  private nowMs: () => number;
  private startedMs: number;
  constructor(private src: PriceSource, private o: PriceCacheOptions = {}) { this.nowMs = o.nowMs ?? Date.now; this.startedMs = this.nowMs(); }
  get ttlMs() { return this.o.ttlMs ?? 4_000; }
  get maxStaleMs() { return this.o.maxStaleMs ?? 30_000; }

  /** One crank's refresh: markets with positions (`watch`) always; the whole list when due. Errors are thrown after whatever succeeded is kept. */
  async refresh(watch: string[] = []): Promise<void> {
    const now = this.nowMs();
    // Right after start, sources are still resolving (external pools need a few reads before they list), so the whole list is refreshed every
    // 30 s for the first 10 min, then at fullRefreshMs (which may be minutes, to save RPC credits).
    const every = now - this.startedMs < 600_000 ? Math.min(30_000, this.o.fullRefreshMs ?? 30_000) : (this.o.fullRefreshMs ?? 30_000);
    const full = now - this.lastFull >= every;
    if (this.src.tick) { try { await this.src.tick(); } catch { /* an external source that fails keeps its own status; the crank goes on */ } }
    if (this.src.evicted) { try { for (const m of this.src.evicted()) { if (!watch.includes(m)) this.q.delete(m); } } catch { /* ignore */ } }
    if (this.src.delisted) { try { for (const d of this.src.delisted()) { this.q.delete(d.mint); this.delistedQ.push(d); } } catch { /* ignore */ } }
    let mints = [...new Set(watch)];
    if (full) {
      const all = await this.src.discover();
      for (const t of all) if (!this.q.has(t.mint)) this.q.set(t.mint, { quote: t, slot: 0n, fetchedMs: -Infinity }); // listed, price not read yet
      mints = [...new Set([...all.map((t) => t.mint), ...mints])];
    }
    if (mints.length) await this.load(mints);
    if (full) this.lastFull = now;
    await this.solUsd(true);
  }
  private async load(mints: string[]) {
    const { slot, quotes } = await this.src.read(mints);
    const at = this.nowMs();
    for (const t of quotes) this.q.set(t.mint, { quote: t, slot: t.slot ?? slot, fetchedMs: at });
  }
  /** The cached quote, re-read first when older than the TTL (concurrent callers share one read). */
  async fresh(mint: string): Promise<CachedQuote | null> {
    const c = this.q.get(mint);
    if (c && this.nowMs() - c.fetchedMs <= this.ttlMs) return c;
    let p = this.inflight.get(mint);
    if (!p) { p = this.load([mint]).finally(() => this.inflight.delete(mint)); this.inflight.set(mint, p); }
    try { await p; } catch { /* serve the cached quote if it is still young enough */ }
    const n = this.q.get(mint);
    return n && this.nowMs() - n.fetchedMs <= this.maxStaleMs ? n : null;
  }
  /** How long ago this quote was read, by the cache's own clock. */
  ageMs(c: CachedQuote): number { return this.nowMs() - c.fetchedMs; }
  /** The delisted markets reported by the source and not yet handed over (the service settles them, then calls `delistDone`). */
  pendingDelists(): DelistNotice[] { return [...this.delistedQ]; }
  delistDone(mint: string) { this.delistedQ = this.delistedQ.filter((d) => d.mint !== mint); }
  get(mint: string): CachedQuote | undefined { return this.q.get(mint); }
  /** Reads one mint now and keeps its quote (a market that was just added); throws when the source cannot read it. */
  async prime(mint: string): Promise<CachedQuote | null> { await this.load([mint]); return this.q.get(mint) ?? null; }
  /** Health of the source's external pools, when it has any (null otherwise). */
  sourceStatus(): unknown { return this.src.status ? this.src.status() : null; }
  /** Health of the Hyperliquid source (null when it is off). */
  hlStatus(): unknown { return this.src.hlStatus ? this.src.hlStatus() : null; }
  list(): CachedQuote[] { return [...this.q.values()]; }
  async solUsd(force = false): Promise<SolUsd | null> {
    const now = this.nowMs();
    if (!force && this.sol && now - this.sol.at < (this.o.solTtlMs ?? 15_000)) return this.sol.v;
    let v: SolUsd | null = null;
    try { v = await this.src.solUsd(); } catch { v = null; }
    this.sol = { at: now, v: v ?? this.sol?.v ?? null };
    return this.sol.v;
  }
}
