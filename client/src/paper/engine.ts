/**
 * PAPER perps engine: a pure, deterministic port of programs/ringside_perps/src/lib.rs.
 *
 * Nothing here has side effects: no I/O, no clock (time and slot are passed in as `Clock`), no randomness. Money is
 * simulated (paper USDC, 6 dp, bigint) and nothing in this file can move real funds. Rule names in comments are the
 * program's function names so the two can be diffed. Constants and functions that already exist in ../perps/math.ts
 * (tier table, oi_cap, caps, funding_owed, mul_bps ...) are reused, not copied.
 *
 * EXACT (same integer arithmetic, same order of checks, same rounding as lib.rs):
 *   tier_params, mark_price (band anchor, +-15%, catch-up over elapsed windows), execution_price (worst-of),
 *   the acceptable-price check, pnl (quanto), funding_owed / accrue_funding, distribute_fee (60/10/10/10/10 + the
 *   creator 20/80 early/locked split), execute_order's increase path (funding realised first, leverage, OI cap
 *   2x per side, 20% account cap, skew cap, weighted entry price), the close path / settle_close, liquidate
 *   (maintenance, 1% reward capped at $500, remainder to insurance), auto_deleverage (budget re-check, profit-ratio
 *   ordering check), cover_with_insurance, check_budget (reduce-only + ADL, 80% hysteresis), LP shares
 *   (virtual offsets, rounding in the vault's favour, VaultHasNoAssets), withdrawal request / cancel / complete
 *   (24 h delay, 24 h window, lower-of pricing, 24 h re-request cooldown), graduate_market's state changes, and the
 *   warming rule (a graduated market without pool history is priced at its final curve price and refuses opens).
 *
 * PAPER OVERLAY (not in the program): `PriceView.risk` (volrisk.ts, docs/vol-risk.md) tightens opens and increases when a coin moves fast: caps x capBps,
 *   max leverage, an open-fee surcharge, a maintenance floor stored on the position (`Position.maintenanceBps`, new and increased positions only) and an earlier
 *   ADL clear (`checkBudget`'s adlClearBps), a funding multiplier and raised per-hour cap (`fundingRate`). Closes, reduces, liquidations and ADL are never blocked or charged; absent: the rules above, unchanged.
 *   `PriceView.lpCap` (docs/vol-risk.md): per-market LP exposure cap (`checkLpCap`): over it, the crowded side is reduce-only and `autoDeleverage` runs on its most profitable positions.
 *
 * SIMPLIFIED (documented deviations; every one is conservative or irrelevant to a simulation):
 *   1. No two-step orders and no keeper. A paper order fills at once at the engine's price (FILL_DELAY_SLOTS and
 *      ORDER_EXPIRY_SLOTS do not exist). The acceptable-price check is kept: a price outside the bound rejects the
 *      order (REJECT_PRICE) and refunds it, like execute_order's refund path. Warm-up rejects opens (REJECT_WARMUP).
 *   2. Keeper timing. On chain the mark depends on when someone calls a crank (the band anchor only moves when a
 *      call finds an elapsed window). Here the service cranks every market every PAPER_CRANK_MS and each fill or
 *      liquidation also runs mark_price, so the anchor is rolled at least as often as with a diligent keeper.
 *   3. Keeper rewards (the keeper half of the protocol fee share, the liquidation reward) are paid to a sink
 *      (`vault.keeperPaid`), not to a wallet. LP economics are identical to the program's.
 *   4. Partial reduce is a paper extension (the program only closes in full): funding is realised into collateral
 *      like an increase does, then PnL, collateral, fee and OI are taken pro rata. Entry price is unchanged.
 *   5. No market limit (DEFAULT_MAX_LIVE_TIER0), no retirement, no admin tier promotion, no protocol-fee
 *      compounding, no creator fee claims; protocol, creator and insurance shares just accrue and are reported.
 *      A market with no creator (external pool) gives the creator share to the LP vault (`OrderCtx.creatorFeesToLp`).
 *   6. The vault is seeded with paper USDC owned by a treasury sentinel (the real vault is seeded the same way,
 *      init-mainnet.ts SEED_DEPOSIT_USDC). Paper "USDC" is a number in a database.
 *   7. Position side is part of a position's identity as on chain (one position per owner, market and side).
 *   8. The vault must hold the cash it pays (like a token transfer); an insolvent vault makes a payout throw
 *      `VaultBalance` rather than create money.
 */
import { BPS, FUNDING_BASE_PER_HOUR, FUNDING_MAX_PER_HOUR, FUNDING_SCALE, GROSS_CAP_MULT, MAX_ACCOUNT_SHARE_BPS, BAND_BPS, TWAP_WINDOW_SLOTS, SIDE_LONG, SIDE_SHORT, mulBps, oiCap, fundingOwed as fundingOwedMath } from "../perps/math.js";
import { paperTierParams as tierParams, TIER_MAJORS } from "./tiers.js";

export { BPS, SIDE_LONG, SIDE_SHORT, tierParams, mulBps, TIER_MAJORS };

// ---- constants from lib.rs ---------------------------------------------------------------------------------------
export const LIQ_REWARD_BPS = 100n;
export const LIQ_REWARD_MAX = 500_000_000n;
export const ADL_CLEAR_BPS = 8_000n;
export const VIRTUAL_SHARES = 1_000n;
export const VIRTUAL_ASSETS = 1n;
/** Mainnet values (the devnet build of the program uses 120 s / 600 s). */
export const WITHDRAW_DELAY_SECONDS = 24n * 3_600n;
export const WITHDRAWAL_RECANCEL_COOLDOWN = 24n * 3_600n;
export const WITHDRAWAL_WINDOW_SECONDS = 24n * 3_600n;
export const REJECT_PRICE = "price", REJECT_WARMUP = "warmup";
export const DEFAULT_TIER0_CAP_BPS = 100, DEFAULT_SKEW_CAP_BPS = 2_500;

/** Error names are PerpsError's variants, so a failed paper order reads like the on-chain failure. */
export type EngineErrorCode =
  | "Paused" | "BadArgs" | "ZeroAmount" | "StaleSolPrice" | "ReduceOnly" | "Leverage" | "OiCap" | "AccountCap" | "SkewCap"
  | "NoPosition" | "Healthy" | "NotAdl" | "NotProfitable" | "Insolvent" | "WithdrawalLocked" | "WithdrawalExpired"
  | "WithdrawalCooldown" | "VaultHasNoAssets" | "AdlWrongTarget" | "AcceptablePriceRequired" | "VaultBalance" | "CurveGraduated" | "LpCap";
export class EngineError extends Error {
  constructor(public code: EngineErrorCode, message?: string) { super(message ?? code); this.name = "EngineError"; }
}
const need = (cond: boolean, code: EngineErrorCode, message?: string) => { if (!cond) throw new EngineError(code, message); };

// ---- state -------------------------------------------------------------------------------------------------------
export type Side = 0 | 1;
export interface Clock { slot: bigint; /** unix seconds */ ts: bigint }

/** Vault (lib.rs `Vault`) plus the USDC token balance, which on chain is the vault_usdc account. */
export interface Vault {
  totalShares: bigint; traderCollateral: bigint; reserved: bigint; protocolFees: bigint;
  solUsdE6: bigint; solUsdTs: bigint; tier0CapBps: number; skewCapBps: number; paused: boolean;
  /** vault_usdc.amount */
  balance: bigint;
  /** Paper: everything paid to keepers (fee share and liquidation rewards). */
  keeperPaid: bigint;
}

/** Cumulative counters per market (paper analytics; not in the program). All USDC base units. */
export interface Ledger {
  feesTotal: bigint; feesLp: bigint; feesProtocol: bigint; feesKeeper: bigint; feesCreator: bigint; feesInsurance: bigint;
  /** Sum of `realized` of every settlement (net of funding, floored at the collateral). Negative = traders lost. */
  traderRealized: bigint;
  /** Funding realised on increases (LPs gain when positive). Funding settled at close/liquidation is inside traderRealized. */
  fundingOnIncrease: bigint;
  /** Funding that was part of closes / ADL (informational, already inside traderRealized). */
  fundingSettled: bigint;
  insuranceSpent: bigint;
  /** PAPER (volatility overlay): the part of `feesTotal` that was the open-fee surcharge. Absent until a surcharge is charged. */
  feesSurcharge?: bigint;
  /** PAPER (LP exposure cap): ADL closes caused by the cap, and how many times the cap tripped. Absent until it happens. */
  lpCapAdls?: number; lpCapTrips?: number;
  /** PAPER (delisting): positions voided because the pool drained, and the fees and funding given back to their owners (paid out of LP assets). Absent until it happens. */
  voids?: number; voidRefunds?: bigint;
  /** Losses beyond a position's collateral that LPs absorbed. */
  badDebt: bigint;
  liqRewards: bigint; liqToInsurance: bigint;
  liquidations: number; adls: number; closes: number; opens: number;
  volumeOpened: bigint; volumeClosed: bigint;
}
export const newLedger = (): Ledger => ({
  feesTotal: 0n, feesLp: 0n, feesProtocol: 0n, feesKeeper: 0n, feesCreator: 0n, feesInsurance: 0n, traderRealized: 0n,
  fundingOnIncrease: 0n, fundingSettled: 0n, insuranceSpent: 0n, badDebt: 0n, liqRewards: 0n, liqToInsurance: 0n,
  liquidations: 0, adls: 0, closes: 0, opens: 0, volumeOpened: 0n, volumeClosed: 0n,
});

export interface Market {
  mint: string; curve: string; creator: string; tier: number; createdSlot: bigint;
  oiLong: bigint; oiShort: bigint; oiCapOverride: bigint;
  fundingIndex: bigint; lastFundingTs: bigint;
  bandAnchorQ64: bigint; bandAnchorSlot: bigint;
  traderNetPnl: bigint; insurance: bigint; creatorFees: bigint; creatorFeesLocked: bigint;
  gradPriceQ64: bigint; reduceOnly: boolean; adlMode: boolean;
  /** PAPER (LP exposure cap): the crowded side that is reduce-only (no opens or increases) and open to ADL while the LP's unrealised loss on this market is over its cap. Absent: not tripped. */
  lpCapSide?: Side;
  ledger: Ledger;
  /** PAPER: "usd" when the market's Q64 prices are USD per coin (Hyperliquid), absent for the SOL-per-token markets. Informational: the maths below never reads it. */
  quote?: "usd";
}
export interface Position {
  owner: string; mint: string; side: Side; collateral: bigint; sizeUsd: bigint; entryPriceQ64: bigint;
  fundingSnapshot: bigint; openedSlot: bigint;
  /** PAPER: maintenance margin (bps of size) this position was opened or last increased under, when the risk overlay raised it above the tier's. Absent: the tier's. Cleared when the position closes. */
  maintenanceBps?: bigint;
}
/**
 * PAPER volatility risk overlay (volrisk.ts, docs/vol-risk.md), carried on the PriceView. It acts on OPENS and INCREASES only; closes, reduces,
 * liquidations and ADL ignore everything here except `adlClearBps`. Absent (or level 0): the program's rules, byte for byte.
 */
export interface RiskOverride {
  level: number;
  /** Multiplies oiCap / sideCap / accountCap / skewCap (10_000 = unchanged). */
  capBps: bigint;
  /** Max leverage for opens and increases: min(tier, view.maxLeverage, this). */
  maxLeverage: bigint;
  /** Added to the tier's open fee (bps of size); the whole fee goes through distributeFee's usual split. */
  feeSurchargeBps: bigint;
  /** Absolute maintenance margin (bps of size) a position opened or increased now gets at least; existing positions keep theirs until increased. */
  maintenanceFloorBps: bigint;
  /** ADL mode clears when net trader PnL is under this share of the budget (ADL_CLEAR_BPS = 8000 by default). */
  adlClearBps: bigint;
  /** Funding multiplier (x the skew-based rate) while this level holds; absent = 1. */
  fundingMult?: bigint;
  /** Per-hour funding cap (FUNDING_SCALE units; 5_000_000_000 = 0.5%/h) at this level; absent = FUNDING_MAX_PER_HOUR. */
  fundingMaxPerHour?: bigint;
}
/** PAPER LP exposure cap parameters carried on the view: trips when the LP's unrealised loss on the market exceeds `capBps` of the LP value, clears under `clearBps` of that limit. */
export interface LpCap { capBps: bigint; clearBps: bigint }
export interface PriceView {
  twap: bigint; spot: bigint;
  /** SOL behind the price in lamports (virtual curve SOL at tier 0, the pool's SOL after graduation). */
  solReserve: bigint;
  warming: boolean;
  /**
   * PAPER: a per-side OI cap in USDC base units that replaces `solReserve x SOL/USD x tier0_cap_bps` (Hyperliquid markets have no SOL reserve,
   * and their cap must not depend on the SOL price). Still multiplied by `capMult` and still lowered by `oiCapOverride`. Absent: the program's rule.
   */
  capUsd?: bigint;
  /** PAPER: a lower leverage limit than the tier's (Hyperliquid's own maxLeverage). The effective limit is min(tier, this). */
  maxLeverage?: bigint;
  /** PAPER: the volatility risk overlay (see RiskOverride). */
  risk?: RiskOverride;
  /** PAPER: the per-market LP exposure cap (see LpCap, `checkLpCap`). Absent: no cap (the default path). */
  lpCap?: LpCap;
}
export interface LpAccount { owner: string; shares: bigint }
export interface Withdrawal { owner: string; shares: bigint; unlockTs: bigint; requestAssets: bigint; requestTotalShares: bigint; cancelTs: bigint }

export const newVault = (init: Partial<Vault> = {}): Vault => ({
  totalShares: 0n, traderCollateral: 0n, reserved: 0n, protocolFees: 0n, solUsdE6: 0n, solUsdTs: 0n,
  tier0CapBps: DEFAULT_TIER0_CAP_BPS, skewCapBps: DEFAULT_SKEW_CAP_BPS, paused: false, balance: 0n, keeperPaid: 0n, ...init,
});
export const emptyPosition = (owner: string, mint: string, side: Side): Position => ({ owner, mint, side, collateral: 0n, sizeUsd: 0n, entryPriceQ64: 0n, fundingSnapshot: 0n, openedSlot: 0n });
export const newWithdrawal = (owner: string): Withdrawal => ({ owner, shares: 0n, unlockTs: 0n, requestAssets: 0n, requestTotalShares: 0n, cancelTs: 0n });

/**
 * `create_market`: the band anchor is the curve's TWAP, or the launch price for a curve younger than one window
 * (F13 / N2). The caller supplies `anchorQ64` (see `marketAnchor`). A curve that is already complete cannot get a
 * market on chain; paper allows it only for a migrated curve, at tier 1 (see `graduateMarket`).
 */
export function createMarket(a: { mint: string; curve: string; creator: string; clock: Clock; anchorQ64: bigint }): Market {
  need(a.anchorQ64 > 0n, "BadArgs");
  return {
    mint: a.mint, curve: a.curve, creator: a.creator, tier: 0, createdSlot: a.clock.slot, oiLong: 0n, oiShort: 0n, oiCapOverride: 0n,
    fundingIndex: 0n, lastFundingTs: a.clock.ts, bandAnchorQ64: a.anchorQ64, bandAnchorSlot: a.clock.slot, traderNetPnl: 0n,
    insurance: 0n, creatorFees: 0n, creatorFeesLocked: 0n, gradPriceQ64: 0n, reduceOnly: false, adlMode: false, ledger: newLedger(),
  };
}
/**
 * `create_market`'s anchor choice (`band_anchor_at_create`): for a curve that has traded for less than one
 * window, the price it opened at (the launch price, or the price right after the cross of an opening batch).
 */
export const marketAnchor = (clock: Clock, tradingOpenedSlot: bigint, curveTwapQ64: bigint, openPriceQ64: bigint): bigint =>
  (clock.slot > tradingOpenedSlot ? clock.slot - tradingOpenedSlot : 0n) < TWAP_WINDOW_SLOTS ? openPriceQ64 : curveTwapQ64;

/**
 * `graduate_market`: tier 1, priced at the curve's final price until the pool has history; the band restarts there.
 * (No retirement in paper, so an admin's reduce-only flag is simply kept: reduce_only = adl_mode || reduce_only.)
 */
export function graduateMarket(m: Market, virtualSol: bigint, virtualTokens: bigint, clock: Clock): void {
  need(m.tier === 0 && virtualTokens > 0n, "BadArgs");
  m.tier = 1;
  m.gradPriceQ64 = (virtualSol << 64n) / virtualTokens;
  m.bandAnchorQ64 = m.gradPriceQ64;
  m.bandAnchorSlot = clock.slot;
  m.reduceOnly = m.adlMode || m.reduceOnly;
}
/** `warmup_price`. */
export const warmupPrice = (m: Market): bigint => (m.gradPriceQ64 > 0n ? m.gradPriceQ64 : m.bandAnchorQ64);

// ---- atomicity ---------------------------------------------------------------------------------------------------
/** Runs `fn` on copies and writes them back only if it returns, so a thrown EngineError leaves the inputs untouched (a reverted transaction). */
function atomic<T extends object[], R>(ents: [...T], fn: (c: [...T]) => R): R {
  const copies = ents.map((e) => structuredClone(e)) as [...T];
  const r = fn(copies);
  ents.forEach((e, i) => { for (const k of Object.keys(e)) if (!(k in (copies[i] as object))) delete (e as Record<string, unknown>)[k]; Object.assign(e, copies[i]); }); // a key the function deleted (an optional field) is deleted on the original too
  return r;
}

// ---- pricing -----------------------------------------------------------------------------------------------------
const clampBand = (price: bigint, anchor: bigint): bigint => {
  const lo = (anchor * (BPS - BAND_BPS)) / BPS, hi = (anchor * (BPS + BAND_BPS)) / BPS;
  return price < lo ? lo : price > hi ? hi : price;
};
/** `mark_price`: TWAP clamped to +-15% of the band anchor; the anchor catches up over every elapsed window (at most 64). Returns [mark, wasClamped]. */
export function markPrice(m: Market, view: PriceView, slot: bigint): [bigint, boolean] {
  const twap = view.twap;
  const elapsed = (slot > m.bandAnchorSlot ? slot - m.bandAnchorSlot : 0n) / TWAP_WINDOW_SLOTS;
  let anchor = m.bandAnchorQ64;
  const n = elapsed < 64n ? elapsed : 64n;
  for (let i = 1n; i < n; i++) anchor = clampBand(twap, anchor);
  const mark = clampBand(twap, anchor);
  if (elapsed > 0n) { m.bandAnchorQ64 = mark; m.bandAnchorSlot += elapsed * TWAP_WINDOW_SLOTS; }
  return [mark, mark !== twap];
}
/** `execution_price`: worst of mark and spot for the trader, opening or closing. */
export const executionPrice = (mark: bigint, spot: bigint, isLong: boolean, opening: boolean): bigint =>
  isLong === opening ? (mark > spot ? mark : spot) : (mark < spot ? mark : spot);

/** `pnl`: quanto PnL in USDC, notional x (mark / entry - 1), truncating toward zero like i128. */
export function pnl(p: Position, mark: bigint): bigint {
  if (p.sizeUsd === 0n) return 0n;
  const change = ((mark - p.entryPriceQ64) * p.sizeUsd) / p.entryPriceQ64;
  return p.side === SIDE_LONG ? change : -change;
}
/** `funding_owed` (positive: the position pays). */
export const fundingOwed = (p: Position, index: bigint): bigint => fundingOwedMath(p.side, p.sizeUsd, p.fundingSnapshot, index);
const risk = (v: Vault) => ({ solUsdE6: v.solUsdE6, solUsdTs: v.solUsdTs, tier0CapBps: v.tier0CapBps, skewCapBps: v.skewCapBps });
/** `oi_cap`; throws StaleSolPrice like the program. */
export function marketOiCap(m: Market, v: Vault, solReserve: bigint, now: bigint, capMult: bigint = 1n, capUsd?: bigint): bigint {
  const c = baseCap(m, v, solReserve, now, capUsd);
  need(c !== null, "StaleSolPrice");
  return (c as bigint) * capMult; // capMult is the devnet-only PAPER_CAP_MULT test knob (1 = the program's rule)
}
/** The unscaled per-side cap: `oi_cap`, or the view's own `capUsd` (no SOL price involved) lowered by `oiCapOverride` the same way. */
function baseCap(m: Market, v: Vault, solReserve: bigint, now: bigint, capUsd?: bigint): bigint | null {
  if (capUsd === undefined) return oiCap(risk(v), solReserve, m.oiCapOverride, Number(now));
  return m.oiCapOverride > 0n && m.oiCapOverride < capUsd ? m.oiCapOverride : capUsd;
}
/** Effective max leverage: the tier's, lowered by the view's `maxLeverage` when it has one (never raised, never below 1). */
export function effectiveMaxLeverage(tier: number, view?: { maxLeverage?: bigint; risk?: { maxLeverage: bigint } }): bigint {
  const t = tierParams(tier).maxLeverage, v = view?.maxLeverage;
  let eff = v !== undefined && v >= 1n && v < t ? v : t;
  const r = view?.risk?.maxLeverage; // the overlay lowers it further, never raises it
  if (r !== undefined && r >= 1n && r < eff) eff = r;
  return eff;
}
/** The overlay's share of a cap (floor); the cap itself without an overlay. Applied to opens, increases, quotes and room, never to funding. */
export const riskScaleCap = (cap: bigint, view?: { risk?: { capBps: bigint } }): bigint => (view?.risk && view.risk.capBps < BPS ? (cap * view.risk.capBps) / BPS : cap);
/** Open fee in bps for this market and view: the tier's plus the overlay's surcharge. */
export const openFeeBps = (tier: number, view?: { risk?: { feeSurchargeBps: bigint } }): bigint => tierParams(tier).feeBps + (view?.risk?.feeSurchargeBps ?? 0n);
/** Maintenance (bps) a position gets when opened or increased under `view`: its current one (or the tier's), raised to the overlay's floor. */
export const maintenanceFor = (tier: number, current: bigint | undefined, view?: { risk?: { maintenanceFloorBps: bigint } }): bigint => {
  const base = current ?? tierParams(tier).maintenanceBps, f = view?.risk?.maintenanceFloorBps;
  return f !== undefined && f > base ? f : base;
};
/** A position's maintenance in bps of size: the one it was opened under, else the tier's. */
export const positionMaintenanceBps = (pos: Position, tier: number): bigint => pos.maintenanceBps ?? tierParams(tier).maintenanceBps;
/**
 * The funding rate per hour (FUNDING_SCALE units, positive: longs pay) for the market's skew: `BASE x skew / cap`, times the overlay's funding multiplier,
 * clamped to the level's per-hour cap. The cap is the UNSCALED one (the overlay's capBps does not enter), so the multiplier is the whole effect. Without
 * `risk` it is the program's rule exactly. The LP vault is the counterparty of the net skew: longs pay `rate x oiLong`, shorts receive `rate x oiShort`
 * and the vault receives the difference, so every unit paid is received by someone (traders settle through the vault balance).
 */
export function fundingRate(m: Market, v: Vault, solReserve: bigint, now: bigint, capMult: bigint = 1n, capUsd?: bigint, risk?: { fundingMult?: bigint; fundingMaxPerHour?: bigint }): bigint {
  let cap = (baseCap(m, v, solReserve, now, capUsd) ?? 0n) * capMult;
  const big = m.oiLong > m.oiShort ? m.oiLong : m.oiShort;
  if (big > cap) cap = big;
  if (cap < 1n) cap = 1n;
  const mult = risk?.fundingMult !== undefined && risk.fundingMult > 1n ? risk.fundingMult : 1n;
  const max = risk?.fundingMaxPerHour !== undefined && risk.fundingMaxPerHour > FUNDING_MAX_PER_HOUR ? risk.fundingMaxPerHour : FUNDING_MAX_PER_HOUR;
  let rate = (FUNDING_BASE_PER_HOUR * mult * (m.oiLong - m.oiShort)) / cap;
  if (rate > max) rate = max;
  if (rate < -max) rate = -max;
  return rate;
}
/**
 * `accrue_funding`. A stale SOL price falls back to the larger side so funding stays bounded. PAPER: `risk` (the overlay) multiplies the rate and raises
 * its cap while the level holds; the whole interval since the last accrual is charged at the rate of the level at THIS accrual (the crank runs every
 * few seconds, so the error is one crank interval at most).
 */
export function accrueFunding(m: Market, v: Vault, solReserve: bigint, now: bigint, capMult: bigint = 1n, capUsd?: bigint, risk?: RiskOverride): void {
  const dt = now - m.lastFundingTs;
  if (dt <= 0n) return;
  const rate = fundingRate(m, v, solReserve, now, capMult, capUsd, risk);
  m.fundingIndex += (rate * dt) / 3_600n;
  m.lastFundingTs = now;
}

// ---- vault accounting --------------------------------------------------------------------------------------------
/** `lp_assets`: balance minus trader collateral and reserved fees/insurance (saturating). */
export function lpAssets(v: Vault): bigint {
  const a = v.balance - v.traderCollateral;
  const b = a > 0n ? a - v.reserved : 0n;
  return b > 0n ? b : 0n;
}
/** `shares_for` (rounds down; refuses shares with no assets behind them). */
export function sharesFor(totalShares: bigint, assets: bigint, amount: bigint): bigint {
  need(totalShares === 0n || assets > 0n, "VaultHasNoAssets");
  const shares = (amount * (totalShares + VIRTUAL_SHARES)) / (assets + VIRTUAL_ASSETS);
  need(shares > 0n, "ZeroAmount");
  return shares;
}
/** `assets_for_shares` (rounds down). */
export const assetsForShares = (shares: bigint, assets: bigint, totalShares: bigint): bigint => (shares * (assets + VIRTUAL_ASSETS)) / (totalShares + VIRTUAL_SHARES);
/** USDC (6 dp) that 1e9 shares are worth at current LP assets: 1.000000 when the vault has not gained or lost (the first deposit mints 1,000 shares per base unit). */
export const sharePrice = (v: Vault): bigint => assetsForShares(1_000_000_000n, lpAssets(v), v.totalShares);

/** `pay_from_vault`: the vault can only pay what it holds. */
function pay(v: Vault, amount: bigint) {
  if (amount === 0n) return;
  need(v.balance >= amount, "VaultBalance", "vault cannot cover the payout");
  v.balance -= amount;
}

/** `split_creator_fee` (ringside_launch): early 20% floored, the rest locked. */
const splitCreatorFee = (fee: bigint): [bigint, bigint] => { const early = (fee * 2_000n) / BPS; return [early, fee - early]; };

/**
 * `distribute_fee`: 60% stays with LPs; protocol 20% (half of it to the keeper); creator 10% (20/80 early/locked);
 * insurance 10%. Integer divisions as in the program, so LPs also keep the rounding dust.
 */
export function distributeFee(v: Vault, m: Market, fee: bigint, o: { creatorFeesToLp?: boolean } = {}): void {
  const protocol = (fee * 20n) / 100n;
  const keeper = protocol / 2n;
  const creator = fee / 10n;
  const insurance = fee / 10n;
  // PAPER: the default books the creator share into `reserved` and nothing ever pays it out (note 5). A market with no creator (an external
  // pool) opts in explicitly with `creatorFeesToLp`: the share is not reserved or accrued, so it stays in the vault's LP assets.
  const toLp = o.creatorFeesToLp === true;
  const [early, locked] = toLp ? [0n, 0n] : splitCreatorFee(creator);
  v.protocolFees += protocol - keeper;
  m.creatorFees += early;
  m.creatorFeesLocked += locked;
  m.insurance += insurance;
  v.reserved += protocol - keeper + (toLp ? 0n : creator) + insurance;
  pay(v, keeper);
  v.keeperPaid += keeper;
  const l = m.ledger;
  l.feesTotal += fee; l.feesProtocol += protocol - keeper; l.feesKeeper += keeper; l.feesCreator += toLp ? 0n : creator; l.feesInsurance += insurance;
  l.feesLp += fee - protocol - (toLp ? 0n : creator) - insurance;
}

/** `cover_with_insurance`: the market's insurance is spent against its net trader profit after every settlement. */
export function coverWithInsurance(v: Vault, m: Market): void {
  if (m.traderNetPnl <= 0n || m.insurance === 0n) return;
  const spend = m.insurance < m.traderNetPnl ? m.insurance : m.traderNetPnl;
  m.insurance -= spend;
  v.reserved -= spend;
  m.traderNetPnl -= spend;
  m.ledger.insuranceSpent += spend;
}

/** `check_budget`: past the budget the market goes reduce-only and into ADL; ADL clears under 80% of the budget (reduce-only stays). */
export function checkBudget(m: Market, lpValue: bigint, adlClearBps: bigint = ADL_CLEAR_BPS): void {
  const budget = (lpValue * tierParams(m.tier).budgetBps) / BPS;
  if (m.traderNetPnl > budget) {
    m.reduceOnly = true;
    if (!m.adlMode) m.adlMode = true;
  } else if (m.adlMode && m.traderNetPnl * BPS <= budget * adlClearBps) {
    m.adlMode = false;
  }
}
/** The market's budget in USDC (`check_budget`'s `budget`). */
export const marketBudget = (m: Market, lpValue: bigint): bigint => (lpValue * tierParams(m.tier).budgetBps) / BPS;

/** `profit_ratio`: PnL net of funding per unit of collateral (x1e6), the ADL ordering key. */
export const profitRatio = (p: Position, mark: bigint, fundingIndex: bigint): bigint =>
  ((pnl(p, mark) - fundingOwed(p, fundingIndex)) * 1_000_000n) / (p.collateral > 1n ? p.collateral : 1n);

/** `settle_close`: [payout to the trader, realised PnL net of funding floored at -collateral]; the fee comes out of the payout. */
export function settleClose(p: Position, m: Market, mark: bigint, fee: bigint): [bigint, bigint] {
  const gross = pnl(p, mark) - fundingOwed(p, m.fundingIndex);
  const realized = gross > -p.collateral ? gross : -p.collateral;
  const eq = p.collateral + realized - fee;
  return [eq > 0n ? eq : 0n, realized];
}
const resetPosition = (p: Position) => { p.sizeUsd = 0n; p.collateral = 0n; p.entryPriceQ64 = 0n; p.fundingSnapshot = 0n; delete p.maintenanceBps; };

// ---- trading -----------------------------------------------------------------------------------------------------
export interface Fill {
  status: "filled";
  kind: "open" | "increase" | "reduce" | "close" | "liquidation" | "adl" | "void";
  mark: bigint; /** price the fill happened at (worst-of for orders, the mark for liquidation / ADL) */ px: bigint;
  /** Fee charged (0 for ADL and liquidation). */ fee: bigint;
  /** Paper USDC credited to the trader's cash. */ payout: bigint;
  /** Realised PnL net of funding, floored at the collateral. */ realized: bigint;
  /** Collateral that left the position (the whole collateral on a close). */ collateralReleased: bigint;
  /** Notional that was opened (increase) or closed. */ sizeUsd: bigint;
  /** Funding realised into collateral by an increase (positive: the trader paid). */ fundingRealized: bigint;
  /** PAPER: on a "void" fill, the fees and funding given back on top of the margin (taken from the LP vault's assets). */ refunded?: bigint;
  /** PAPER: "lp_cap" on an ADL fill caused by the LP exposure cap (absent: every other fill, incl. the loss-budget ADL). */ adlReason?: "lp_cap";
}
export interface Rejected { status: "rejected"; reason: typeof REJECT_PRICE | typeof REJECT_WARMUP; mark: bigint; px: bigint }
export type FillResult = Fill | Rejected;

export interface OrderCtx { vault: Vault; market: Market; pos: Position; view: PriceView; clock: Clock; /** the curve's `complete` flag (ignored at tier >= 1) */ curveComplete?: boolean; /** PAPER_CAP_MULT (default 1) */ capMult?: bigint;
  /** PAPER: this market has no creator (an external pool), so the creator fee share goes to the LP vault (see `distributeFee`). Default false. */ creatorFeesToLp?: boolean }
const within = (opening: boolean, isLong: boolean, px: bigint, acceptable: bigint) => (opening === isLong ? px <= acceptable : px >= acceptable);

/** Accrues funding and returns the mark, as the start of `execute_order` / `liquidate` do. */
export function crankMarket(vault: Vault, market: Market, view: PriceView, clock: Clock, capMult: bigint = 1n): { mark: bigint; clamped: boolean } {
  return atomic([market], ([m]) => {
    accrueFunding(m, vault, view.solReserve, clock.ts, capMult, view.capUsd, view.risk);
    const [mark, clamped] = markPrice(m, view, clock.slot);
    return { mark, clamped };
  });
}

/**
 * `request_order` + `execute_order`, increase kind (open or add), as one step. The caller must already have checked and
 * debited `collateral` from the trader's paper cash; a `rejected` result means nothing was taken (refund). Throws
 * EngineError for the program's `require!` failures (Paused, ReduceOnly, Leverage, OiCap, AccountCap, SkewCap ...).
 */
export function increasePosition(ctx: OrderCtx, o: { side: Side; collateral: bigint; sizeUsd: bigint; acceptablePriceQ64: bigint }): FillResult {
  need(o.side === SIDE_LONG || o.side === SIDE_SHORT, "BadArgs");
  need(o.acceptablePriceQ64 > 0n, "AcceptablePriceRequired");
  need(!ctx.vault.paused, "Paused");
  need(o.sizeUsd > 0n && o.collateral > 0n, "ZeroAmount");
  need(!ctx.market.reduceOnly, "ReduceOnly");
  need(ctx.market.lpCapSide !== o.side, "LpCap", "the LP's exposure on this market is over its limit: this side can only reduce");
  need(ctx.pos.side === o.side && ctx.pos.owner !== "", "BadArgs", "side must match the position");
  return atomic([ctx.vault, ctx.market, ctx.pos], ([vault, market, pos]) => {
    const { view, clock } = ctx;
    const lpValue = lpAssets(vault); // execute_order reads it before touching anything
    accrueFunding(market, vault, view.solReserve, clock.ts, ctx.capMult, view.capUsd, view.risk);
    const [mark, clamped] = markPrice(market, view, clock.slot);
    const tp = tierParams(market.tier);
    const isLong = o.side === SIDE_LONG;
    const px = executionPrice(mark, view.spot, isLong, true);
    if (!within(true, isLong, px, o.acceptablePriceQ64)) return { status: "rejected", reason: REJECT_PRICE, mark, px } as Rejected;
    if (view.warming) return { status: "rejected", reason: REJECT_WARMUP, mark, px } as Rejected;
    need(!market.reduceOnly && !clamped && (market.tier >= 1 || !ctx.curveComplete), "ReduceOnly");
    const fee = mulBps(o.sizeUsd, openFeeBps(market.tier, view)); // PAPER overlay: + the volatility surcharge (view.risk); closes never pay it
    const surcharge = view.risk && view.risk.feeSurchargeBps > 0n ? fee - mulBps(o.sizeUsd, tp.feeBps) : 0n;
    // Escrow, as request_order does.
    vault.balance += o.collateral;
    vault.traderCollateral += o.collateral;
    let fundingRealized = 0n;
    if (pos.sizeUsd > 0n) {
      const owed = fundingOwed(pos, market.fundingIndex);
      need(pos.collateral - owed >= 0n && vault.traderCollateral - owed >= 0n, "Insolvent");
      pos.collateral -= owed;
      vault.traderCollateral -= owed;
      market.ledger.fundingOnIncrease += owed;
      fundingRealized = owed;
    }
    need(pos.collateral + o.collateral >= fee, "Insolvent", "fee exceeds the collateral");
    const newCollateral = pos.collateral + o.collateral - fee;
    const newSize = pos.sizeUsd + o.sizeUsd;
    need(newCollateral * effectiveMaxLeverage(market.tier, view) >= newSize, "Leverage");
    const cap = riskScaleCap(marketOiCap(market, vault, view.solReserve, clock.ts, ctx.capMult, view.capUsd), view);
    const sideOi = isLong ? market.oiLong : market.oiShort;
    need(sideOi + o.sizeUsd <= cap * GROSS_CAP_MULT, "OiCap");
    need(newSize * BPS <= cap * MAX_ACCOUNT_SHARE_BPS, "AccountCap");
    const net = market.oiLong - market.oiShort + (isLong ? o.sizeUsd : -o.sizeUsd);
    need((net < 0n ? -net : net) * BPS <= cap * BigInt(vault.skewCapBps), "SkewCap");
    const opening = pos.sizeUsd === 0n;
    pos.entryPriceQ64 = opening ? px : (newSize << 64n) / (((pos.sizeUsd << 64n) / pos.entryPriceQ64) + ((o.sizeUsd << 64n) / px));
    pos.sizeUsd = newSize;
    pos.collateral = newCollateral;
    pos.fundingSnapshot = market.fundingIndex;
    pos.openedSlot = clock.slot;
    if (view.risk) { const mb = maintenanceFor(market.tier, pos.maintenanceBps, view); if (mb > tp.maintenanceBps) pos.maintenanceBps = mb; } // new and increased positions only
    if (isLong) market.oiLong += o.sizeUsd; else market.oiShort += o.sizeUsd;
    vault.traderCollateral -= fee;
    distributeFee(vault, market, fee, { creatorFeesToLp: ctx.creatorFeesToLp });
    if (surcharge > 0n) market.ledger.feesSurcharge = (market.ledger.feesSurcharge ?? 0n) + surcharge;
    market.ledger.opens += 1;
    market.ledger.volumeOpened += o.sizeUsd;
    coverWithInsurance(vault, market);
    checkBudget(market, lpValue, ctx.view.risk?.adlClearBps);
    return { status: "filled", kind: opening ? "open" : "increase", mark, px, fee, payout: 0n, realized: 0n, collateralReleased: 0n, sizeUsd: o.sizeUsd, fundingRealized } as Fill;
  });
}

/** `request_order` + `execute_order`, close kind (full close). Allowed while paused, reduce-only and in ADL, like the program. */
export function closePosition(ctx: OrderCtx, o: { acceptablePriceQ64: bigint }): FillResult {
  need(o.acceptablePriceQ64 > 0n, "AcceptablePriceRequired");
  need(ctx.pos.sizeUsd > 0n, "NoPosition");
  return atomic([ctx.vault, ctx.market, ctx.pos], ([vault, market, pos]) => {
    const { view, clock } = ctx;
    const lpValue = lpAssets(vault);
    accrueFunding(market, vault, view.solReserve, clock.ts, ctx.capMult, view.capUsd, view.risk);
    const [mark] = markPrice(market, view, clock.slot);
    const tp = tierParams(market.tier);
    const isLong = pos.side === SIDE_LONG;
    const px = executionPrice(mark, view.spot, isLong, false);
    if (!within(false, isLong, px, o.acceptablePriceQ64)) return { status: "rejected", reason: REJECT_PRICE, mark, px } as Rejected;
    const fee = mulBps(pos.sizeUsd, tp.feeBps);
    const size = pos.sizeUsd, collateral = pos.collateral;
    const funding = fundingOwed(pos, market.fundingIndex);
    const gross = pnl(pos, px) - funding;
    const [payout, realized] = settleClose(pos, market, px, fee);
    vault.traderCollateral -= pos.collateral;
    market.traderNetPnl += realized;
    if (isLong) market.oiLong -= pos.sizeUsd; else market.oiShort -= pos.sizeUsd;
    const taken = collateral + realized; // >= 0: realised is floored at -collateral
    distributeFee(vault, market, fee < taken ? fee : taken, { creatorFeesToLp: ctx.creatorFeesToLp });
    pay(vault, payout);
    const l = market.ledger;
    l.traderRealized += realized; l.fundingSettled += funding; l.closes += 1; l.volumeClosed += size;
    if (gross < -collateral) l.badDebt += -gross - collateral;
    resetPosition(pos);
    coverWithInsurance(vault, market);
    checkBudget(market, lpValue, ctx.view.risk?.adlClearBps);
    return { status: "filled", kind: "close", mark, px, fee, payout, realized, collateralReleased: collateral, sizeUsd: size, fundingRealized: 0n } as Fill;
  });
}

/**
 * PAPER EXTENSION: VOIDS a position when its market is DELISTED for having no liquidity (the pool drained, broke or died, docs/delisting.md). A dead pool has
 * no price anyone can trust, so nothing is settled at one: the position is closed with EXACTLY ZERO PnL. The trader gets back everything they put into it
 * (`basis`: the margin plus the open fees and any funding they paid on it), at no price, no band, no fee and no funding charge; whatever price the pool showed
 * (a rug's last print, a frozen price) decides nothing.
 *
 * The margin comes out of `traderCollateral` as always. The extra (`basis - collateral`: the fees and funding paid on this position) is given back by reversing
 * `distributeFee`: the protocol and insurance shares leave their buckets (capped at what is there), the rest comes out of the LP vault's own assets (never more
 * than it has, so a refund that cannot be covered is cut and PnL is then slightly negative). The keeper's tenth was paid to a sink and is the only part the LPs
 * lose beyond their own fee income. No trading result moves: `traderNetPnl`, `traderRealized`, bad debt and the loss budget are untouched, so the LP vault is
 * never charged a trader's gain or credited a trader's loss. A trader whose funding was a credit (basis under the margin) is paid the basis, so PnL is still zero.
 * Never throws for a healthy state, so the crank can always clear a delisted market.
 */
export function voidPosition(ctx: { vault: Vault; market: Market; pos: Position; clock: Clock; /** as in `OrderCtx`: the creator share of fees went to the LP vault (an external pool), so there is none to reverse */ creatorFeesToLp?: boolean }, basis: bigint): Fill {
  need(basis >= 0n, "BadArgs", "basis cannot be negative");
  need(ctx.pos.sizeUsd > 0n, "NoPosition");
  return atomic([ctx.vault, ctx.market, ctx.pos], ([vault, market, pos]) => {
    const isLong = pos.side === SIDE_LONG;
    const size = pos.sizeUsd, collateral = pos.collateral, entry = pos.entryPriceQ64;
    const want = basis > collateral ? basis - collateral : 0n;
    // reverse distributeFee's protocol (minus the keeper's half, already gone) and insurance shares, then the rest comes out of LP assets
    const protocol = (want * 20n) / 100n;
    const pBack = protocol - protocol / 2n < vault.protocolFees ? protocol - protocol / 2n : vault.protocolFees;
    const iBack = want / 10n < market.insurance ? want / 10n : market.insurance;
    vault.protocolFees -= pBack; market.insurance -= iBack; vault.reserved -= pBack + iBack;
    if (ctx.creatorFeesToLp !== true) { // a launch token: the creator's tenth was reserved (early and locked parts), take it back too
      const [early, locked] = splitCreatorFee(want / 10n);
      const e = early < market.creatorFees ? early : market.creatorFees, k = locked < market.creatorFeesLocked ? locked : market.creatorFeesLocked;
      market.creatorFees -= e; market.creatorFeesLocked -= k; vault.reserved -= e + k;
    }
    const room = lpAssets(vault);
    const refunded = want < room ? want : room;
    const payout = (basis > collateral ? collateral + refunded : basis);
    vault.traderCollateral -= collateral;
    pay(vault, payout);
    if (isLong) market.oiLong -= size; else market.oiShort -= size;
    const l = market.ledger;
    l.voids = (l.voids ?? 0) + 1; l.voidRefunds = (l.voidRefunds ?? 0n) + refunded;
    resetPosition(pos);
    return { status: "filled", kind: "void", mark: entry, px: entry, fee: 0n, payout, realized: 0n, collateralReleased: collateral, sizeUsd: size, fundingRealized: 0n, refunded } as Fill;
  });
}

/**
 * Partial reduce (PAPER EXTENSION, see header note 4). `reduceUsd >= size` is a full close. Funding is realised into the
 * collateral first (as an increase does), then PnL, collateral, fee and OI are taken pro rata at the worst-of price.
 */
export function reducePosition(ctx: OrderCtx, o: { sizeUsd: bigint; acceptablePriceQ64: bigint }): FillResult {
  need(o.sizeUsd > 0n, "ZeroAmount");
  need(ctx.pos.sizeUsd > 0n, "NoPosition");
  if (o.sizeUsd >= ctx.pos.sizeUsd) return closePosition(ctx, o);
  need(o.acceptablePriceQ64 > 0n, "AcceptablePriceRequired");
  return atomic([ctx.vault, ctx.market, ctx.pos], ([vault, market, pos]) => {
    const { view, clock } = ctx;
    const lpValue = lpAssets(vault);
    accrueFunding(market, vault, view.solReserve, clock.ts, ctx.capMult, view.capUsd, view.risk);
    const [mark] = markPrice(market, view, clock.slot);
    const tp = tierParams(market.tier);
    const isLong = pos.side === SIDE_LONG;
    const px = executionPrice(mark, view.spot, isLong, false);
    if (!within(false, isLong, px, o.acceptablePriceQ64)) return { status: "rejected", reason: REJECT_PRICE, mark, px } as Rejected;
    const owed = fundingOwed(pos, market.fundingIndex);
    need(pos.collateral - owed >= 0n && vault.traderCollateral - owed >= 0n, "Insolvent", "close the position in full");
    pos.collateral -= owed;
    vault.traderCollateral -= owed;
    pos.fundingSnapshot = market.fundingIndex;
    market.ledger.fundingOnIncrease += owed;
    const r = o.sizeUsd;
    const colR = (pos.collateral * r) / pos.sizeUsd;
    const change = ((px - pos.entryPriceQ64) * r) / pos.entryPriceQ64;
    const gross = isLong ? change : -change;
    const realized = gross > -colR ? gross : -colR;
    const fee = mulBps(r, tp.feeBps);
    const taken = colR + realized;
    const payout = taken - fee > 0n ? taken - fee : 0n;
    vault.traderCollateral -= colR;
    market.traderNetPnl += realized;
    if (isLong) market.oiLong -= r; else market.oiShort -= r;
    distributeFee(vault, market, fee < taken ? fee : taken, { creatorFeesToLp: ctx.creatorFeesToLp });
    pay(vault, payout);
    pos.collateral -= colR;
    pos.sizeUsd -= r;
    const l = market.ledger;
    l.traderRealized += realized; l.closes += 1; l.volumeClosed += r;
    if (gross < -colR) l.badDebt += -gross - colR;
    coverWithInsurance(vault, market);
    checkBudget(market, lpValue, ctx.view.risk?.adlClearBps);
    return { status: "filled", kind: "reduce", mark, px, fee, payout, realized, collateralReleased: colR, sizeUsd: r, fundingRealized: owed } as Fill;
  });
}

/** Margin state at `mark` with the market's current funding index: the `liquidate` test. */
export function health(pos: Position, market: Market, mark: bigint) {
  const equity = pos.collateral + pnl(pos, mark) - fundingOwed(pos, market.fundingIndex);
  const maintenance = mulBps(pos.sizeUsd, positionMaintenanceBps(pos, market.tier));
  return { equity, maintenance, liquidatable: pos.sizeUsd > 0n && equity < maintenance };
}
/** Price at which a position is liquidated (mark where equity == maintenance), as a Q64 price; null when it cannot be (size 0). Display helper, not in the program. */
export function liquidationPriceQ64(pos: Position, market: Market): bigint | null {
  if (pos.sizeUsd === 0n) return null;
  const m = mulBps(pos.sizeUsd, positionMaintenanceBps(pos, market.tier));
  // collateral - funding + side * size * (p/e - 1) = m  =>  p = e * (1 + side * (m - collateral + funding) / size)
  const slack = pos.collateral - fundingOwed(pos, market.fundingIndex) - m;
  const delta = (pos.entryPriceQ64 * slack) / pos.sizeUsd;
  const p = pos.side === SIDE_LONG ? pos.entryPriceQ64 - delta : pos.entryPriceQ64 + delta;
  return p > 0n ? p : 0n;
}

/** `liquidate`: at the mark (not worst-of). Throws Healthy when the position is above maintenance. */
export function liquidate(ctx: OrderCtx): Fill {
  need(ctx.pos.sizeUsd > 0n, "NoPosition");
  return atomic([ctx.vault, ctx.market, ctx.pos], ([vault, market, pos]) => {
    const { view, clock } = ctx;
    const lpValue = lpAssets(vault);
    accrueFunding(market, vault, view.solReserve, clock.ts, ctx.capMult, view.capUsd, view.risk);
    const [mark] = markPrice(market, view, clock.slot);
    const h = health(pos, market, mark);
    need(h.equity < h.maintenance, "Healthy");
    const equityLeft = h.equity > 0n ? h.equity : 0n;
    let reward = mulBps(pos.sizeUsd, LIQ_REWARD_BPS);
    if (reward > LIQ_REWARD_MAX) reward = LIQ_REWARD_MAX;
    if (reward > equityLeft) reward = equityLeft;
    const toInsurance = equityLeft - reward;
    const size = pos.sizeUsd, collateral = pos.collateral;
    vault.traderCollateral -= collateral;
    const realized = equityLeft - collateral;
    market.traderNetPnl += realized;
    market.insurance += toInsurance;
    vault.reserved += toInsurance;
    if (pos.side === SIDE_LONG) market.oiLong -= size; else market.oiShort -= size;
    pay(vault, reward);
    vault.keeperPaid += reward;
    const l = market.ledger;
    l.traderRealized += realized; l.liquidations += 1; l.volumeClosed += size; l.liqRewards += reward; l.liqToInsurance += toInsurance;
    const gross = pnl(pos, mark) - fundingOwed(pos, market.fundingIndex);
    if (gross < -collateral) l.badDebt += -gross - collateral;
    resetPosition(pos);
    coverWithInsurance(vault, market);
    checkBudget(market, lpValue, ctx.view.risk?.adlClearBps);
    return { status: "filled", kind: "liquidation", mark, px: mark, fee: 0n, payout: 0n, realized: -collateral, collateralReleased: collateral, sizeUsd: size, fundingRealized: 0n } as Fill;
  });
}

/** ADL candidates, most profitable first (profit ratio, then older position, then owner for a stable order). Only profitable positions. */
export function adlRanking(positions: Position[], market: Market, mark: bigint): Position[] {
  return positions
    .filter((p) => p.sizeUsd > 0n && pnl(p, mark) > 0n)
    .sort((a, b) => {
      const ra = profitRatio(a, mark, market.fundingIndex), rb = profitRatio(b, mark, market.fundingIndex);
      if (ra !== rb) return ra > rb ? -1 : 1;
      if (a.openedSlot !== b.openedSlot) return a.openedSlot < b.openedSlot ? -1 : 1;
      return a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : a.side - b.side;
    });
}

/**
 * `auto_deleverage` for one target: re-checks the budget first (a recovered market leaves ADL and nothing closes: returns
 * null), then closes the profitable target at the mark with no fee. `others` are the market's other positions: any with a
 * higher profit ratio makes the call fail with AdlWrongTarget (the program checks the positions the caller passes).
 */
export function autoDeleverage(ctx: OrderCtx, others: Position[] = []): Fill | null {
  need(ctx.market.adlMode || ctx.market.lpCapSide !== undefined, "NotAdl");
  const res = atomic([ctx.vault, ctx.market, ctx.pos], ([vault, market, pos]): Fill | null => {
    const { view, clock } = ctx;
    const lpValue = lpAssets(vault);
    coverWithInsurance(vault, market);
    checkBudget(market, lpValue, ctx.view.risk?.adlClearBps);
    // PAPER: ADL also runs for the crowded side of a market over its LP exposure cap (`checkLpCap`); the caller re-evaluates the cap between steps.
    const byCap = !market.adlMode && market.lpCapSide !== undefined && market.lpCapSide === pos.side;
    if (!market.adlMode && !byCap) return null;
    accrueFunding(market, vault, view.solReserve, clock.ts, ctx.capMult, view.capUsd, view.risk);
    const [mark] = markPrice(market, view, clock.slot);
    need(pos.sizeUsd > 0n && pnl(pos, mark) > 0n, "NotProfitable");
    const target = profitRatio(pos, mark, market.fundingIndex);
    for (const other of others) if (other.sizeUsd > 0n && profitRatio(other, mark, market.fundingIndex) > target) throw new EngineError("AdlWrongTarget");
    const size = pos.sizeUsd, collateral = pos.collateral;
    const funding = fundingOwed(pos, market.fundingIndex);
    const [payout, realized] = settleClose(pos, market, mark, 0n);
    vault.traderCollateral -= pos.collateral;
    market.traderNetPnl += realized;
    if (pos.side === SIDE_LONG) market.oiLong -= size; else market.oiShort -= size;
    pay(vault, payout);
    const l = market.ledger;
    l.traderRealized += realized; l.fundingSettled += funding; l.adls += 1; l.volumeClosed += size;
    if (byCap) l.lpCapAdls = (l.lpCapAdls ?? 0) + 1;
    resetPosition(pos);
    coverWithInsurance(vault, market);
    return { status: "filled", kind: "adl", mark, px: mark, fee: 0n, payout, realized, collateralReleased: collateral, sizeUsd: size, fundingRealized: 0n, ...(byCap ? { adlReason: "lp_cap" as const } : {}) };
  });
  return res;
}

// ---- LP exposure cap (PAPER) ---------------------------------------------------------------------------------------
/** Default share of the LP value one market's unrealised LP loss may reach, per risk level (bps): 8% at L0-L1, 5% at L2-L3. See volrisk.ts `lpCapFor`. */
export const LP_CAP_CLEAR_BPS = 8_000n;
/** Most ADL closes one crank pass makes for the cap (the next pass continues). */
export const LP_CAP_MAX_STEPS = 25;
/**
 * The LP's mark-to-market on one market from the open positions: what the traders would take out of the vault if they all closed at `mark`
 * (each position's PnL net of funding, a loser floored at its collateral), split by side. `lossUsd` > 0 means the LP is down (the traders are up).
 */
export function lpExposure(positions: Position[], market: Market, mark: bigint): { lossUsd: bigint; gainLong: bigint; gainShort: bigint } {
  let gl = 0n, gs = 0n;
  for (const p of positions) {
    if (p.sizeUsd === 0n) continue;
    let u = pnl(p, mark) - fundingOwed(p, market.fundingIndex);
    if (u < -p.collateral) u = -p.collateral;
    if (p.side === SIDE_LONG) gl += u; else gs += u;
  }
  return { lossUsd: gl + gs, gainLong: gl, gainShort: gs };
}
/**
 * The cap check, run by the crank (and the backtest) before ADL. Trips when `lossUsd * 10000 > lpValue * capBps`: the crowded side (the side whose positions
 * hold the larger unrealised gain) becomes reduce-only (`market.lpCapSide`: opens and increases refused with LpCap; closes, reduces, liquidations and the
 * other side are never blocked) and its most profitable positions are open to `autoDeleverage`. Clears when the loss is back under `clearBps` of the limit
 * (80%), like the budget's ADL. `view.lpCap` absent: untouched (and a stale `lpCapSide` is cleared). Returns whether it is tripped now.
 */
export function checkLpCap(market: Market, positions: Position[], mark: bigint, lpValue: bigint, cap?: LpCap): boolean {
  if (!cap || cap.capBps <= 0n) { delete market.lpCapSide; return false; }
  const ex = lpExposure(positions, market, mark);
  const limit = lpValue * cap.capBps;
  if (ex.lossUsd * BPS > limit) {
    if (market.lpCapSide === undefined) market.ledger.lpCapTrips = (market.ledger.lpCapTrips ?? 0) + 1;
    market.lpCapSide = ex.gainLong >= ex.gainShort ? SIDE_LONG : SIDE_SHORT;
  } else if (market.lpCapSide !== undefined && ex.lossUsd * BPS * BPS <= limit * cap.clearBps) {
    delete market.lpCapSide;
  }
  return market.lpCapSide !== undefined;
}

// ---- LP ----------------------------------------------------------------------------------------------------------
/** `deposit_liquidity`. The caller debits `amount` from the LP's paper cash. Returns the shares minted. */
export function lpDeposit(vault: Vault, lp: LpAccount, amount: bigint): bigint {
  need(!vault.paused, "Paused");
  need(amount > 0n, "ZeroAmount");
  return atomic([vault, lp], ([v, a]) => {
    const shares = sharesFor(v.totalShares, lpAssets(v), amount);
    v.balance += amount;
    v.totalShares += shares;
    a.shares += shares;
    return shares;
  });
}

/** `request_withdrawal`: moves shares into the request, restarts the 24 h delay and records the share price. */
export function requestWithdrawal(vault: Vault, lp: LpAccount, req: Withdrawal, now: bigint, shares: bigint): void {
  need(shares > 0n && shares <= lp.shares, "ZeroAmount");
  atomic([lp, req], ([a, r]) => {
    const assets = lpAssets(vault), total = vault.totalShares;
    a.shares -= shares;
    const since = r.shares === 0n ? r.cancelTs : now > r.unlockTs + WITHDRAWAL_WINDOW_SECONDS ? r.unlockTs + WITHDRAWAL_WINDOW_SECONDS : null;
    if (since !== null) need(now >= since + WITHDRAWAL_RECANCEL_COOLDOWN, "WithdrawalCooldown");
    r.shares += shares;
    r.unlockTs = now + WITHDRAW_DELAY_SECONDS;
    r.requestAssets = assets;
    r.requestTotalShares = total;
  });
}
/** `cancel_withdrawal`: the shares go back to the LP; the request remembers when, so the next request waits out the cooldown. */
export function cancelWithdrawal(lp: LpAccount, req: Withdrawal, now: bigint): void {
  need(req.shares > 0n, "ZeroAmount");
  lp.shares += req.shares;
  req.shares = 0n;
  req.cancelTs = now;
}
export type WithdrawalStatus = "none" | "locked" | "claimable" | "expired";
export function withdrawalStatus(req: Withdrawal | null, now: bigint): WithdrawalStatus {
  if (!req || req.shares === 0n) return "none";
  return now < req.unlockTs ? "locked" : now <= req.unlockTs + WITHDRAWAL_WINDOW_SECONDS ? "claimable" : "expired";
}
/** `withdraw_liquidity`: pays the LOWER of the value at request and now, from unlock for 24 h. Returns USDC to credit; burns the shares. The caller deletes the request. */
export function completeWithdrawal(vault: Vault, req: Withdrawal, now: bigint): bigint {
  need(now >= req.unlockTs, "WithdrawalLocked");
  need(now <= req.unlockTs + WITHDRAWAL_WINDOW_SECONDS, "WithdrawalExpired");
  need(req.shares > 0n, "ZeroAmount");
  return atomic([vault], ([v]) => {
    let amount = assetsForShares(req.shares, lpAssets(v), v.totalShares);
    if (req.requestTotalShares > 0n) {
      const then = assetsForShares(req.shares, req.requestAssets, req.requestTotalShares);
      if (then < amount) amount = then;
    }
    v.totalShares -= req.shares;
    pay(v, amount);
    return amount;
  });
}

// ---- views for the API -------------------------------------------------------------------------------------------
export interface Quote {
  mark: bigint; spot: bigint; clamped: boolean; warming: boolean;
  fill: { openLong: bigint; openShort: bigint; closeLong: bigint; closeShort: bigint };
  cap: bigint | null; sideCap: bigint | null; accountCap: bigint | null; skewCap: bigint | null;
  budget: bigint; budgetUsedBps: number; tier: number; reduceOnly: boolean; adlMode: boolean;
}
/** Read-only quote: runs mark_price on a copy so it never rolls the real anchor. */
export function quote(vault: Vault, market: Market, view: PriceView, clock: Clock, capMult: bigint = 1n): Quote {
  const m = structuredClone(market);
  const [mark, clamped] = markPrice(m, view, clock.slot);
  const c0 = baseCap(market, vault, view.solReserve, clock.ts, view.capUsd);
  const c = c0 === null ? null : riskScaleCap(c0 * capMult, view);
  const budget = marketBudget(market, lpAssets(vault));
  return {
    mark, spot: view.spot, clamped, warming: view.warming,
    fill: { openLong: executionPrice(mark, view.spot, true, true), openShort: executionPrice(mark, view.spot, false, true), closeLong: executionPrice(mark, view.spot, true, false), closeShort: executionPrice(mark, view.spot, false, false) },
    cap: c, sideCap: c === null ? null : c * GROSS_CAP_MULT, accountCap: c === null ? null : (c * MAX_ACCOUNT_SHARE_BPS) / BPS, skewCap: c === null ? null : (c * BigInt(vault.skewCapBps)) / BPS,
    budget, budgetUsedBps: budget > 0n ? Number((market.traderNetPnl * BPS) / budget) : market.traderNetPnl > 0n ? 99_999 : 0, tier: market.tier, reduceOnly: market.reduceOnly, adlMode: market.adlMode,
  };
}

/** Acceptable price for a bound given as slippage around a reference fill price (same rule as perps/order.ts `acceptablePrice`). */
export function acceptableFrom(side: Side, opening: boolean, referenceQ64: bigint, slippageBps: number): bigint {
  need(Number.isInteger(slippageBps) && slippageBps >= 0 && slippageBps <= 10_000 && referenceQ64 > 0n, "BadArgs");
  const cap = opening === (side === SIDE_LONG);
  const v = cap ? (referenceQ64 * (BPS + BigInt(slippageBps))) / BPS : (referenceQ64 * (BPS - BigInt(slippageBps))) / BPS;
  return v < 1n ? 1n : v;
}

/** JSON with bigints (stored in SQLite): bigint <-> "bi:123". */
export const toJson = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `bi:${x}` : x));
export const fromJson = <T>(s: string): T => JSON.parse(s, (_k, x) => (typeof x === "string" && /^bi:-?\d+$/.test(x) ? BigInt(x.slice(3)) : x)) as T;

// ---- room left -----------------------------------------------------------------------------------------------------
export type RoomLimit = "oi" | "account" | "skew" | "reduce_only" | "paused" | "warming" | "price" | "lp_cap";
export interface Room { maxSizeUsd: bigint; limit: RoomLimit }
/**
 * The largest size (USDC base units) `owner`'s position on `side` can grow by right now: the minimum of the three cap rooms that
 * `increasePosition` checks (side OI, the account's share, skew), with the binding one named (ties go to the check that runs first, so
 * `maxSizeUsd + 1` is refused with exactly this limit). 0 with the blocking reason while paused, reduce-only, clamped, warming or without a
 * fresh SOL price. Collateral and leverage are separate (the Leverage check) and not included. `posSizeUsd` is the account's current size on this side.
 */
export function openRoom(vault: Vault, market: Market, view: PriceView, clock: Clock, side: Side, posSizeUsd: bigint, o: { curveComplete?: boolean; capMult?: bigint } = {}): Room {
  const none = (limit: RoomLimit): Room => ({ maxSizeUsd: 0n, limit });
  if (vault.paused) return none("paused");
  if (market.reduceOnly) return none("reduce_only");
  if (market.lpCapSide === side) return none("lp_cap");
  const [, clamped] = markPrice(structuredClone(market), view, clock.slot);
  if (view.warming) return none("warming");
  if (clamped || (market.tier < 1 && o.curveComplete)) return none("reduce_only");
  const c0 = baseCap(market, vault, view.solReserve, clock.ts, view.capUsd);
  if (c0 === null) return none("price");
  const cap = riskScaleCap(c0 * (o.capMult ?? 1n), view);
  const isLong = side === SIDE_LONG;
  const net = market.oiLong - market.oiShort;
  const parts: [bigint, RoomLimit][] = [
    [cap * GROSS_CAP_MULT - (isLong ? market.oiLong : market.oiShort), "oi"],
    [(cap * MAX_ACCOUNT_SHARE_BPS) / BPS - posSizeUsd, "account"],
    [(cap * BigInt(vault.skewCapBps)) / BPS - (isLong ? net : -net), "skew"],
  ];
  let best = parts[0];
  for (const p of parts) if (p[0] < best[0]) best = p;
  return { maxSizeUsd: best[0] > 0n ? best[0] : 0n, limit: best[1] };
}
