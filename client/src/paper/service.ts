/**
 * PAPER perps service: glue between the pure engine (engine.ts), the price cache (prices.ts) and the SQLite store (store.ts).
 * Everything here is simulation: paper USDC accounts, a paper LP vault, instant fills at the engine's price. No wallet is ever
 * asked to sign anything and nothing here sends a transaction. Every record returned carries `paper: true`.
 */
import * as E from "./engine.js";
import { EngineError, type Clock, type Market, type Position, type PriceView, type Side, type Vault } from "./engine.js";
import { backfillHl, type BackfillOptions } from "./hlbackfill.js";
import type { ResolveResult } from "./resolve.js";
import { VENUE_LABEL } from "./poolbase.js";
import { HL_SOLANA_MINTS, hlDisplayName, type TokenInfoService } from "./tokeninfo.js";
import { PriceHistory, fraction, DAY_MS, MINUTE_MS, type Candle } from "./history.js";
import { SELL_PAUSE_SLOTS } from "../openingquote.js";
import { initialPriceQ64, crossPriceQ64, type CachedQuote, type DelistNotice, type PriceCache, type SolUsd } from "./prices.js";
import { CLOSING, type AccountRow, type DelistedRow, type LeaderRow, type LimitOrderRow, type PaperStore, type PositionRow, type TradeKind, type TradeRow, type TradeTrigger } from "./store.js";
import { DEFAULT_SEASON_DAYS, defaultSeasonConfig, listSeasons, resolveSeason, seasonIndexAt, seasonWindow, type SeasonConfig } from "./seasons.js";
import { limitCrossed, triggerHit, triggerProblem, type TriggerKind } from "./triggers.js";
import { HISTORY_MIN, LP_CAP_DEFAULT, RiskTracker, gridFromCandles, type LpCapConfig, type RiskAssessment } from "./volrisk.js";
import { DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS } from "../perps/math.js";

import { PaperError } from "./errors.js";
import { ephemeralPseudonymKey, pseudonym } from "./pseudonym.js";
export { PaperError };
const err = (status: number, code: string, message: string) => new PaperError(status, code, message);

export const USDC = 1_000_000n;
export interface PaperConfig {
  /** PAPER_START_USDC */ startUsdc: bigint;
  /** PAPER_TOPUP_USDC: one top-up */ topupUsdc: bigint;
  /** Minimum seconds between top-ups (24 h). */ topupIntervalSec: number;
  /** A top-up needs the account's total worth (cash + positions + LP) below this: a busted account only (default 10% of the start). */ topupBelowUsdc: bigint;
  /** Lifetime top-ups per wallet. */ topupMaxTotalUsdc: bigint;
  /** Paper USDC the treasury sentinel puts in the vault at first start (the real vault is seeded the same way). */ vaultSeedUsdc: bigint;
  minSizeUsdc: bigint; maxPositions: number; leaderboardMinTrades: number;
  /** PAPER_CAP_MULT: multiplies the market OI cap in PAPER only (devnet testing; setup.ts refuses > 1 on mainnet). */ capMult: number;
  /** Balance scale: paper caps are multiplied by startUsdc / BASE_START_USDC so a bigger paper balance keeps the real program's proportions (see capScaleFor). */ capScale: number;
  /** PAPER_TRIGGER_SLIPPAGE_BPS: slippage allowed around a stop-loss / take-profit price when it closes the position (default 300) */ triggerSlippageBps: number;
  /** Most open limit orders per wallet (10) */ maxOpenOrders: number;
  /** PAPER_ORDER_EXPIRY_SEC: default life of a limit order (7 days) */ orderExpirySec: number;
  /** PAPER_SEASON_START (unix seconds of season 0) and PAPER_SEASON_DAYS: leaderboard seasons (see seasons.ts) */ seasonStartSec: number; seasonDays: number;
  /** PAPER_VOL_RISK: the volatility risk overlay (volrisk.ts; 0 turns it off, default on) */ volRisk: boolean;
  /** PAPER_VOL_FUNDING: risk-scaled funding (the skew rate x the level's multiplier; engine `fundingRate`), default on, only with volRisk. */ volFunding: boolean;
  /** PAPER_LP_CAP_BPS: the per-market LP exposure cap, bps of the LP value at risk level 0-1 / 2-3 (default 800 / 500; 0 = off), only with volRisk. */ lpCap: LpCapConfig;
  /**
   * PAPER_LEADERBOARD_DELAY_SEC: the leaderboard only counts trades closed at least this long ago, so a row cannot be matched to a trade as it
   * happens (docs/privacy.md). 0 = live. The server's default is 3600 (setup.ts); this library default is 0 so tests and tools see live boards.
   * A trader's own `me` row is always live.
   */
  leaderboardDelaySec: number;
  /** The key of the per-season pseudonyms (pseudonym.ts): PAPER_PSEUDONYM_SECRET or derived from SESSION_SECRET; random per process when unset. */
  pseudonymKey: string;
}
export const DEFAULT_CONFIG: PaperConfig = {
  startUsdc: 10_000n * USDC, topupUsdc: 1_000n * USDC, topupIntervalSec: 86_400, topupBelowUsdc: 1_000n * USDC, topupMaxTotalUsdc: 20_000n * USDC,
  vaultSeedUsdc: 100_000n * USDC, minSizeUsdc: 1n * USDC, maxPositions: 20, leaderboardMinTrades: 3, capMult: 1, capScale: 1,
  triggerSlippageBps: 300, maxOpenOrders: 10, orderExpirySec: 7 * 86_400,
  seasonStartSec: defaultSeasonConfig().startSec, seasonDays: DEFAULT_SEASON_DAYS, volRisk: true, volFunding: true, lpCap: { ...LP_CAP_DEFAULT },
  leaderboardDelaySec: 0, pseudonymKey: ephemeralPseudonymKey(),
};
/** Owner of the vault's seed shares. Not a wallet (it cannot sign in), so nobody can withdraw it. */
/** The account size that real caps are proportioned for: a fresh mainnet coin allows about $9 per position at $150 SOL. */
export const BASE_START_USDC = 500n * USDC;
/** Cap scale for a paper balance: startUsdc / $500, rounded down, at least 1 ($10,000 -> x20). */
export const capScaleFor = (startUsdc: bigint): number => { const n = startUsdc / BASE_START_USDC; return n < 1n ? 1 : Number(n); };
export const TREASURY = "paper-treasury";
/** "1 h", "15 min", "90 s": the leaderboard delay in the board's note. */
export const fmtDelay = (sec: number): string => (sec % 3600 === 0 ? `${sec / 3600} h` : sec % 60 === 0 ? `${sec / 60} min` : `${sec} s`);

/** Decimal USDC string with 6 decimals. */
export function usd(v: bigint): string {
  const neg = v < 0n, a = neg ? -v : v;
  return `${neg ? "-" : ""}${a / USDC}.${(a % USDC).toString().padStart(6, "0")}`;
}
/** Parses a positive USDC amount (number or decimal string, at most 6 decimals, at most 1e12). */
export function parseUsdc(v: unknown, field: string, allowZero = false): bigint {
  const s = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(s)) throw err(400, "invalid_amount", `${field} must be a positive USDC amount with at most 6 decimals.`);
  const [w, f = ""] = s.split(".");
  const b = BigInt(w) * USDC + BigInt(f.padEnd(6, "0"));
  if (b === 0n && !allowZero) throw err(400, "invalid_amount", `${field} must be greater than zero.`);
  return b;
}
/** Lamports per base unit -> SOL per whole token (6 decimals unless the token says otherwise: external markets). */
const priceSol = (q64: bigint, decimals = 6): number => (Number(q64) / 2 ** 64) * 10 ** (decimals - 9);
const q64str = (q: bigint) => q.toString();
/** How a market's Q64 prices read: lamports per base unit (SOL per token, the default) or USD per coin (Hyperliquid: `quote: "usd"`, see hyperliquid.ts). */
type Quote = "sol" | "usd";
const quoteOf = (t: { quote?: Quote } | null | undefined, m?: { quote?: Quote } | null): Quote => (t?.quote === "usd" || m?.quote === "usd" ? "usd" : "sol");
/** A market with no creator (an external pool or Hyperliquid): the creator share of fees goes to the LP vault. */
const noCreator = (t: CachedQuote["quote"]): boolean => !!t.external || !!t.hl;
/** USD per coin from a Q64 USD price. */
const priceUsd = (q64: bigint): number => Number(q64) / 2 ** 64;
/**
 * The human number(s) for a Q64 price: `<name>Sol` for a SOL-quoted market (as before), `<name>Usd` for a usd-quoted one (its `<name>Sol` is null,
 * because a SOL figure would need the SOL price and would add noise to an exact USD price).
 */
const pf = (name: string, q: bigint | null, quote: Quote, dec = 6): Record<string, number | null> =>
  quote === "usd" ? { [`${name}Sol`]: null, [`${name}Usd`]: q === null ? null : priceUsd(q) } : { [`${name}Sol`]: q === null ? null : priceSol(q, dec) };

/** Most markets in the anonymous list snapshot. */
const PUBLIC_MARKETS = 1_000;
export const HISTORY_RANGES = { "5m": 5 * MINUTE_MS, "1h": 60 * MINUTE_MS, "6h": 6 * 60 * MINUTE_MS, "24h": DAY_MS, "7d": 7 * DAY_MS } as const;
export type HistoryRange = keyof typeof HISTORY_RANGES;

export interface OrderRequest {
  mint: string; side: Side; action: "open" | "increase" | "reduce" | "close";
  collateral?: bigint; sizeUsd?: bigint;
  acceptablePriceQ64?: bigint; referencePriceQ64?: bigint; slippageBps?: number;
  /** "market" (default, fills at once) or "limit" (rests until the mark crosses `limitPriceQ64`; open / increase only) */ type?: "market" | "limit";
  limitPriceQ64?: bigint; /** seconds a limit order lives (default PAPER_ORDER_EXPIRY_SEC) */ expiresInSec?: number;
  /** Stop-loss / take-profit Q64 levels set with an open or increase (null / undefined: leave as is) */ stopLossQ64?: bigint | null; takeProfitQ64?: bigint | null;
}

/** What each EngineError means over HTTP: the order is refused (409), or the request itself is wrong (400). */
const ENGINE_HTTP: Record<string, [number, string]> = {
  Paused: [409, "paused"], ReduceOnly: [409, "reduce_only"], Leverage: [409, "leverage"], OiCap: [409, "oi_cap"], AccountCap: [409, "account_cap"],
  SkewCap: [409, "skew_cap"], StaleSolPrice: [503, "sol_price_stale"], NoPosition: [404, "no_position"], Insolvent: [409, "insolvent"],
  VaultBalance: [409, "vault_balance"], BadArgs: [400, "bad_args"], ZeroAmount: [400, "invalid_amount"], AcceptablePriceRequired: [400, "acceptable_price_required"],
  WithdrawalLocked: [409, "withdrawal_locked"], WithdrawalExpired: [409, "withdrawal_expired"], WithdrawalCooldown: [409, "withdrawal_cooldown"],
  VaultHasNoAssets: [409, "vault_has_no_assets"], Healthy: [409, "healthy"], NotAdl: [409, "not_adl"], NotProfitable: [409, "not_profitable"], AdlWrongTarget: [409, "adl_wrong_target"], LpCap: [409, "lp_cap"],
};
export function httpError(e: unknown): unknown {
  if (e instanceof EngineError) { const [status, code] = ENGINE_HTTP[e.code] ?? [409, e.code.toLowerCase()]; return err(status, code, e.message === e.code ? `Refused: ${e.code}.` : e.message); }
  return e;
}

export interface ServiceOptions {
  store: PaperStore; cache: PriceCache; now?: () => number; config?: Partial<PaperConfig>;
  /** The launch program's network, for the launch price a young curve's band anchors at. */
  network?: "mainnet" | "devnet"; log?: (msg: string) => void;
  /** Per-provider RPC health for /paper/status. */
  rpcStatus?: () => unknown;
  /** Price history knobs (history.ts): how often changed candles are written to SQLite (default 60 s), and the market bound (default 200). */
  history?: { flushMs?: number; maxMarkets?: number };
  /** Logos, descriptions, links, market cap and volume from GeckoTerminal (tokeninfo.ts); omitted: markets carry none of it. */
  tokenInfo?: TokenInfoService;
  /** Backfill Hyperliquid markets' history from HL's candleSnapshot, once each per start (hlbackfill.ts); omitted: off. */
  hlBackfill?: BackfillOptions;
  /** "Search any coin" (resolve.ts): finds, verifies and adds an external market; omitted: POST /paper/markets/resolve answers 404. */
  resolver?: { resolve(mint: unknown, who: { wallet: string } | { ip: string }): Promise<ResolveResult> };
  /** Called with a mint whenever an order on it is placed (on-demand markets count it as a trade, so they are not evicted as idle). */
  onTrade?: (mint: string) => void;
}
/** An external market not re-read for this long is not listed (its price is stale: the pool is gone, drained or unreadable); trading needs a quote under 30 s old anyway. */
export const LIST_STALE_MS = 10 * 60_000;
/** The words for each delisting reason, used by the API errors, the trade log note and the UI. */
export const DELIST_TEXT: Record<DelistedRow["reason"], string> = { drained: "pool drained", broken: "pool unusable", inactive: "pool inactive", unsafe: "token unsafe" };
const delistMessage = (d: Pick<DelistedRow, "symbol" | "reason" | "ts">): string =>
  `${d.symbol || "This market"} was delisted (${DELIST_TEXT[d.reason]}) on ${new Date(d.ts * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC. Open positions were voided (closed at zero profit or loss, margin and fees returned); no new orders are accepted.`;
/** The trade-log note of a voided position: what happened and what came back. */
const voidNote = (reason: string, margin: bigint, refunded: bigint): string =>
  `Voided: ${reason}. Your position was closed with zero profit or loss and your margin (${usd(margin)} USDC)${refunded > 0n ? ` and the fees you paid (${usd(refunded)} USDC)` : ""} returned. It was not traded at any price.`;
export interface CrankReport { markets: number; liquidations: number; adls: number; errors: number; skipped: number; triggers: number; limitFills: number; expired: number }

export class PaperService {
  readonly cfg: PaperConfig;
  private store: PaperStore; private cache: PriceCache; private now: () => number; private log: (m: string) => void;
  private network: "mainnet" | "devnet" | undefined;
  private cranking = false;
  private rpcStatusFn: (() => unknown) | undefined;
  /** 1-minute mark candles per market (24 h), see history.ts. */
  readonly history: PriceHistory;
  /** Per market, the quote fetch that was last recorded (one history tick per fresh quote). */
  private recorded = new Map<string, number>();
  /** Volatility overlay: finished minutes' levels per market, and the last assessment per market (reused for a second, so one list request prices each market once). */
  private riskTracker = new RiskTracker(); private riskMemo = new Map<string, { at: number; a: RiskAssessment }>();
  private tokenInfo: TokenInfoService | undefined; private hlBackfill: BackfillOptions | undefined;
  private resolver: ServiceOptions["resolver"]; private onTrade: ServiceOptions["onTrade"];
  private backfilled = new Set<string>(); private backfilling = false;
  constructor(o: ServiceOptions) {
    this.store = o.store; this.cache = o.cache; this.now = o.now ?? Date.now; this.network = o.network; this.log = o.log ?? (() => {}); this.rpcStatusFn = o.rpcStatus; this.tokenInfo = o.tokenInfo; this.hlBackfill = o.hlBackfill; this.resolver = o.resolver; this.onTrade = o.onTrade;
    this.cfg = { ...DEFAULT_CONFIG, ...o.config };
    this.history = new PriceHistory({ store: o.store, now: () => this.now(), flushMs: o.history?.flushMs, maxMarkets: o.history?.maxMarkets, log: this.log });
    try { this.history.load(); } catch (e) { this.log(`[paper] price history not loaded: ${(e as Error).message}`); }
    this.store.tx(() => this.vault()); // seeds the vault on first start
  }
  /** PAPER_CAP_MULT as the engine's bigint multiplier. */
  capMult = (): bigint => BigInt(this.cfg.capMult) * BigInt(this.cfg.capScale ?? 1);
  private sec = () => Math.floor(this.now() / 1000);
  private clock = (slot: bigint): Clock => ({ slot, ts: BigInt(this.sec()) });

  // ---- shared state loaders (call inside a transaction) ----
  private vault(): Vault {
    let v = this.store.getVault();
    if (!v) {
      v = E.newVault();
      const lp = this.store.getLp(TREASURY);
      E.lpDeposit(v, lp, this.cfg.vaultSeedUsdc);
      this.store.putVault(v); this.store.putLp(lp);
      this.addMeta("lp_deposited", this.cfg.vaultSeedUsdc);
      this.store.addEvent(this.sec(), TREASURY, "seed", this.cfg.vaultSeedUsdc, "paper vault seed");
    }
    return v;
  }
  private addMeta(key: string, d: bigint) { this.store.setMeta(key, String(BigInt(this.store.getMeta(key) ?? "0") + d)); }
  /** `refresh_sol_price`: only a newer price replaces the stored one. */
  private applySol(v: Vault, sol: SolUsd | null) { if (sol && (v.solUsdE6 === 0n || sol.ts > v.solUsdTs)) { v.solUsdE6 = sol.e6; v.solUsdTs = sol.ts; } }
  private account(wallet: string): AccountRow {
    let a = this.store.getAccount(wallet);
    if (!a) { a = { wallet, cash: this.cfg.startUsdc, startUsdc: this.cfg.startUsdc, topupsTotal: 0n, lastTopupTs: 0, createdAt: this.sec() }; this.store.putAccount(a); }
    return a;
  }
  /**
   * A market on a real external pool (external.ts): tier 1 like a graduated Ringside coin (`graduateMarket`), banded around the pool's own
   * TWAP. No creator: nothing on chain to send creator fees or forfeits to, so the market has none (`creator` is empty).
   */
  private externalMarket(t: CachedQuote["quote"], slot: bigint): Market {
    const clock = this.clock(slot);
    const px = t.view.twap > 0n ? t.view.twap : t.view.spot;
    const m = E.createMarket({ mint: t.mint, curve: t.curve, creator: "", clock, anchorQ64: px });
    E.graduateMarket(m, px, 1n << 64n, clock); // tier 1, gradPrice = band anchor = px
    if (t.quote === "usd") m.quote = "usd"; // Hyperliquid: the Q64 price is USD per coin, the engine's maths do not care
    if (t.hl) m.tier = E.TIER_MAJORS; // paper-only majors tier: up to 20x (and never above Hyperliquid's own limit), maintenance 2.5%
    if (t.hl?.delisted) m.reduceOnly = true;
    return m;
  }
  /** The band anchor of a new market on a curve: its opening is the cross for a launch with a window. */
  private curveAnchor(t: CachedQuote["quote"], clock: Clock): bigint {
    const crossed = t.opening?.crossed ? t.opening : null;
    return E.marketAnchor(clock, crossed?.openedSlot ?? t.createdSlot, t.curveTwapQ64, crossed ? crossPriceQ64(crossed.batchTokensOut, this.network) : initialPriceQ64(this.network));
  }
  /** A market row for a quoted token, creating it as `create_market` would (and graduating it once its curve migrated). */
  private market(q: CachedQuote, create: boolean): Market | null {
    const t = q.quote;
    let m = this.store.getMarket(t.mint);
    const clock = this.clock(q.slot);
    if (!m) {
      if (!create) return null;
      // The perps program opens no market on a batch that has not crossed, nor until selling opens after it.
      if (t.opening && (!t.opening.crossed || clock.slot < t.opening.openedSlot + SELL_PAUSE_SLOTS)) throw err(409, "opening_window", "There is no market on this token until selling opens, about 2 minutes after its opening batch crosses.");
      if (t.complete && !t.migrated) throw err(409, "curve_complete", "This token's curve sold out and has not migrated yet; there is no market to open.");
      m = t.external || t.hl ? this.externalMarket(t, q.slot) : E.createMarket({ mint: t.mint, curve: t.curve, creator: t.creator, clock, anchorQ64: this.curveAnchor(t, clock) });
    }
    if (m.tier === 0 && t.migrated) E.graduateMarket(m, t.virtualSol, t.virtualTokens, clock);
    if (t.hl?.delisted) m.reduceOnly = true; // Hyperliquid delisted the coin: this market only reduces from now on
    return m;
  }

  // ---- accounts ----
  /** Everything about a wallet's paper account. */
  /**
   * The account's whole worth: cash, plus open positions' equity, plus LP value, plus the collateral that open limit orders have reserved (it left cash when the
   * order was placed but is still the trader's: it comes back on cancel or expiry and becomes the position's collateral on a fill), marked at the cache's prices.
   * Placing or cancelling an order therefore never moves equity, PnL or top-up eligibility. Realised-PnL leaderboards do not use this number.
   */
  private worth(wallet: string, a: AccountRow, vault: Vault) {
    const positions = this.store.positionsOf(wallet).map((r) => this.positionView(r, vault));
    let posEquity = 0n, unrealized = 0n;
    for (const p of positions) { posEquity += p.raw.equity; unrealized += p.raw.unrealized; }
    const lp = this.lpView(wallet, vault);
    const lpValue = lp.raw.value + lp.raw.pendingValue;
    const inOrders = this.store.openOrderCollateral(wallet);
    return { positions, posEquity, unrealized, lp, lpValue, inOrders, equity: a.cash + posEquity + lpValue + inOrders };
  }
  summary(wallet: string) {
    return this.store.tx(() => {
      const a = this.account(wallet);
      const vault = this.vault();
      const { positions, posEquity, unrealized, lp, lpValue, inOrders, equity } = this.worth(wallet, a, vault);
      return {
        paper: true as const, wallet, cash: usd(a.cash), startUsdc: usd(a.startUsdc), topupsTotal: usd(a.topupsTotal),
        positionsEquity: usd(posEquity), unrealizedPnl: usd(unrealized), lpValue: usd(lpValue), openOrdersCash: usd(inOrders), equity: usd(equity),
        pnl: usd(equity - a.startUsdc - a.topupsTotal), topup: this.topupInfo(a, equity),
        positions: positions.map((p) => p.view), lp: lp.view, identity: this.identity(wallet),
      };
    });
  }
  private topupInfo(a: AccountRow, equity: bigint) {
    const next = a.lastTopupTs + this.cfg.topupIntervalSec;
    const remaining = this.cfg.topupMaxTotalUsdc - a.topupsTotal;
    const eligible = equity < this.cfg.topupBelowUsdc && remaining >= this.cfg.topupUsdc && this.sec() >= next;
    return { amount: usd(this.cfg.topupUsdc), eligible, nextAt: a.lastTopupTs ? next : 0, remainingLifetime: usd(remaining > 0n ? remaining : 0n), belowCash: usd(this.cfg.topupBelowUsdc) };
  }
  /**
   * The daily paper top-up. One per `topupIntervalSec`, only while the account's whole worth (cash, positions, LP) is below `topupBelowUsdc`, and at most `topupMaxTotalUsdc` over
   * the wallet's life, so it keeps a busted account playing but cannot be farmed. Leaderboards rank realised PnL on traded capital,
   * which a top-up does not change.
   */
  topup(wallet: string) {
    return this.store.tx(() => {
      const a = this.account(wallet), t = this.sec();
      if (t < a.lastTopupTs + this.cfg.topupIntervalSec) throw err(429, "topup_too_soon", `One top-up per ${Math.round(this.cfg.topupIntervalSec / 3600)} h.`);
      const equity = this.worth(wallet, a, this.vault()).equity;
      if (equity >= this.cfg.topupBelowUsdc) throw err(409, "topup_not_needed", "Top-ups are for accounts worth less than the starting balance.");
      if (a.topupsTotal + this.cfg.topupUsdc > this.cfg.topupMaxTotalUsdc) throw err(409, "topup_limit", "Lifetime top-up limit reached.");
      a.cash += this.cfg.topupUsdc; a.topupsTotal += this.cfg.topupUsdc; a.lastTopupTs = t;
      this.store.putAccount(a);
      this.store.addEvent(t, wallet, "topup", this.cfg.topupUsdc);
      return { paper: true as const, wallet, added: usd(this.cfg.topupUsdc), cash: usd(a.cash), topup: this.topupInfo(a, this.worth(wallet, a, this.vault()).equity) };
    });
  }

  // ---- volatility overlay ----
  /**
   * The risk assessment of a market now (null with PAPER_VOL_RISK=0): the 1-minute closes of its recorded mark (history.ts) up to the current minute, the live
   * spot as the current minute's close, and the pool's age (a Ringside curve's own creation time; an external pool's creation time from GeckoTerminal, if known; none for Hyperliquid).
   * Nothing after "now" is read. See volrisk.ts and docs/vol-risk.md.
   */
  private assess(q: CachedQuote, tier: number): RiskAssessment | null {
    if (!this.cfg.volRisk) return null;
    const mint = q.quote.mint, now = this.now(), memo = this.riskMemo.get(mint);
    if (memo && now - memo.at < 1_000 && now >= memo.at) return memo.a;
    const nowMin = Math.floor(now / MINUTE_MS);
    const cs = this.history.candles(mint, (HISTORY_MIN + 2) * MINUTE_MS, now).map((c) => ({ min: Math.floor(c.t / MINUTE_MS), close: c.c }));
    const closes = gridFromCandles(cs, nowMin, HISTORY_MIN, q.quote.view.spot > 0n ? q.quote.view.spot : undefined);
    const a = this.riskTracker.assess(mint, nowMin, { closes, ageMin: this.poolAgeMin(q, now), tier, lpCap: this.cfg.lpCap });
    this.riskMemo.set(mint, { at: now, a });
    return a;
  }
  private poolAgeMin(q: CachedQuote, now: number): number | null {
    const t = q.quote;
    if (t.hl) return null;
    if (!t.external && t.createdTs > 0n) return Math.max(0, (now / 1000 - Number(t.createdTs)) / 60);
    // An external pool's age is its REAL creation time (GeckoTerminal pool_created_at). Our own first recorded candle is not used: it is when WE
    // started tracking the pool, which made every newly tracked (often long-established) coin look young for a day. Unknown: no age floor.
    const c = t.external?.createdMs;
    return c && c <= now ? (now - c) / 60_000 : null;
  }
  /** The view the engine prices an order from: the cached one plus the overlay's override when the market is at risk level 1 or more. */
  private viewOf(q: CachedQuote, tier: number): PriceView {
    const a = this.assess(q, tier);
    if (!a) return q.quote.view;
    let v: PriceView = a.override ? { ...q.quote.view, risk: a.override } : q.quote.view;
    if (v.risk && !this.cfg.volFunding) v = { ...v, risk: { ...v.risk, fundingMult: 1n, fundingMaxPerHour: undefined } }; // PAPER_VOL_FUNDING=0: the plain skew funding
    return a.lpCap ? { ...v, lpCap: a.lpCap } : v;
  }
  /** Public funding block of a market: the rate now (percent of notional per hour and per day; + = longs pay), who pays, and the volatility multiplier and per-hour cap in force. */
  private fundingView(vault: Vault, mm: Market, view: PriceView, clock: Clock, level: number) {
    const rate = E.fundingRate(mm, vault, view.solReserve, clock.ts, this.capMult(), view.capUsd, view.risk);
    const perHour = Number(rate) / 1e10; // FUNDING_SCALE 1e12 -> percent
    const mult = Number(view.risk?.fundingMult ?? 1n), max = Number(view.risk?.fundingMaxPerHour ?? 5_000_000_000n) / 1e10;
    return { ratePerHourPct: perHour, ratePerDayPct: perHour * 24, payer: rate > 0n ? "longs" as const : rate < 0n ? "shorts" as const : null, mult, maxPerHourPct: max, level };
  }
  /** Public `risk` block of a market: level, label, plain-words reasons and the limits it implies. */
  private riskView(q: CachedQuote, tier: number) {
    const a = this.assess(q, tier), o = a?.override;
    return { level: a?.level ?? 0, label: a?.label ?? "Normal", reasons: a?.reasons ?? [], enabled: this.cfg.volRisk, maxLeverage: a?.maxLeverage ?? null, feeSurchargeBps: a?.feeSurchargeBps ?? 0, capBps: a?.capBps ?? 10_000,
      maintenanceFloorBps: o ? Number(o.maintenanceFloorBps) : null, holdLeftMin: a?.holdLeftMin ?? 0 };
  }

  // ---- markets ----
  /** The market a read-only view prices from: the stored one, or a fresh one shaped like what the first trade would create. */
  private priceMarket(q: CachedQuote, m: Market | null): Market {
    const t = q.quote, clock = this.clock(q.slot);
    const tier = m?.tier ?? (t.hl ? E.TIER_MAJORS : t.migrated || t.external ? 1 : 0);
    const mm = m ?? (t.external || t.hl ? this.externalMarket(t, q.slot) : E.createMarket({ mint: t.mint, curve: t.curve, creator: t.creator, clock, anchorQ64: this.curveAnchor(t, clock) }));
    mm.tier = tier;
    if (t.hl?.delisted) mm.reduceOnly = true;
    if (!m && t.migrated) { mm.gradPriceQ64 = (t.virtualSol << 64n) / (t.virtualTokens || 1n); mm.bandAnchorQ64 = mm.gradPriceQ64; }
    return mm;
  }
  /** The mint whose GeckoTerminal data a market shows: itself for a Solana token, the Solana-native coin's mint for a Hyperliquid one (SOL, JUP, ...), else none. */
  private infoMint(t: CachedQuote["quote"]): string | null { return t.hl ? HL_SOLANA_MINTS[t.hl.name] ?? null : t.mint; }
  /** Display data (all public, none of it prices anything): name, logo, market cap, 24 h volume, liquidity. */
  private display(t: CachedQuote["quote"], vault: Vault) {
    const im = this.infoMint(t), e = im ? this.tokenInfo?.peek(im) : null, info = e?.info ?? null, mk = e?.market ?? null;
    const cap = mk?.marketCapUsd ?? mk?.fdvUsd ?? null;
    const liq = !t.hl && t.view.solReserve > 0n && vault.solUsdE6 > 0n ? Number(t.view.solReserve) * Number(vault.solUsdE6) / 1e15 : null;
    return {
      name: t.hl ? hlDisplayName(t.hl.name) : t.name || info?.name || t.symbol, imageUrl: info?.imageUrl ?? null,
      marketCapUsd: t.hl ? null : cap, marketCapKind: t.hl || cap === null ? null : mk?.marketCapUsd != null ? "mcap" as const : "fdv" as const,
      volume24hUsd: t.hl ? t.hl.dayNtlVlm : mk?.volume24hUsd ?? null, liquidityUsd: liq,
    };
  }
  /** Queues the display data of these markets for the rate-limited fetcher (never waits for it). */
  private touchInfo(ts: CachedQuote["quote"][], urgent = false) {
    if (this.tokenInfo) this.tokenInfo.touch(ts.map((t) => this.infoMint(t)).filter((m): m is string => !!m), urgent);
  }
  /** 1 h and 24 h change of the mark as fraction strings (null: not enough history yet). A Hyperliquid market's 24 h change is its mark against HL's own prevDayPx. */
  private changes(t: CachedQuote["quote"], mark: bigint): { change1h: string | null; change24h: string | null } {
    const now = this.now();
    const prev = t.hl?.prevDayPxQ64;
    return {
      change1h: this.history.change(t.mint, 60 * MINUTE_MS, mark, now),
      change24h: prev && prev > 0n ? fraction(mark, prev) : this.history.change(t.mint, DAY_MS, mark, now),
    };
  }
  /** Read-only market view for one quoted token. */
  private marketView(q: CachedQuote, vault: Vault, m: Market | null, wallet?: string) {
    const t = q.quote, clock = this.clock(q.slot);
    const dec = t.external?.decimals ?? 6, quote = quoteOf(t, m);
    const mm = this.priceMarket(q, m), tier = mm.tier;
    const view = this.viewOf(q, tier);
    const qt = E.quote(vault, mm, view, clock, this.capMult());
    const age = this.now() - q.fetchedMs;
    const stale = age > this.cache.maxStaleMs;
    const solFresh = vault.solUsdE6 > 0n && BigInt(this.sec()) - vault.solUsdTs <= 120n;
    const reasons: string[] = [];
    if (stale) reasons.push("prices_stale");
    if (!solFresh && !t.hl) reasons.push("sol_price_stale"); // a Hyperliquid market needs no SOL price: its cap and prices are USD
    if (t.complete && !t.migrated) reasons.push("curve_complete");
    if (qt.warming) reasons.push("warming_up");
    if (qt.clamped) reasons.push("mark_clamped");
    if (qt.reduceOnly) reasons.push("reduce_only");
    if (vault.paused) reasons.push("paused");
    return {
      paper: true as const, mint: t.mint, ...this.display(t, vault), symbol: t.symbol, tier, creator: t.creator, curveComplete: t.complete, graduated: t.migrated,
      markQ64: q64str(qt.mark), spotQ64: q64str(qt.spot), twapQ64: q64str(t.view.twap), ...pf("price", qt.mark, quote, dec), ...pf("spot", qt.spot, quote, dec), quote,
      fillQ64: { openLong: q64str(qt.fill.openLong), openShort: q64str(qt.fill.openShort), closeLong: q64str(qt.fill.closeLong), closeShort: q64str(qt.fill.closeShort) },
      risk: this.riskView(q, tier),
      funding: this.fundingView(vault, mm, view, clock, this.assess(q, tier)?.level ?? 0),
      lpCap: { capBps: view.lpCap ? Number(view.lpCap.capBps) : null, side: mm.lpCapSide === undefined ? null : mm.lpCapSide === 0 ? "long" as const : "short" as const },
      limits: { maxLeverage: Number(E.effectiveMaxLeverage(tier, view)), maintenanceBps: Number(E.tierParams(tier).maintenanceBps), feeBps: Number(E.tierParams(tier).feeBps),
        feeSurchargeBps: Number(view.risk?.feeSurchargeBps ?? 0n), maintenanceFloorBps: Number(view.risk?.maintenanceFloorBps ?? E.tierParams(tier).maintenanceBps),
        oiCap: qt.cap === null ? null : usd(qt.cap), sideCap: qt.sideCap === null ? null : usd(qt.sideCap), accountCap: qt.accountCap === null ? null : usd(qt.accountCap), skewCap: qt.skewCap === null ? null : usd(qt.skewCap) },
      oi: { long: usd(mm.oiLong), short: usd(mm.oiShort) }, fundingIndex: mm.fundingIndex.toString(),
      creatorFeesAccrued: usd(mm.creatorFees + mm.creatorFeesLocked), creatorFeesToLp: noCreator(t),
      budget: usd(qt.budget), budgetUsedBps: qt.budgetUsedBps, reduceOnly: qt.reduceOnly, adlMode: qt.adlMode,
      tradable: reasons.filter((r) => r !== "reduce_only" && r !== "curve_complete").length === 0 && !qt.reduceOnly && !(t.complete && !t.migrated),
      capMult: this.cfg.capMult, capScale: this.cfg.capScale ?? 1,
      ...(t.external ? { external: true as const, venue: t.external.venue, pool: t.external.pool, decimals: t.external.decimals, ...(t.external.warmEtaSec !== undefined ? { warmEtaSec: t.external.warmEtaSec } : {}), ...(t.external.onDemand ? { onDemand: true as const } : {}) } : {}),
      ...(t.hl ? { hyperliquid: true as const, hl: { name: t.hl.name, maxLeverage: t.hl.maxLeverage, delisted: t.hl.delisted, openInterestUsd: usd(t.hl.oiUsd), dayNtlVlm: t.hl.dayNtlVlm } } : {}),
      ...(wallet ? { room: this.roomView(wallet, t, vault, mm, clock, view) } : {}),
      ...this.changes(t, qt.mark),
      reasons, quoteAgeMs: age, slot: q.slot.toString(), solUsd: vault.solUsdE6 > 0n ? usd(vault.solUsdE6) : null,
    };
  }
  /** The listed markets, most liquid first (`q` matches mint, symbol or name). */
  private listed(q?: string): CachedQuote[] {
    const needle = (q ?? "").toLowerCase();
    let list = this.cache.list().filter((c) => c.fetchedMs > -Infinity && !(c.quote.external && this.cache.ageMs(c) > LIST_STALE_MS)); // a pool not read for 10 minutes is not a market
    if (needle) list = list.filter((c) => c.quote.symbol.toLowerCase().includes(needle) || c.quote.name.toLowerCase().includes(needle) || c.quote.mint === q || (!!c.quote.hl && (needle === "hyperliquid" || needle === "hl")));
    list.sort((a, b) => (a.quote.view.solReserve === b.quote.view.solReserve ? (a.quote.mint < b.quote.mint ? -1 : 1) : a.quote.view.solReserve > b.quote.view.solReserve ? -1 : 1));
    return list;
  }
  markets(opts: { q?: string; limit?: number; offset?: number } = {}) {
    const vault = this.store.tx(() => this.vault());
    const list = this.listed(opts.q), total = list.length;
    const page = list.slice(opts.offset ?? 0, (opts.offset ?? 0) + (opts.limit ?? 100));
    this.touchInfo(page.map((c) => c.quote));
    return { paper: true as const, total, markets: page.map((c) => this.marketView(c, vault, this.store.getMarket(c.quote.mint))) };
  }
  /** Fields of a market view that are not for anonymous callers: engine internals and per-user data (`room` is only ever added for a signed-in wallet). */
  private static PRIVATE_FIELDS = ["room", "creator", "pool", "slot", "solUsd", "budget", "budgetUsedBps", "fundingIndex", "creatorFeesAccrued", "creatorFeesToLp", "capMult", "capScale"] as const;
  static publicView<T extends Record<string, unknown>>(v: T): Omit<T, (typeof PaperService.PRIVATE_FIELDS)[number]> {
    const o: Record<string, unknown> = { ...v };
    for (const k of PaperService.PRIVATE_FIELDS) delete o[k];
    return o as never;
  }
  /** Every listed market (up to PUBLIC_MARKETS), most liquid first, as public rows: one build serves any number of anonymous list requests (routes.ts caches it for a few seconds). */
  publicSnapshot(): { total: number; rows: ReturnType<typeof PaperService.publicView>[] } {
    const vault = this.store.tx(() => this.vault());
    const list = this.listed();
    this.touchInfo(list.slice(0, PUBLIC_MARKETS).map((c) => c.quote));
    return { total: list.length, rows: list.slice(0, PUBLIC_MARKETS).map((c) => PaperService.publicView(this.marketView(c, vault, this.store.getMarket(c.quote.mint)))) };
  }
  /** Is this a listed market with a price read? (Anonymous detail never makes the cache read an unknown address.) */
  hasMarket(mint: string): boolean { const c = this.cache.get(mint); return (!!c && c.fetchedMs > -Infinity) || this.store.getDelisted(mint) !== null; }
  /** What `wallet` can still open on each side here (engine `openRoom`), sizes as USDC strings. */
  private roomView(wallet: string, t: CachedQuote["quote"], vault: Vault, mm: Market, clock: Clock, view: PriceView) {
    const one = (side: Side) => {
      const row = this.store.getPosition(wallet, t.mint, side);
      const r = E.openRoom(vault, mm, view, clock, side, row?.pos.sizeUsd ?? 0n, { curveComplete: t.complete && !t.migrated, capMult: this.capMult() });
      return { maxSizeUsd: usd(r.maxSizeUsd), limit: r.limit };
    };
    return { long: one(0), short: one(1) };
  }
  /** One market with its 1-minute candles of the last `range` (1h default, or 24h): `candles: [[tMs, open, high, low, close], ...]`, prices Q64 strings in the market's own unit. */
  async marketDetail(mint: string, wallet?: string, range: HistoryRange = "1h") {
    const q = await this.cache.fresh(mint) ?? this.cache.get(mint);
    if (!q || q.fetchedMs === -Infinity) { const d = this.store.getDelisted(mint); throw d ? err(410, "market_delisted", delistMessage(d)) : err(404, "unknown_market", "Unknown token."); }
    const view = this.store.tx(() => { const vault = this.vault(); this.applySol(vault, null); return this.marketView(q, vault, this.store.getMarket(mint), wallet); });
    if (q.quote.hl?.prevDayPxQ64) this.history.setBase(mint, q.quote.hl.prevDayPxQ64);
    this.touchInfo([q.quote], true);
    const inf = this.tokenInfo?.peek(this.infoMint(q.quote) ?? "")?.info ?? null;
    const cs: Candle[] = this.history.candles(mint, HISTORY_RANGES[range], this.now());
    // solUsdPx: SOL/USD for the chart, which shows a Solana market's price in USD (null when there is no SOL price yet; public, unlike the engine's `solUsd` string)
    const solUsdPx = Number(view.solUsd) > 0 ? Number(view.solUsd) : null;
    return { ...view, solUsdPx, info: { description: inf?.description ?? "", websites: inf?.websites ?? [], twitter: inf?.twitter ?? null, telegram: inf?.telegram ?? null, discord: inf?.discord ?? null },
      range, candleMinutes: HISTORY_RANGES[range] > DAY_MS ? 15 : 1, candles: cs.map((c) => [c.t, q64str(c.o), q64str(c.h), q64str(c.l), q64str(c.c)] as [number, string, string, string, string]) };
  }
  /** Records each market's mark once per fresh quote (called by the crank) and flushes changed candles to SQLite when due. Never throws. */
  private recordHistory() {
    try {
      const now = this.now(), vault = this.store.tx(() => this.vault());
      for (const c of this.cache.list()) {
        const mint = c.quote.mint;
        if (c.fetchedMs === -Infinity || now - c.fetchedMs > this.cache.maxStaleMs || this.recorded.get(mint) === c.fetchedMs) continue;
        try {
          const mark = E.quote(vault, this.priceMarket(c, this.store.getMarket(mint)), c.quote.view, this.clock(c.slot), this.capMult()).mark;
          this.history.record(mint, mark, Math.min(c.fetchedMs, now));
          this.recorded.set(mint, c.fetchedMs);
          if (c.quote.hl?.prevDayPxQ64) this.history.setBase(mint, c.quote.hl.prevDayPxQ64);
        } catch { /* one market that cannot be priced is skipped */ }
      }
      this.history.flush(now);
      this.startBackfill();
    } catch (e) { this.log(`[paper] price history: ${(e as Error).message}`); }
  }
  /** Backfills every Hyperliquid market not yet done this run, in the background, one request at a time (hlbackfill.ts). */
  private startBackfill() {
    const o = this.hlBackfill;
    if (!o || this.backfilling) return;
    const mints = this.cache.list().filter((c) => c.quote.hl && !this.backfilled.has(c.quote.mint)).map((c) => c.quote.mint);
    if (!mints.length) return;
    for (const m of mints) this.backfilled.add(m);
    this.backfilling = true;
    backfillHl(this.history, mints, { ...o, nowMs: o.nowMs ?? (() => this.now()), log: o.log ?? this.log }).catch(() => 0).finally(() => { this.backfilling = false; });
  }
  /** Resolves when a running backfill is done (tests). */
  async backfillIdle(): Promise<void> { while (this.backfilling) await new Promise((r) => setTimeout(r, 5)); }
  /** Writes every candle that is not stored yet (the crank does it every minute; call it when stopping). */
  flushHistory() { try { this.history.flush(this.now(), true); } catch (e) { this.log(`[paper] price history flush: ${(e as Error).message}`); } }

  // ---- positions ----
  private positionView(r: PositionRow, vault: Vault) {
    const p = r.pos;
    const c = this.cache.get(p.mint);
    const m = this.store.getMarket(p.mint);
    let mark = p.entryPriceQ64, stale = true, liqPx: bigint | null = null, tier = 0;
    const ext = c?.quote.external, dec = ext?.decimals ?? 6, hl = c?.quote.hl, quote = quoteOf(c?.quote, m);
    let funding = 0n;
    if (m) {
      tier = m.tier; funding = E.fundingOwed(p, m.fundingIndex);
      if (c && c.fetchedMs > -Infinity) { mark = E.quote(vault, m, c.quote.view, this.clock(c.slot)).mark; stale = this.now() - c.fetchedMs > this.cache.maxStaleMs; }
      liqPx = E.liquidationPriceQ64(p, m);
    }
    const unrealized = E.pnl(p, mark);
    const equity = p.collateral + unrealized - funding;
    const trg = this.store.getTriggers(p.owner, p.mint, p.side);
    return {
      raw: { equity: equity > 0n ? equity : 0n, unrealized: unrealized - funding },
      view: {
        paper: true as const, mint: p.mint, symbol: c?.quote.symbol ?? "", side: p.side === 0 ? "long" : "short", tier,
        sizeUsd: usd(p.sizeUsd), collateral: usd(p.collateral), leverage: p.collateral > 0n ? Number((p.sizeUsd * 100n) / p.collateral) / 100 : 0,
        entryQ64: q64str(p.entryPriceQ64), markQ64: q64str(mark), ...pf("entry", p.entryPriceQ64, quote, dec), ...pf("mark", mark, quote, dec), quote, markStale: stale,
        unrealizedPnl: usd(unrealized), fundingOwed: usd(funding), equity: usd(equity), liquidationQ64: liqPx === null ? null : q64str(liqPx), ...pf("liquidation", liqPx, quote, dec),
        basis: usd(r.basis), openedSlot: p.openedSlot.toString(),
        stopLossQ64: trg?.stopLossQ64 == null ? null : q64str(trg.stopLossQ64), takeProfitQ64: trg?.takeProfitQ64 == null ? null : q64str(trg.takeProfitQ64),
        ...pf("stopLoss", trg?.stopLossQ64 ?? null, quote, dec), ...pf("takeProfit", trg?.takeProfitQ64 ?? null, quote, dec),
        triggerRefusal: trg?.lastRefusal ? { reason: trg.lastRefusal, ts: trg.lastRefusalTs } : null,
        ...(ext ? { external: true as const, venue: ext.venue, decimals: ext.decimals } : {}),
        ...(hl ? { hyperliquid: true as const } : {}),
      },
    };
  }

  // ---- orders ----
  /**
   * One paper order, filled at once at the engine's price. Refused (HTTP 4xx) with the program's reason when a rule fails; a price outside the
   * acceptable bound is a normal outcome: `status: "rejected"` and nothing is taken, like execute_order's refund.
   */
  async order(wallet: string, req: OrderRequest) {
    // A delisted market takes no orders (it has no price), whatever the request: say why instead of "unknown market" or "prices are stale".
    if (!this.cache.get(req.mint)) {
      const d = this.store.getDelisted(req.mint);
      if (d) throw err(409, "market_delisted", delistMessage(d));
    }
    if (this.cache.pendingDelists().some((d) => d.mint === req.mint)) throw err(409, "market_delisted", "This market is being delisted (its pool drained or stopped working); no new orders are accepted.");
    const q = await this.cache.fresh(req.mint);
    if (!q || q.fetchedMs === -Infinity) {
      throw this.cache.get(req.mint) ? err(503, "prices_stale", "Prices are not fresh enough to trade; try again shortly.") : err(404, "unknown_market", "Unknown token.");
    }
    const sol = await this.cache.solUsd();
    let r;
    try { r = this.store.tx(() => (req.type === "limit" ? this.limitTx(wallet, req, q, sol) : this.orderTx(wallet, req, q, sol))); } catch (e) { throw httpError(e); }
    try { this.onTrade?.(req.mint); } catch { /* bookkeeping only */ }
    return r;
  }
  /**
   * "Search any coin" (resolve.ts). A market that is already listed answers at once (no lookup, no RPC); otherwise the resolver finds, verifies and (for a
   * wallet) adds an on-demand external market, and its first quote is read now so the market can be opened straight away.
   */
  async resolveMarket(mint: unknown, who: { wallet: string } | { ip: string }): Promise<ResolveResult> {
    if (!this.resolver) throw err(404, "not_available", "Adding coins is not available on this server.");
    const c = typeof mint === "string" ? this.cache.get(mint) : undefined;
    if (c && c.fetchedMs > -Infinity && !c.quote.hl) {
      const e = c.quote.external, warming = c.quote.view.warming;
      return { paper: true, mint: c.quote.mint, market: c.quote.mint, state: warming ? "warming" : "ready", etaSec: warming ? e?.warmEtaSec ?? 0 : 0, symbol: c.quote.symbol, venue: e?.venue ?? "ringside", venueLabel: e ? VENUE_LABEL[e.venue] : "Ringside", pool: e?.pool ?? c.quote.curve, solLiquidity: "", decimals: e?.decimals ?? 6, added: false };
    }
    const r = await this.resolver.resolve(mint, who);
    if ("wallet" in who && r.state !== "preview") { try { await this.cache.prime(r.market); } catch (e) { this.log(`[paper] resolve: first read of ${r.market.slice(0, 8)}… failed: ${(e as Error).message}`); } }
    return r;
  }
  private acceptable(req: OrderRequest, opening: boolean, side: Side): bigint {
    if (req.acceptablePriceQ64 !== undefined) { if (req.acceptablePriceQ64 <= 0n) throw err(400, "acceptable_price_required", "acceptablePriceQ64 must be positive."); return req.acceptablePriceQ64; }
    if (req.referencePriceQ64 === undefined) throw err(400, "acceptable_price_required", "Every order needs acceptablePriceQ64, or referencePriceQ64 with slippageBps.");
    const bps = req.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    if (!Number.isInteger(bps) || bps < 0 || bps > MAX_SLIPPAGE_BPS) throw err(400, "invalid_slippage", `slippageBps must be an integer from 0 to ${MAX_SLIPPAGE_BPS}.`);
    if (req.referencePriceQ64 <= 0n) throw err(400, "acceptable_price_required", "referencePriceQ64 must be positive.");
    return E.acceptableFrom(side, opening, req.referencePriceQ64, bps);
  }
  private orderTx(wallet: string, req: OrderRequest, q: CachedQuote, sol: SolUsd | null) {
    const vault = this.vault();
    this.applySol(vault, sol);
    const closing = req.action === "close" || req.action === "reduce";
    if (closing && (req.stopLossQ64 != null || req.takeProfitQ64 != null)) throw err(400, "invalid_trigger", "Stop-loss and take-profit are set with an open or increase order, or later with PATCH /paper/positions/:mint/:side.");
    const market = this.market(q, !closing);
    if (!market) throw err(404, "no_position", "No open position in this market.");
    return this.execOrder(vault, market, q, wallet, req, {});
  }
  /**
   * The fill itself, shared by market orders, stop-loss / take-profit closes and limit-order fills (`o.trigger` says which, for the trade log).
   * Every throw happens before the first store write (the engine call is atomic), so the crank can catch a refusal and carry on in the same transaction.
   * `o.prepaid`: the collateral was already taken from cash when the limit order was placed. `o.softTriggers`: a stop-loss / take-profit that is no longer valid
   * is skipped (reported in `triggerNote`) instead of refusing the fill. `o.acc` replaces the acceptable price derived from the request.
   */
  private execOrder(vault: Vault, market: Market, q: CachedQuote, wallet: string, req: OrderRequest, o: { trigger?: TradeTrigger; prepaid?: boolean; softTriggers?: boolean; acc?: bigint }) {
    const closing = req.action === "close" || req.action === "reduce";
    const t = q.quote, clock = this.clock(q.slot);
    const acct = this.account(wallet);
    const row = this.store.getPosition(wallet, req.mint, req.side);
    const pos: Position = row?.pos ?? E.emptyPosition(wallet, req.mint, req.side);
    const view = this.viewOf(q, market.tier);
    const ctx = { vault, market, pos, view, clock, curveComplete: t.complete && !t.migrated, capMult: this.capMult(), creatorFeesToLp: noCreator(t) };
    let basis = row?.basis ?? 0n;
    const entryBefore = pos.entryPriceQ64; // the engine resets / averages the position in place
    const acc = o.acc ?? this.acceptable(req, !closing, req.side);
    let res: E.FillResult;
    let collateralIn = 0n;
    let sl: bigint | null = null, tp: bigint | null = null;
    const notes: string[] = [];
    if (!closing) {
      const collateral = req.collateral ?? 0n, size = req.sizeUsd ?? 0n;
      if (size < this.cfg.minSizeUsdc) throw err(400, "size_too_small", `Minimum size is ${usd(this.cfg.minSizeUsdc)} USDC.`);
      if (collateral <= 0n) throw err(400, "invalid_amount", "collateral must be greater than zero.");
      if (!o.prepaid && collateral > acct.cash) throw err(409, "insufficient_cash", "Not enough paper USDC.");
      if (!row && this.store.positionCount(wallet) >= this.cfg.maxPositions) throw err(409, "too_many_positions", `At most ${this.cfg.maxPositions} open positions.`);
      collateralIn = collateral;
      if (req.stopLossQ64 != null || req.takeProfitQ64 != null) {
        const mark0 = E.quote(vault, market, view, clock, this.capMult()).mark;
        const check = (kind: TriggerKind, v: bigint | null | undefined): bigint | null => {
          if (v === null || v === undefined) return null;
          const why = triggerProblem(req.side, kind, v, [mark0]);
          if (why === null) return v;
          if (!o.softTriggers) throw err(400, "invalid_trigger", `${kind === "sl" ? "stopLossQ64" : "takeProfitQ64"} ${why}.`);
          notes.push(`${kind === "sl" ? "stop-loss" : "take-profit"} not set: the mark is already beyond it`);
          return null;
        };
        sl = check("sl", req.stopLossQ64); tp = check("tp", req.takeProfitQ64);
      }
      try { res = E.increasePosition(ctx, { side: req.side, collateral, sizeUsd: size, acceptablePriceQ64: acc }); } catch (e) {
        // say why when the overlay is what tightened the limit
        if (e instanceof EngineError && view.risk && (e.code === "Leverage" || e.code === "OiCap" || e.code === "AccountCap" || e.code === "SkewCap")) {
          throw new EngineError(e.code, `Refused: ${e.code}. Volatility limits are active on this market (risk level ${view.risk.level}: max ${view.risk.maxLeverage}x, caps at ${Number(view.risk.capBps) / 100}% of normal, open fee +${Number(view.risk.feeSurchargeBps) / 100}%).`);
        }
        throw e;
      }
    } else {
      if (!row) throw err(404, "no_position", "No open position in this market.");
      res = req.action === "close" ? E.closePosition(ctx, { acceptablePriceQ64: acc }) : E.reducePosition(ctx, { sizeUsd: req.sizeUsd ?? 0n, acceptablePriceQ64: acc });
    }
    const t0 = this.sec();
    this.store.putVault(vault);
    this.store.putMarket(market, t0);
    if (res.status === "rejected") {
      return { paper: true as const, status: "rejected" as const, reason: res.reason === "price" ? "price_out_of_bounds" : "market_warming_up", markQ64: q64str(res.mark), fillQ64: q64str(res.px), acceptablePriceQ64: q64str(acc) };
    }
    let pnl = 0n, basisReleased = 0n;
    if (!closing) { if (!o.prepaid) acct.cash -= collateralIn; basis += collateralIn; }
    else {
      const full = pos.sizeUsd === 0n;
      basisReleased = full ? basis : (basis * res.sizeUsd) / (res.sizeUsd + pos.sizeUsd);
      basis -= basisReleased;
      acct.cash += res.payout;
      pnl = res.payout - basisReleased;
    }
    this.store.putAccount(acct);
    this.store.putPosition(pos, basis);
    if (!closing && (sl !== null || tp !== null)) {
      const cur = this.store.getTriggers(wallet, req.mint, req.side);
      this.store.putTriggers(wallet, req.mint, req.side, sl ?? cur?.stopLossQ64 ?? null, tp ?? cur?.takeProfitQ64 ?? null);
    }
    const tradeId = this.store.addTrade({ ts: t0, wallet, mint: req.mint, kind: res.kind as TradeKind, side: req.side, sizeUsd: res.sizeUsd, collateral: closing ? res.collateralReleased : collateralIn, px: res.px, mark: res.mark, fee: res.fee, payout: res.payout, pnl, basis: basisReleased, trigger: o.trigger ?? null, entryPx: closing ? entryBefore : pos.entryPriceQ64 });
    return {
      paper: true as const, status: "filled" as const, tradeId, kind: res.kind, fillQ64: q64str(res.px), markQ64: q64str(res.mark), ...pf("fill", res.px, quoteOf(q.quote, market), q.quote.external?.decimals), quote: quoteOf(q.quote, market),
      sizeUsd: usd(res.sizeUsd), fee: usd(res.fee), payout: usd(res.payout), realizedPnl: usd(pnl), cash: usd(acct.cash), trigger: o.trigger ?? null,
      ...(notes.length ? { triggerNote: notes.join("; ") } : {}),
      position: pos.sizeUsd > 0n ? this.positionView({ pos, basis }, vault).view : null,
    };
  }

  // ---- limit orders ----
  private orderView(o: LimitOrderRow) {
    const c = this.cache.get(o.mint), dec = c?.quote.external?.decimals ?? 6, quote = quoteOf(c?.quote, this.store.getMarket(o.mint));
    return {
      paper: true as const, id: o.id, type: "limit" as const, mint: o.mint, symbol: c?.quote.symbol ?? "", side: o.side === 0 ? "long" : "short", status: o.status,
      collateral: usd(o.collateral), sizeUsd: usd(o.sizeUsd), limitQ64: q64str(o.limitQ64), ...pf("limit", o.limitQ64, quote, dec), quote,
      stopLossQ64: o.stopLossQ64 === null ? null : q64str(o.stopLossQ64), takeProfitQ64: o.takeProfitQ64 === null ? null : q64str(o.takeProfitQ64),
      createdTs: o.createdTs, expiresTs: o.expiresTs, reason: o.reason, reasonTs: o.reasonTs, tradeId: o.tradeId,
      ...(c?.quote.external ? { external: true as const, decimals: dec } : {}),
      ...(c?.quote.hl ? { hyperliquid: true as const } : {}),
    };
  }
  /** Places a resting limit order: opens or increases `side` when the mark crosses the limit (a long at or below it, a short at or above it). The collateral leaves cash now and returns on cancel or expiry. */
  private limitTx(wallet: string, req: OrderRequest, q: CachedQuote, sol: SolUsd | null) {
    this.expireDue();
    if (req.action !== "open" && req.action !== "increase") throw err(400, "invalid_action", "A limit order opens or increases a position; use a market order to reduce or close.");
    const limit = req.limitPriceQ64;
    if (limit === undefined || limit <= 0n) throw err(400, "invalid_price", "A limit order needs limitPriceQ64.");
    const collateral = req.collateral ?? 0n, size = req.sizeUsd ?? 0n;
    if (size < this.cfg.minSizeUsdc) throw err(400, "size_too_small", `Minimum size is ${usd(this.cfg.minSizeUsdc)} USDC.`);
    if (collateral <= 0n) throw err(400, "invalid_amount", "collateral must be greater than zero.");
    const life = req.expiresInSec ?? this.cfg.orderExpirySec;
    if (!Number.isInteger(life) || life < 60 || life > 30 * 86_400) throw err(400, "invalid_expiry", "expiresInSec must be an integer from 60 to 2592000.");
    const vault = this.vault();
    this.applySol(vault, sol);
    const market = this.market(q, true);
    if (!market) throw err(404, "unknown_market", "Unknown token.");
    const t = q.quote, clock = this.clock(q.slot), acct = this.account(wallet);
    if (this.store.openOrderCount(wallet) >= this.cfg.maxOpenOrders) throw err(409, "too_many_orders", `At most ${this.cfg.maxOpenOrders} open limit orders.`);
    if (collateral > acct.cash) throw err(409, "insufficient_cash", "Not enough paper USDC.");
    const row = this.store.getPosition(wallet, req.mint, req.side);
    if (!row && this.store.positionCount(wallet) >= this.cfg.maxPositions) throw err(409, "too_many_positions", `At most ${this.cfg.maxPositions} open positions.`);
    // Leverage as the engine will check it at the fill (fee comes out of the collateral).
    const view = this.viewOf(q, market.tier), fee = E.mulBps(size, E.openFeeBps(market.tier, view)), maxLev = E.effectiveMaxLeverage(market.tier, view);
    if (((row?.pos.collateral ?? 0n) + collateral - fee) * maxLev < (row?.pos.sizeUsd ?? 0n) + size) throw err(409, "leverage", `Above the ${maxLev}x leverage limit for this market.`);
    const mark = E.quote(vault, market, view, clock, this.capMult()).mark;
    const sl = req.stopLossQ64 ?? null, tpx = req.takeProfitQ64 ?? null;
    for (const [kind, v] of [["sl", sl], ["tp", tpx]] as const) {
      if (v === null) continue;
      const why = triggerProblem(req.side, kind, v, [mark, limit]);
      if (why !== null) throw err(400, "invalid_trigger", `${kind === "sl" ? "stopLossQ64" : "takeProfitQ64"} ${why}.`);
    }
    const now = this.sec();
    acct.cash -= collateral;
    this.store.putAccount(acct);
    const id = this.store.addOrder({ wallet, mint: req.mint, side: req.side, collateral, sizeUsd: size, limitQ64: limit, stopLossQ64: sl, takeProfitQ64: tpx, createdTs: now, expiresTs: now + life });
    this.store.addEvent(now, wallet, "limit_placed", collateral, `order #${id}`);
    return { paper: true as const, status: "placed" as const, order: this.orderView(this.store.getOrder(id)!), cash: usd(acct.cash), markQ64: q64str(mark) };
  }
  /** The caller's limit orders, newest first (open ones, or the last 50 of every status with `all`). */
  orders(wallet: string, all = false) {
    return this.store.tx(() => {
      this.expireDue();
      return { paper: true as const, max: this.cfg.maxOpenOrders, expirySec: this.cfg.orderExpirySec, orders: this.store.ordersOf(wallet, all).map((o) => this.orderView(o)) };
    });
  }
  cancelOrder(wallet: string, id: number) {
    return this.store.tx(() => {
      const o = this.store.getOrder(id);
      if (!o || o.wallet !== wallet) throw err(404, "unknown_order", "Unknown order.");
      if (o.status !== "open") throw err(409, "order_not_open", `This order is already ${o.status}.`);
      const acct = this.account(wallet), now = this.sec();
      acct.cash += o.collateral;
      this.store.putAccount(acct);
      this.store.closeOrder(id, "cancelled", now, null);
      this.store.addEvent(now, wallet, "limit_cancelled", o.collateral, `order #${id}`);
      return { paper: true as const, status: "cancelled" as const, order: this.orderView(this.store.getOrder(id)!), cash: usd(acct.cash) };
    });
  }
  /** Expires every open limit order past its time and returns its collateral. Safe to call any time (inside a transaction). */
  private expireDue(): number {
    const now = this.sec();
    let n = 0;
    for (const o of this.store.dueOrders(now)) {
      const acct = this.account(o.wallet);
      acct.cash += o.collateral;
      this.store.putAccount(acct);
      this.store.closeOrder(o.id, "expired", now, "expired");
      this.store.addEvent(now, o.wallet, "limit_expired", o.collateral, `order #${o.id}`);
      n++;
    }
    return n;
  }

  // ---- stop-loss / take-profit ----
  /** Sets or clears a position's stop-loss and take-profit (`undefined` leaves one alone, `null` clears it). A level is checked against the current mark for the position's side. */
  async setTriggers(wallet: string, mint: string, side: Side, patch: { stopLossQ64?: bigint | null; takeProfitQ64?: bigint | null }) {
    const q = await this.cache.fresh(mint);
    if (!q || q.fetchedMs === -Infinity) throw this.cache.get(mint) ? err(503, "prices_stale", "Prices are not fresh enough to check the level; try again shortly.") : err(404, "unknown_market", "Unknown token.");
    const sol = await this.cache.solUsd();
    return this.store.tx(() => {
      const row = this.store.getPosition(wallet, mint, side);
      const market = this.store.getMarket(mint);
      if (!row || !market) throw err(404, "no_position", "No open position in this market.");
      const vault = this.vault();
      this.applySol(vault, sol);
      const mark = E.quote(vault, market, q.quote.view, this.clock(q.slot), this.capMult()).mark;
      const cur = this.store.getTriggers(wallet, mint, side);
      const next = (kind: TriggerKind, v: bigint | null | undefined, old: bigint | null): bigint | null => {
        if (v === undefined) return old;
        if (v === null) return null;
        const why = triggerProblem(side, kind, v, [mark]);
        if (why !== null) throw err(400, "invalid_trigger", `${kind === "sl" ? "stopLossQ64" : "takeProfitQ64"} ${why}.`);
        return v;
      };
      const sl = next("sl", patch.stopLossQ64, cur?.stopLossQ64 ?? null), tp = next("tp", patch.takeProfitQ64, cur?.takeProfitQ64 ?? null);
      this.store.putTriggers(wallet, mint, side, sl, tp);
      return { paper: true as const, position: this.positionView(row, vault).view };
    });
  }

  trades(wallet: string, limit: number, before: number | null) {
    const r = this.store.trades(wallet, limit, before);
    return { paper: true as const, trades: r.items.map((t) => this.tradeView(t)), next: r.next };
  }
  private tradeView(t: TradeRow) {
    const c = this.cache.get(t.mint);
    const dl = t.kind === "void" ? this.store.getDelisted(t.mint) : null; // a delisted market has left the cache: its symbol and decimals come from its delisting record
    return { paper: true as const, id: t.id, ts: t.ts, mint: t.mint, symbol: c?.quote.symbol ?? dl?.symbol ?? "", decimals: c?.quote.external?.decimals ?? dl?.decimals ?? 6, quote: quoteOf(c?.quote, this.store.getMarket(t.mint)), kind: t.kind,
      ...(t.kind === "void" ? { voidReason: dl ? DELIST_TEXT[dl.reason] : "market delisted", note: voidNote(dl ? DELIST_TEXT[dl.reason] : "market delisted", t.collateral, t.payout - t.collateral) } : {}), side: t.side === 0 ? "long" : "short", sizeUsd: usd(t.sizeUsd), collateral: usd(t.collateral),
      fillQ64: q64str(t.px), markQ64: q64str(t.mark), fee: usd(t.fee), payout: usd(t.payout), pnl: usd(t.pnl), basis: usd(t.basis), trigger: t.trigger ?? null, entryQ64: t.entryPx == null ? null : q64str(t.entryPx) };
  }

  // ---- LP ----
  private lpView(wallet: string, vault: Vault) {
    const lp = this.store.getLp(wallet), req = this.store.getWithdrawal(wallet);
    const assets = E.lpAssets(vault), now = BigInt(this.sec());
    const value = E.assetsForShares(lp.shares, assets, vault.totalShares);
    const status = E.withdrawalStatus(req, now);
    let pendingValue = 0n, claimable = 0n;
    if (req && req.shares > 0n) {
      const cur = E.assetsForShares(req.shares, assets, vault.totalShares);
      const then = req.requestTotalShares > 0n ? E.assetsForShares(req.shares, req.requestAssets, req.requestTotalShares) : cur;
      claimable = then < cur ? then : cur; pendingValue = cur;
    }
    const cool = req && req.shares === 0n ? Number(req.cancelTs) + Number(E.WITHDRAWAL_RECANCEL_COOLDOWN) : 0;
    return {
      raw: { value, pendingValue },
      view: {
        paper: true as const, shares: lp.shares.toString(), value: usd(value),
        withdrawal: req && req.shares > 0n ? { shares: req.shares.toString(), status, unlockAt: Number(req.unlockTs), expiresAt: Number(req.unlockTs + E.WITHDRAWAL_WINDOW_SECONDS), claimableNow: status === "claimable" ? usd(claimable) : null, valueIfPaidNow: usd(claimable) } : null,
        requestCooldownUntil: cool > this.sec() ? cool : null,
      },
    };
  }
  /** The vault: paper LP assets, share price, and what backs them. */
  vaultView() { return this.store.tx(() => this.vaultViewOf(this.vault())); }
  private vaultViewOf(v: Vault) {
    {
      return {
        paper: true as const, lpAssets: usd(E.lpAssets(v)), totalShares: v.totalShares.toString(), sharePrice: usd(E.sharePrice(v)), traderCollateral: usd(v.traderCollateral),
        reserved: usd(v.reserved), protocolFees: usd(v.protocolFees), keeperPaid: usd(v.keeperPaid), balance: usd(v.balance), paused: v.paused,
        solUsd: v.solUsdE6 > 0n ? usd(v.solUsdE6) : null, solUsdAgeSec: v.solUsdE6 > 0n ? this.sec() - Number(v.solUsdTs) : null, lpHolders: this.store.lpHolders(),
      };
    }
  }
  lp(wallet: string) { return this.store.tx(() => { const v = this.vault(); return { ...this.lpView(wallet, v).view, vault: this.vaultViewOf(v) }; }); }
  lpDeposit(wallet: string, amount: bigint) {
    try {
      return this.store.tx(() => {
        const v = this.vault(), a = this.account(wallet), lp = this.store.getLp(wallet);
        if (amount > a.cash) throw err(409, "insufficient_cash", "Not enough paper USDC.");
        const shares = E.lpDeposit(v, lp, amount);
        a.cash -= amount;
        this.store.putVault(v); this.store.putLp(lp); this.store.putAccount(a);
        this.addMeta("lp_deposited", amount);
        this.store.addEvent(this.sec(), wallet, "lp_deposit", amount, `${shares} shares`);
        return { paper: true as const, shares: shares.toString(), cash: usd(a.cash), lp: this.lpView(wallet, v).view };
      });
    } catch (e) { throw httpError(e); }
  }
  lpRequest(wallet: string, shares: bigint | "all") {
    try {
      return this.store.tx(() => {
        const v = this.vault(), lp = this.store.getLp(wallet), req = this.store.getWithdrawal(wallet) ?? E.newWithdrawal(wallet);
        const n = shares === "all" ? lp.shares : shares;
        E.requestWithdrawal(v, lp, req, BigInt(this.sec()), n);
        this.store.putLp(lp); this.store.putWithdrawal(req);
        this.store.addEvent(this.sec(), wallet, "lp_request", 0n, `${n} shares`);
        return { paper: true as const, lp: this.lpView(wallet, v).view };
      });
    } catch (e) { throw httpError(e); }
  }
  lpCancel(wallet: string) {
    try {
      return this.store.tx(() => {
        const v = this.vault(), lp = this.store.getLp(wallet), req = this.store.getWithdrawal(wallet);
        if (!req) throw err(404, "no_withdrawal", "No withdrawal request.");
        E.cancelWithdrawal(lp, req, BigInt(this.sec()));
        this.store.putLp(lp); this.store.putWithdrawal(req);
        this.store.addEvent(this.sec(), wallet, "lp_cancel", 0n);
        return { paper: true as const, lp: this.lpView(wallet, v).view };
      });
    } catch (e) { throw httpError(e); }
  }
  lpComplete(wallet: string) {
    try {
      return this.store.tx(() => {
        const v = this.vault(), req = this.store.getWithdrawal(wallet), a = this.account(wallet);
        if (!req || req.shares === 0n) throw err(404, "no_withdrawal", "No withdrawal request.");
        const amount = E.completeWithdrawal(v, req, BigInt(this.sec()));
        a.cash += amount;
        this.store.putVault(v); this.store.putAccount(a); this.store.deleteWithdrawal(wallet);
        this.addMeta("lp_withdrawn", amount);
        this.store.addEvent(this.sec(), wallet, "lp_withdraw", amount);
        return { paper: true as const, paid: usd(amount), cash: usd(a.cash), lp: this.lpView(wallet, v).view };
      });
    } catch (e) { throw httpError(e); }
  }

  // ---- crank ----
  /**
   * One pass: refresh prices, then for every market with open positions accrue funding, roll the band, liquidate what is under maintenance
   * and, in ADL mode, deleverage the most profitable positions first. Idempotent (a second pass at the same time does nothing) and safe to
   * stop at any point: all state is in SQLite and each market commits in its own transaction.
   */
  async crank(): Promise<CrankReport> {
    const report: CrankReport = { markets: 0, liquidations: 0, adls: 0, errors: 0, skipped: 0, triggers: 0, limitFills: 0, expired: 0 };
    const watch = this.store.tx(() => { report.expired = this.expireDue(); return [...new Set([...this.store.exposedMints(), ...this.store.openOrderMints()])].sort(); });
    // Hyperliquid quotes come from the poll already in memory (no request), so they are re-read every crank: that is what gives their history a tick a crank.
    await this.cache.refresh([...watch, ...this.cache.list().filter((c) => c.quote.hl).map((c) => c.quote.mint)]);
    const sol = await this.cache.solUsd();
    this.store.tx(() => { const v = this.vault(); this.applySol(v, sol); this.store.putVault(v); });
    this.settleDelisted();
    for (const mint of watch) {
      const q = this.cache.get(mint);
      if (!q || q.fetchedMs === -Infinity || this.now() - q.fetchedMs > this.cache.maxStaleMs) { report.skipped++; continue; }
      try { this.store.tx(() => this.crankMarket(q, report)); report.markets++; } catch (e) { report.errors++; this.log(`[paper] crank ${mint}: ${(e as Error).message}`); }
    }
    this.recordHistory();
    this.store.setMeta("last_crank", String(this.now()));
    return report;
  }
  /** Delists every market the price source dropped (docs/delisting.md). A failed one stays queued and is retried by the next crank. */
  private settleDelisted() {
    for (const n of this.cache.pendingDelists()) {
      try { this.store.tx(() => this.delistMarket(n)); this.cache.delistDone(n.mint); } catch (e) { this.log(`[paper] delisting ${n.mint}: void failed, will retry: ${(e as Error).message}`); }
    }
    // Safety net (a restart, a crash between steps): a position left on a market that has a delisting record and no live quote is voided too.
    for (const mint of this.store.exposedMints()) {
      const d = this.cache.get(mint) ? null : this.store.getDelisted(mint);
      if (!d) continue;
      try { this.store.tx(() => this.delistMarket({ mint, pool: d.pool, symbol: d.symbol, name: d.name, decimals: d.decimals, reason: d.reason, detail: d.detail, atMs: d.ts * 1000 })); } catch (e) { this.log(`[paper] voiding leftovers on ${mint}: failed, will retry: ${(e as Error).message}`); }
    }
  }
  /**
   * Delists a market whose pool has no liquidity: VOIDS every open position on it (`E.voidPosition`: closed with exactly zero PnL, the margin and the fees and
   * funding paid on it returned, no price used) with a trade-log row of kind "void"; cancels its resting orders and refunds their collateral; and records the
   * delisting. One transaction, so it is all or nothing.
   */
  private delistMarket(n: DelistNotice) {
    const now = this.sec();
    const market = this.store.getMarket(n.mint), rows = this.store.positionsIn(n.mint), orders = this.store.openOrdersIn(n.mint);
    if (rows.length && !market) throw new Error("positions without a market row");
    const vault = this.vault();
    let refundedTotal = 0n;
    for (const r of rows) {
      const entry = r.pos.entryPriceQ64;
      const f = E.voidPosition({ vault, market: market!, pos: r.pos, clock: this.clock(0n), creatorFeesToLp: market!.creator === "" }, r.basis);
      const acct = this.account(r.pos.owner);
      acct.cash += f.payout;
      this.store.putAccount(acct);
      refundedTotal += f.refunded ?? 0n;
      this.store.addTrade({ ts: now, wallet: r.pos.owner, mint: n.mint, kind: "void", side: r.pos.side, sizeUsd: f.sizeUsd, collateral: f.collateralReleased, px: entry, mark: entry, fee: 0n, payout: f.payout, pnl: f.payout - r.basis, basis: r.basis, entryPx: entry });
      this.store.putPosition(r.pos, 0n);
      this.store.putTriggers(r.pos.owner, n.mint, r.pos.side, null, null);
    }
    for (const o of orders) {
      const acct = this.account(o.wallet);
      acct.cash += o.collateral;
      this.store.putAccount(acct);
      this.store.closeOrder(o.id, "cancelled", now, "market_delisted");
      this.store.addEvent(now, o.wallet, "limit_cancelled", o.collateral, `order #${o.id} (market delisted)`);
    }
    this.store.putVault(vault);
    if (market) this.store.putMarket(market, now);
    this.store.putDelisted({ mint: n.mint, pool: n.pool, symbol: n.symbol, name: n.name, decimals: n.decimals, reason: n.reason, detail: n.detail.slice(0, 200), ts: now, positions: rows.length, orders: orders.length });
    this.log(`[paper] DELISTED ${n.symbol} ${n.mint} (${n.reason}: ${n.detail}); voided ${rows.length} position(s) (fees returned ${refundedTotal}), cancelled ${orders.length} order(s)`);
  }
  /** The delisted markets (newest first) and, for a signed-in wallet, the positions of theirs that were voided in the last 30 days. */
  delisted(wallet?: string) {
    const rows = this.store.delistedList(50);
    const since = this.sec() - 30 * 86_400;
    const mine = wallet ? this.store.voidedPositions(wallet, since) : [];
    return {
      paper: true as const,
      markets: rows.map((d) => ({ mint: d.mint, symbol: d.symbol, name: d.name, reason: d.reason, reasonText: DELIST_TEXT[d.reason], ts: d.ts, positionsVoided: d.positions, ordersCancelled: d.orders, decimals: d.decimals, message: delistMessage(d) })),
      mine: mine.map((t) => ({ mint: t.mint, symbol: rows.find((d) => d.mint === t.mint)?.symbol ?? this.store.getDelisted(t.mint)?.symbol ?? "", side: t.side === 0 ? "long" : "short", ts: t.ts, kind: "void" as const, voided: true as const, reason: rows.find((d) => d.mint === t.mint)?.reason ?? this.store.getDelisted(t.mint)?.reason ?? null, marginReturned: usd(t.collateral), feesRefunded: usd(t.payout - t.collateral), payout: usd(t.payout), pnl: usd(t.pnl), sizeUsd: usd(t.sizeUsd) })),
    };
  }
  private crankMarket(q: CachedQuote, report: CrankReport) {
    const vault = this.vault();
    const orders = this.store.openOrdersIn(q.quote.mint);
    let market: Market | null = null;
    try { market = this.market(q, orders.length > 0); } catch (e) { if (!(e instanceof PaperError)) throw e; for (const o of orders) this.store.setOrderReason(o.id, e.code, this.sec()); }
    if (!market) return;
    const view = this.viewOf(q, market.tier), clock = this.clock(q.slot), t0 = this.sec();
    E.crankMarket(vault, market, view, clock, this.capMult());
    const rows = new Map(this.store.positionsIn(market.mint).map((r) => [`${r.pos.owner}:${r.pos.side}`, r]));
    const ctx = (p: Position) => ({ vault, market, pos: p, view, clock, curveComplete: q.quote.complete && !q.quote.migrated, capMult: this.capMult(), creatorFeesToLp: noCreator(q.quote) });
    const settle = (r: PositionRow, f: E.Fill, entryPx: bigint) => {
      const acct = this.account(r.pos.owner);
      acct.cash += f.payout;
      this.store.putAccount(acct);
      this.store.addTrade({ ts: t0, wallet: r.pos.owner, mint: market.mint, kind: f.kind as TradeKind, side: r.pos.side, sizeUsd: f.sizeUsd, collateral: f.collateralReleased, px: f.px, mark: f.mark, fee: 0n, payout: f.payout, pnl: f.payout - r.basis, basis: r.basis, entryPx });
      this.store.putPosition(r.pos, 0n);
      rows.delete(`${r.pos.owner}:${r.pos.side}`);
    };
    // Liquidations, at the mark the program would compute next (anchor already rolled above).
    for (const r of [...rows.values()]) {
      const mark = E.quote(vault, market, view, clock).mark;
      if (!E.health(r.pos, market, mark).liquidatable) continue;
      try { const entry = r.pos.entryPriceQ64; settle(r, E.liquidate(ctx(r.pos)), entry); report.liquidations++; } catch (e) { if (!(e instanceof EngineError && e.code === "Healthy")) throw e; }
    }
    // ADL: most profitable first, until the market is back under its budget (the call itself re-checks it).
    for (let i = 0; i < 500 && market.adlMode; i++) {
      const mark = E.quote(vault, market, view, clock).mark;
      const ranked = E.adlRanking([...rows.values()].map((r) => r.pos), market, mark);
      if (!ranked.length) break;
      const target = rows.get(`${ranked[0].owner}:${ranked[0].side}`)!;
      const entry = target.pos.entryPriceQ64;
      const f = E.autoDeleverage(ctx(target.pos), ranked.slice(1));
      if (!f) break;
      settle(target, f, entry); report.adls++;
    }
    // LP exposure cap (PAPER, engine `checkLpCap`): when the LP's unrealised loss on this market is over its share of the vault, the crowded side is reduce-only and its most
    // profitable positions are auto-deleveraged at the mark, one at a time (at most LP_CAP_MAX_STEPS a pass), until the loss is back under 80% of the limit. Same ADL close as the budget's.
    for (let i = 0; i <= E.LP_CAP_MAX_STEPS; i++) {
      const mark = E.quote(vault, market, view, clock).mark, ps = [...rows.values()].map((r) => r.pos);
      if (!E.checkLpCap(market, ps, mark, E.lpAssets(vault), view.lpCap) || i === E.LP_CAP_MAX_STEPS) break;
      const ranked = E.adlRanking(ps.filter((p) => p.side === market.lpCapSide), market, mark);
      if (!ranked.length) break;
      const target = rows.get(`${ranked[0].owner}:${ranked[0].side}`)!;
      const entry = target.pos.entryPriceQ64;
      const f = E.autoDeleverage(ctx(target.pos), ranked.slice(1));
      if (!f) break;
      settle(target, f, entry); report.adls++;
      this.log(`[paper] ${market.mint} over its LP exposure limit: auto-deleveraged a ${f.sizeUsd} ${target.pos.side === 0 ? "long" : "short"} at the mark`);
    }
    // Stop-loss / take-profit on what survived liquidation, oldest position first. A refused close keeps the level armed and records why.
    const reasonOf = (e: unknown): string => { const h = httpError(e); return h instanceof PaperError ? h.code : "error"; };
    const trigs = this.store.triggersIn(market.mint);
    const armed = [...rows.values()].filter((r) => trigs.has(`${r.pos.owner}:${r.pos.side}`))
      .sort((a, b) => (a.pos.openedSlot !== b.pos.openedSlot ? (a.pos.openedSlot < b.pos.openedSlot ? -1 : 1) : a.pos.owner < b.pos.owner ? -1 : a.pos.owner > b.pos.owner ? 1 : a.pos.side - b.pos.side));
    for (const r of armed) {
      const tr = trigs.get(`${r.pos.owner}:${r.pos.side}`)!;
      const mark = E.quote(vault, market, view, clock, this.capMult()).mark;
      const kind: TriggerKind | null = tr.stopLossQ64 !== null && triggerHit(r.pos.side, "sl", mark, tr.stopLossQ64) ? "sl" : tr.takeProfitQ64 !== null && triggerHit(r.pos.side, "tp", mark, tr.takeProfitQ64) ? "tp" : null;
      if (!kind) continue;
      const level = (kind === "sl" ? tr.stopLossQ64 : tr.takeProfitQ64)!;
      const acc = E.acceptableFrom(r.pos.side, false, level, this.cfg.triggerSlippageBps);
      try {
        const res = this.execOrder(vault, market, q, r.pos.owner, { mint: market.mint, side: r.pos.side, action: "close" }, { trigger: kind, acc });
        if (res.status === "filled") { rows.delete(`${r.pos.owner}:${r.pos.side}`); report.triggers++; }
        else this.store.setTriggerRefusal(r.pos.owner, market.mint, r.pos.side, res.reason, t0);
      } catch (e) { this.store.setTriggerRefusal(r.pos.owner, market.mint, r.pos.side, reasonOf(e), t0); }
    }
    // Resting limit orders, oldest first: fill only when the mark has crossed the limit and the engine's room, caps and price band allow it.
    for (const o of orders) {
      if (o.expiresTs <= t0) continue;
      const mark = E.quote(vault, market, view, clock, this.capMult()).mark;
      if (!limitCrossed(o.side, mark, o.limitQ64)) continue;
      const have = this.store.getPosition(o.wallet, o.mint, o.side);
      try {
        const res = this.execOrder(vault, market, q, o.wallet, { mint: o.mint, side: o.side, action: have ? "increase" : "open", collateral: o.collateral, sizeUsd: o.sizeUsd, stopLossQ64: o.stopLossQ64, takeProfitQ64: o.takeProfitQ64 },
          { trigger: "limit", prepaid: true, softTriggers: true, acc: o.limitQ64 });
        if (res.status === "filled") { this.store.closeOrder(o.id, "filled", t0, res.triggerNote ?? null, res.tradeId); report.limitFills++; }
        else this.store.setOrderReason(o.id, res.reason, t0);
      } catch (e) { this.store.setOrderReason(o.id, reasonOf(e), t0); }
    }
    this.store.putVault(vault);
    this.store.putMarket(market, t0);
  }
  /** Starts the crank loop (never overlapping itself). Returns a stop function. */
  startCrank(everyMs: number, onError: (e: Error) => void = (e) => this.log(`[paper] crank failed: ${e.message}`)): () => void {
    let stopped = false;
    const tick = async () => {
      if (stopped || this.cranking) return;
      this.cranking = true;
      try { await this.crank(); } catch (e) { onError(e as Error); } finally { this.cranking = false; }
    };
    const h = setInterval(tick, everyMs);
    h.unref();
    void tick();
    return () => { stopped = true; clearInterval(h); };
  }

  // ---- seasons and leaderboards ----
  private seasonCfg = (): SeasonConfig => ({ startSec: this.cfg.seasonStartSec, days: this.cfg.seasonDays });
  /** The current season (with its countdown) and the past ones, computed from PAPER_SEASON_START / PAPER_SEASON_DAYS. */
  seasons() {
    const c = this.seasonCfg(), now = this.sec(), l = listSeasons(c, now);
    return { paper: true as const, now, startsAt: c.startSec, days: c.days, current: l.current, upcoming: l.upcoming, past: l.past, pastTotal: l.pastTotal,
      note: "Seasons are time windows that only scope the leaderboard; accounts are never reset." };
  }
  /**
   * `season`: "current" (default when no `window` is given), a past season's index, or "all". It ranks trades closed inside that window; the legacy
   * `window` (24h / 7d / all) is used only when `season` is not given.
   */
  leaderboard(metric: "pnl" | "roi" | "winrate", window: "24h" | "7d" | "all" | null, limit: number, me?: string, season?: string) {
    const now = this.sec();
    let since = 0, until = Number.MAX_SAFE_INTEGER, scope: Record<string, unknown>, upcoming = false;
    if (season !== undefined || window === null) {
      const w = resolveSeason(this.seasonCfg(), now, season ?? "current");
      if (w === undefined) throw err(400, "invalid_param", "season must be current, all, or the index of a season that has started.");
      if (w === "upcoming") { upcoming = true; const s0 = seasonWindow(this.seasonCfg(), 0); since = s0.startTs; until = s0.startTs; scope = { season: "current", upcoming: s0 }; }
      else if (w === null) scope = { season: "all" };
      else { since = w.startTs; until = w.endTs; scope = { season: w.index, startTs: w.startTs, endTs: w.endTs, current: now < w.endTs, secondsLeft: Math.max(0, w.endTs - now) }; }
    } else {
      since = window === "all" ? 0 : now - (window === "24h" ? 86_400 : 7 * 86_400);
      scope = { window };
    }
    // Pseudonyms belong to the season the board shows; all-time and legacy windows use the current season's.
    const nameSeason = typeof scope.season === "number" ? scope.season : seasonIndexAt(this.seasonCfg(), now);
    const delay = Math.max(0, Math.floor(this.cfg.leaderboardDelaySec ?? 0));
    const asOf = delay > 0 ? Math.min(until, now - delay) : Math.min(until, now);
    // Public profiles opted in to showing their name and wallet; everyone else is the season pseudonym only. `mine` marks the caller's own row.
    const row = (r: LeaderRow, rank?: number, self = false) => {
      const pseudo = pseudonym(this.cfg.pseudonymKey, nameSeason, r.wallet), shown = r.isPublic || self;
      return {
        paper: true as const, rank, name: r.isPublic && r.displayName ? r.displayName : pseudo, pseudonym: pseudo, public: r.isPublic,
        ...(shown ? { wallet: r.wallet } : {}), ...(r.isPublic ? { displayName: r.displayName } : {}), ...(me && r.wallet === me ? { mine: true } : {}),
        pnl: usd(r.pnl), roiBps: r.basis > 0n ? Number((r.pnl * 10_000n) / r.basis) : 0,
        winRate: r.trades ? r.wins / r.trades : 0, trades: r.trades, wins: r.wins, volumeBasis: usd(r.basis),
      };
    };
    const rows = upcoming ? [] : this.store.leaderboard(since, this.cfg.leaderboardMinTrades, metric, limit, delay > 0 ? asOf : until);
    const mine = me ? { ...this.store.walletStats(me, since, until), isPublic: this.store.profileOf(me).public } : undefined;
    return {
      paper: true as const, metric, ...scope, minTrades: this.cfg.leaderboardMinTrades, delaySec: delay, asOf,
      note: `Realised results of closed paper trades (net of fees and funding); open positions are not counted.${delay > 0 ? ` Updated with a ${fmtDelay(delay)} delay; your own row is live.` : ""} Private traders are shown under a pseudonym that changes every season.`,
      leaders: rows.map((r, i) => row(r, i + 1)), me: mine ? row(mine, undefined, true) : undefined,
    };
  }
  /** The caller's own identity for the app: the season pseudonym, and the name a PnL card shows (display name if public, else the pseudonym). */
  identity(wallet: string) {
    const season = seasonIndexAt(this.seasonCfg(), this.sec()), p = this.store.profileOf(wallet), pseudo = pseudonym(this.cfg.pseudonymKey, season, wallet);
    return { season, pseudonym: pseudo, public: p.public, cardName: p.public && p.displayName ? p.displayName : pseudo };
  }

  // ---- analytics ----
  /**
   * The numbers this exists to produce: per market and overall, long/short OI, net trader PnL, fee income, the vault's PnL split into fees and
   * trader losses, and how much of each market's loss budget is used.
   */
  stats() {
    return this.store.tx(() => {
      const vault = this.vault();
      const totals = this.store.tradeTotals();
      const positions = this.store.allPositions();
      const sum = { oiLong: 0n, oiShort: 0n, feesTotal: 0n, feesLp: 0n, feesProtocol: 0n, feesKeeper: 0n, feesCreator: 0n, feesInsurance: 0n, traderRealized: 0n, fundingOnIncrease: 0n, insuranceSpent: 0n,
        badDebt: 0n, unrealized: 0n, volume: 0n, trades: 0, liquidations: 0, adls: 0, insuranceBalance: 0n, traderNetPnl: 0n, creatorAccrued: 0n };
      const markets = this.store.allMarkets().map((m) => {
        const L = m.ledger;
        const c = this.cache.get(m.mint);
        let unrealized = 0n, mark: bigint | null = null;
        const mine = positions.filter((r) => r.pos.mint === m.mint);
        if (c && c.fetchedMs > -Infinity) {
          mark = E.quote(vault, m, c.quote.view, this.clock(c.slot)).mark;
          for (const r of mine) unrealized += E.pnl(r.pos, mark) - E.fundingOwed(r.pos, m.fundingIndex);
        }
        const budget = E.marketBudget(m, E.lpAssets(vault));
        const vaultPnl = L.feesLp + L.fundingOnIncrease - L.traderRealized + L.insuranceSpent;
        const tt = totals.get(m.mint) ?? { trades: 0, traders: 0, volume: 0n };
        sum.oiLong += m.oiLong; sum.oiShort += m.oiShort; sum.feesTotal += L.feesTotal; sum.feesLp += L.feesLp; sum.feesProtocol += L.feesProtocol; sum.feesKeeper += L.feesKeeper;
        sum.feesCreator += L.feesCreator; sum.feesInsurance += L.feesInsurance; sum.traderRealized += L.traderRealized; sum.fundingOnIncrease += L.fundingOnIncrease; sum.insuranceSpent += L.insuranceSpent;
        sum.badDebt += L.badDebt; sum.unrealized += unrealized; sum.volume += tt.volume; sum.trades += tt.trades; sum.liquidations += L.liquidations; sum.adls += L.adls;
        sum.insuranceBalance += m.insurance; sum.traderNetPnl += m.traderNetPnl; sum.creatorAccrued += m.creatorFees + m.creatorFeesLocked;
        return {
          paper: true as const, mint: m.mint, tier: m.tier, symbol: c?.quote.symbol ?? "", ...(c?.quote.external ? { external: true as const, venue: c.quote.external.venue } : {}), ...(c?.quote.hl ? { hyperliquid: true as const, quote: "usd" as const } : {}), reduceOnly: m.reduceOnly, adlMode: m.adlMode,
          oiLong: usd(m.oiLong), oiShort: usd(m.oiShort), openPositions: mine.length, traders: tt.traders, trades: tt.trades, volume: usd(tt.volume),
          netTraderPnl: usd(m.traderNetPnl), traderRealizedPnl: usd(L.traderRealized), unrealizedTraderPnl: usd(unrealized), unrealizedNote: "at the current mark, not in LP assets",
          fees: { total: usd(L.feesTotal), lps: usd(L.feesLp), protocol: usd(L.feesProtocol), keeper: usd(L.feesKeeper), creator: usd(L.feesCreator), insurance: usd(L.feesInsurance) },
          creatorFeesAccrued: usd(m.creatorFees + m.creatorFeesLocked), creatorFeesToLp: !!c?.quote.external || !!c?.quote.hl || m.creator === "",
          vaultPnl: { total: usd(vaultPnl), fromFees: usd(L.feesLp), fromFunding: usd(L.fundingOnIncrease), fromTraderLosses: usd(-L.traderRealized), insuranceSpent: usd(L.insuranceSpent) },
          insurance: usd(m.insurance), badDebt: usd(L.badDebt), liquidations: L.liquidations, adls: L.adls,
          budget: usd(budget), budgetUsedBps: budget > 0n ? Number((m.traderNetPnl * 10_000n) / budget) : m.traderNetPnl > 0n ? 99_999 : 0, markQ64: mark === null ? null : q64str(mark),
        };
      });
      const vaultPnl = sum.feesLp + sum.fundingOnIncrease - sum.traderRealized + sum.insuranceSpent;
      const dep = BigInt(this.store.getMeta("lp_deposited") ?? "0"), wd = BigInt(this.store.getMeta("lp_withdrawn") ?? "0");
      const day = this.sec() - 86_400, week = this.sec() - 7 * 86_400;
      return {
        paper: true as const, asOf: this.sec(),
        overall: {
          markets: markets.length, openPositions: positions.length, accounts: this.store.accountCount(), activeTraders24h: this.store.activeTraders(day), activeTraders7d: this.store.activeTraders(week),
          oiLong: usd(sum.oiLong), oiShort: usd(sum.oiShort), trades: sum.trades, volume: usd(sum.volume),
          netTraderPnl: usd(sum.traderNetPnl), traderRealizedPnl: usd(sum.traderRealized), unrealizedTraderPnl: usd(sum.unrealized),
          fees: { total: usd(sum.feesTotal), lps: usd(sum.feesLp), protocol: usd(sum.feesProtocol), keeper: usd(sum.feesKeeper), creator: usd(sum.feesCreator), insurance: usd(sum.feesInsurance) },
          vaultPnl: { total: usd(vaultPnl), fromFees: usd(sum.feesLp), fromFunding: usd(sum.fundingOnIncrease), fromTraderLosses: usd(-sum.traderRealized), insuranceSpent: usd(sum.insuranceSpent) },
          insurance: usd(sum.insuranceBalance), badDebt: usd(sum.badDebt), liquidations: sum.liquidations, adls: sum.adls,
          creatorFeesAccrued: usd(sum.creatorAccrued), creatorFeesNote: "Creator fees (10% of fees) are accrued for the token's creator and never paid out in paper, so they are reserved, not LP income. Markets with no creator (external pools) give that share to LPs instead.",
          marketsReduceOnly: markets.filter((m) => m.reduceOnly).length, marketsInAdl: markets.filter((m) => m.adlMode).length,
        },
        vault: { ...this.vaultViewOf(vault), reconciliation: { lpAssets: usd(E.lpAssets(vault)), deposits: usd(dep), withdrawals: usd(wd), vaultPnl: usd(vaultPnl), difference: usd(E.lpAssets(vault) - (dep - wd + vaultPnl)) } },
        markets,
      };
    });
  }
  /** Health of the external pools (null when external markets are off). */
  /** Per-provider RPC health (hostnames only), or null when the source has no multi-provider RPC. */
  rpcStatus(): unknown { return this.rpcStatusFn ? this.rpcStatusFn() : null; }
  externalStatus(): unknown { return this.cache.sourceStatus(); }
  /** Health of the Hyperliquid markets (null when they are off). */
  hyperliquidStatus(): unknown { return this.cache.hlStatus(); }
  lastCrankMs(): number | null { const v = this.store.getMeta("last_crank"); return v ? Number(v) : null; }
}
export { CLOSING };
