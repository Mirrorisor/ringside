/**
 * Pure helpers for the PAPER perps screens (no DOM, no I/O). Prices are Q64 lamports per base unit as in engine.ts;
 * the preview mirrors engine.ts `increasePosition` (fee = size x tier fee, collateral net of fee, leverage check on the net,
 * entry = the worst-of fill) and `liquidationPriceQ64` (funding zero for a new position). Everything here is display only:
 * the server's engine is the authority and re-checks every order.
 */
import { BPS, mulBps } from "../perps/math.js";
import { paperTierParams as tierParams } from "./tiers.js";

export const Q64 = 1n << 64n;
export const USDC = 1_000_000n;
export const MAX_SLIPPAGE_BPS = 500, DEFAULT_SLIPPAGE_BPS = 100;
/** A Ringside token has 6 decimals (an external one passes its own) and a lamport is 1e-9 SOL, so SOL per whole token = (lamports per base unit) x 1e-3. */
const SOL_PER_Q64_UNIT = 1e-3;

/** Q64 price (decimal string or bigint) to SOL per token. Non-numeric input gives NaN. */
/**
 * The unit a market's Q64 prices are in: a token's decimals (the price is lamports per base unit, shown as SOL per token) or "usd" (a Hyperliquid
 * market: the Q64 is USD per coin already, so no scale applies). Every price helper below takes it where it used to take `decimals`.
 */
export type PriceUnit = number | "usd";
const unitScale = (u: PriceUnit): number => (u === "usd" ? 1 : u === 6 ? SOL_PER_Q64_UNIT : 10 ** (u - 9));
const unitOk = (u: PriceUnit): boolean => u === "usd" || (Number.isInteger(u) && u >= 0 && u <= 18);
/** "SOL per token" or "USD per coin", for labels. */
export const unitLabel = (u: PriceUnit): string => (u === "usd" ? "USD per coin" : "SOL per token");
export function q64ToSolPerToken(q: string | bigint | null | undefined, decimals: PriceUnit = 6): number {
  if (q === null || q === undefined) return NaN;
  if (!unitOk(decimals)) return NaN;
  // External markets can have other decimals: SOL per whole token = lamports per base unit x 10^decimals / 1e9. A usd unit has no scale.
  const scale = unitScale(decimals);
  try { return (Number(BigInt(q)) / Number(Q64)) * scale; } catch { return NaN; }
}
/** SOL per token to Q64 (floor). Throws on a non-positive or non-finite price. `decimals` is the token's (6 for a Ringside launch). */
export function solPerTokenToQ64(sol: number, decimals: PriceUnit = 6): bigint {
  if (!Number.isFinite(sol) || sol <= 0) throw new RangeError("price must be positive");
  if (!unitOk(decimals)) throw new RangeError("bad decimals");
  // Scale in two steps so the float never exceeds 2^53 before the bigint multiply.
  const perUnit = sol / unitScale(decimals);
  const mant = 1e12;
  return (BigInt(Math.round(perUnit * mant)) * Q64) / BigInt(mant);
}

/** "12.5" -> 12_500_000n; null when not a positive amount with at most 6 decimals. */
export function parseUsdc(s: string): bigint | null {
  const t = s.trim();
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(t)) return null;
  const [w, f = ""] = t.split(".");
  const v = BigInt(w) * USDC + BigInt(f.padEnd(6, "0"));
  return v > 0n ? v : null;
}
/** Base units to a plain decimal string, trailing zeros trimmed to 2 dp minimum. */
export function usdcToString(v: bigint): string {
  const neg = v < 0n, a = neg ? -v : v;
  let f = (a % USDC).toString().padStart(6, "0").replace(/0+$/, "");
  if (f.length < 2) f = f.padEnd(2, "0");
  return `${neg ? "-" : ""}${a / USDC}.${f}`;
}

/** Slippage percent typed by the user ("1", "0.5") to bps: default 100, at least 1, at most 500. */
export function slippageBps(pct: string | number): number {
  const n = typeof pct === "number" ? pct : Number(pct);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SLIPPAGE_BPS;
  return Math.min(Math.max(Math.round(n * 100), 1), MAX_SLIPPAGE_BPS);
}

export interface Preview {
  ok: boolean; reason?: string;
  sizeUsd: bigint; fee: bigint; netCollateral: bigint; leverage: number; maxSizeUsd: bigint;
  entryQ64: bigint; liquidationQ64: bigint | null;
  /** Distance from entry to liquidation, in percent. */
  liquidationDistancePct: number | null;
}
/**
 * The engine's leverage check, (collateral after fee) x max leverage >= size, solved for the largest size, with the PAPER tier's own
 * leverage and fee (tier 3, the Hyperliquid majors, allows 20x; the program's maxSizeForCollateral clamps every tier above 2 to 10x).
 */
function maxSizeFor(tp: { maxLeverage: bigint; feeBps: bigint }, collateral: bigint, leverageLimit?: bigint): bigint {
  const lev = leverageLimit !== undefined && leverageLimit >= 1n && leverageLimit < tp.maxLeverage ? leverageLimit : tp.maxLeverage;
  const ok = (s: bigint) => (collateral - mulBps(s, tp.feeBps)) * lev >= s;
  let s = collateral * lev * BPS > 0n ? (collateral * lev * BPS) / (BPS + lev * tp.feeBps) + lev + 1n : 0n;
  while (s > 0n && !ok(s)) s--;
  return s;
}

/**
 * Preview of opening a position. `leverageX100` is the requested leverage times 100 (an integer, e.g. 150 = 1.5x); the size is
 * clamped to what the tier allows after the fee, exactly like the engine's leverage check.
 */
export function previewOpen(a: { side: "long" | "short"; tier: number; collateral: bigint; leverageX100: number; fillQ64: bigint; /** the market's own limit when lower than the tier's (Hyperliquid) */ maxLeverage?: number;
  /** the volatility overlay's extra open fee (bps) and maintenance floor (bps of size, absolute): the server's `risk` limits; absent = no overlay */ feeSurchargeBps?: number; maintenanceFloorBps?: number }): Preview {
  const empty = (reason: string): Preview => ({ ok: false, reason, sizeUsd: 0n, fee: 0n, netCollateral: 0n, leverage: 0, maxSizeUsd: 0n, entryQ64: a.fillQ64, liquidationQ64: null, liquidationDistancePct: null });
  if (a.collateral <= 0n) return empty("Enter paper collateral.");
  if (!Number.isInteger(a.leverageX100) || a.leverageX100 < 100) return empty("Leverage must be at least 1x.");
  if (a.fillQ64 <= 0n) return empty("No price yet.");
  const base = tierParams(a.tier);
  const sur = a.feeSurchargeBps !== undefined && Number.isInteger(a.feeSurchargeBps) && a.feeSurchargeBps > 0 ? BigInt(a.feeSurchargeBps) : 0n;
  const tp = { ...base, feeBps: base.feeBps + sur };
  const maxSizeUsd = maxSizeFor(tp, a.collateral, a.maxLeverage !== undefined && Number.isInteger(a.maxLeverage) && a.maxLeverage >= 1 ? BigInt(a.maxLeverage) : undefined);
  let sizeUsd = (a.collateral * BigInt(a.leverageX100)) / 100n;
  if (sizeUsd > maxSizeUsd) sizeUsd = maxSizeUsd;
  if (sizeUsd <= 0n) return empty("Size is too small.");
  const fee = mulBps(sizeUsd, tp.feeBps);
  const netCollateral = a.collateral - fee;
  if (netCollateral <= 0n) return empty("The fee exceeds the collateral.");
  const pos = { side: a.side === "long" ? 0 : 1, collateral: netCollateral, sizeUsd, entryPriceQ64: a.fillQ64, fundingOwed: 0n };
  const floor = a.maintenanceFloorBps !== undefined && Number.isInteger(a.maintenanceFloorBps) && BigInt(a.maintenanceFloorBps) > base.maintenanceBps ? BigInt(a.maintenanceFloorBps) : undefined;
  const liquidationQ64 = liquidationPrice(pos, a.tier, floor);
  const dist = liquidationQ64 === null ? null : (Math.abs(Number(liquidationQ64 - a.fillQ64)) / Number(a.fillQ64)) * 100;
  return { ok: true, sizeUsd, fee, netCollateral, leverage: Number((sizeUsd * 100n) / netCollateral) / 100, maxSizeUsd, entryQ64: a.fillQ64, liquidationQ64, liquidationDistancePct: dist };
}

/** Same formula as engine.ts `liquidationPriceQ64`: the mark where equity equals maintenance. `fundingOwed` is what the position owes now. */
export function liquidationPrice(p: { side: 0 | 1 | number; collateral: bigint; sizeUsd: bigint; entryPriceQ64: bigint; fundingOwed: bigint }, tier: number, maintenanceBps?: bigint): bigint | null {
  if (p.sizeUsd === 0n) return null;
  const m = mulBps(p.sizeUsd, maintenanceBps ?? tierParams(tier).maintenanceBps); // the position's own maintenance when the volatility overlay raised it
  const slack = p.collateral - p.fundingOwed - m;
  const delta = (p.entryPriceQ64 * slack) / p.sizeUsd;
  const px = p.side === 0 ? p.entryPriceQ64 - delta : p.entryPriceQ64 + delta;
  return px > 0n ? px : 0n;
}

/** Max leverage of a tier as a number (2, 5 or 10). */
export const tierMaxLeverage = (tier: number): number => Number(tierParams(tier).maxLeverage);
export const tierFeeBps = (tier: number): number => Number(tierParams(tier).feeBps);

// ---- volatility risk badge ----------------------------------------------------------------------------------------------
export interface RiskInfo { level?: number; label?: string; reasons?: string[]; maxLeverage?: number | null; feeSurchargeBps?: number; capBps?: number }
/** "Volatile · max 3x · fees +0.30%" for a market at risk level 1 or more (the server's `risk` block); null at level 0 or without one. The fee is the open-fee surcharge only. */
export function riskBadge(r: RiskInfo | null | undefined): { text: string; level: number; reasons: string[] } | null {
  const level = Number(r?.level);
  if (!r || !Number.isFinite(level) || level < 1) return null;
  const parts = [String(r.label || ["Normal", "Elevated", "Volatile", "Extreme"][Math.min(3, level)])];
  if (typeof r.maxLeverage === "number" && r.maxLeverage >= 1) parts.push(`max ${r.maxLeverage}x`);
  if (typeof r.feeSurchargeBps === "number" && r.feeSurchargeBps > 0) parts.push(`fees +${(r.feeSurchargeBps / 100).toFixed(2)}%`);
  return { text: parts.join(" · "), level: Math.min(3, level), reasons: Array.isArray(r.reasons) ? r.reasons.filter((x) => typeof x === "string") : [] };
}

// ---- funding line / ADL note ------------------------------------------------------------------------------------------------
export interface FundingInfo { ratePerHourPct?: number; ratePerDayPct?: number; payer?: "longs" | "shorts" | null; mult?: number; maxPerHourPct?: number; level?: number }
const fundingPct = (x: number): string => (x >= 0.1 ? x.toFixed(2) : x >= 0.001 ? x.toFixed(3) : x.toFixed(4));
/** "Funding: longs pay 0.42%/h (10.08%/day) - volatile x8" (the server's `funding` block and `risk.label`); null without a block. Balanced skew: "Funding: balanced, nobody pays". The suffix shows only while the volatility multiplier is above 1. */
export function fundingLine(f: FundingInfo | null | undefined, riskLabel?: string): string | null {
  if (!f || typeof f.ratePerHourPct !== "number" || !Number.isFinite(f.ratePerHourPct)) return null;
  const hour = Math.abs(f.ratePerHourPct);
  if (!f.payer || hour === 0) return "Funding: balanced, nobody pays";
  const day = Math.abs(typeof f.ratePerDayPct === "number" ? f.ratePerDayPct : hour * 24);
  const mult = Number(f.mult);
  const tail = Number.isFinite(mult) && mult > 1 ? ` \u2014 ${(riskLabel || "volatile").toLowerCase()} \u00d7${mult}` : "";
  return `Funding: ${f.payer} pay ${fundingPct(hour)}%/h (${day >= 10 ? day.toFixed(1) : day.toFixed(2)}%/day)${tail}`;
}
/** Trade log line for an auto-deleveraged position: the fill price is the mark. `usd` = the market is quoted in dollars (else the price is in SOL). */
export const adlNote = (price: string, usd: boolean): string => `Auto-deleveraged at ${usd ? "$" : ""}${price}${usd ? "" : " SOL"} (market over its risk limit)`;

/** Trade log line for a position settled because its market was delisted (pool drained, unusable or inactive): the fill price is the last valid pool price, there is no fee. */
export const delistNote = (price: string, usd: boolean, why?: string): string => `Settled at ${usd ? "$" : ""}${price}${usd ? "" : " SOL"}, the last valid pool price (no fee). ${why ?? "The market was delisted."}`.trim();

// ---- formatting ---------------------------------------------------------------------------------------------------
const n = (s: string | number | null | undefined): number => (s === null || s === undefined || s === "" ? NaN : Number(s));
/** "1234.5" -> "1,234.50"; non-numbers show a dash. */
export function fmtUsd(s: string | number | null | undefined, d = 2): string {
  const v = n(s);
  return Number.isFinite(v) ? v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }) : "–";
}
/**
 * How the account's value is shown. `equity` is the server's total (cash + positions + LP + the collateral reserved by open limit orders); `openOrders` is that last
 * part, so the screen can say "incl. $X in open orders" next to it. Nothing is added here: the total has one source, the server. The note is null with no open orders
 * (or a dust amount that would read as $0.00).
 */
export function accountValueView(acc: { equity?: unknown; openOrdersCash?: unknown } | null | undefined): { equity: string | null; openOrders: number; note: string | null } {
  const eq = n(acc?.equity as string | number | null | undefined), oo = n(acc?.openOrdersCash as string | number | null | undefined);
  const orders = Number.isFinite(oo) && oo >= 0.005 ? oo : 0;
  return { equity: Number.isFinite(eq) ? fmtUsd(eq) : null, openOrders: orders, note: orders > 0 ? `incl. $${fmtUsd(orders)} in open orders` : null };
}
/** Signed: "+1.50" / "−1.50" (true minus sign). */
export function fmtSigned(s: string | number | null | undefined, d = 2): string {
  const v = n(s);
  if (!Number.isFinite(v)) return "–";
  return (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}
/** A price in the market's unit: SOL per token as `fmtSol`, USD per coin with thousands separators and enough digits for small coins. */
export function fmtPrice(v: number, unit: PriceUnit = 6): string {
  if (unit !== "usd") return fmtSol(v);
  if (!Number.isFinite(v) || v <= 0) return "–";
  if (v >= 1_000) return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (v >= 1) return v.toFixed(4);
  return v.toPrecision(4).replace(/e([+-])(\d+)$/, "e$1$2");
}
/** Token price in SOL: significant digits for tiny numbers. */
export function fmtSol(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "–";
  return v >= 0.01 ? v.toFixed(4) : v.toPrecision(4).replace(/e([+-])(\d+)$/, "e$1$2");
}
export const fmtPct = (v: number | null | undefined, d = 2): string => (v === null || v === undefined || !Number.isFinite(v) ? "–" : `${v.toFixed(d)}%`);
/** Basis points to percent text: 2500 -> "25.00%". */
export const bpsPct = (bps: number | null | undefined): string => (bps === null || bps === undefined || !Number.isFinite(bps) ? "–" : `${(bps / 100).toFixed(2)}%`);
/** "in 3h 5m", "2m 10s". */
export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

// ---- room left / refusals -----------------------------------------------------------------------------------------
/** Plain-words name of the limit that binds an open (engine `openRoom` limit codes). */
const LIMIT_WORDS: Record<string, string> = { oi: "market cap", account: "your share", skew: "skew", reduce_only: "reduce-only", paused: "paused", warming: "warming up", price: "price unavailable", lp_cap: "LP risk limit" };
export const limitWords = (limit: string): string => LIMIT_WORDS[limit] ?? limit;
/** "Max you can open here: $12.50 (limit: your share)". `maxSizeUsd` is the API's USDC string. */
export function roomText(room: { maxSizeUsd: string; limit: string } | null | undefined): string {
  if (!room) return "";
  return `Max you can open here: $${fmtUsd(room.maxSizeUsd)} (limit: ${limitWords(room.limit)})`;
}
/** True when `sizeUsd` (base units) is above the room; false when there is no room info. */
export function exceedsRoom(sizeUsd: bigint, room: { maxSizeUsd: string } | null | undefined): boolean {
  if (!room) return false;
  const max = parseUsdc(room.maxSizeUsd) ?? 0n; // "0.000000" parses to null = no room
  return sizeUsd > max;
}
/** Why a resting order or a stop-loss / take-profit has not filled yet (the last refusal code the crank recorded), in plain words. */
export function orderReasonWords(code: string | null | undefined): string {
  switch (code) {
    case null: case undefined: case "": return "waiting for the price";
    case "price_out_of_bounds": return "price outside the allowed range, retrying";
    case "market_warming_up": return "market warming up, retrying";
    case "reduce_only": return "market is reduce-only, retrying";
    case "lp_cap": return "this side is over the market's risk limit, retrying";
    case "oi_cap": case "account_cap": case "skew_cap": return `${refusalWords(code)?.toLowerCase()}, retrying`;
    case "expired": return "expired";
    case "paused": return "market paused, retrying";
    case "insufficient_cash": return "not enough cash";
    case "too_many_positions": return "too many open positions";
    case "leverage": return "above the leverage limit";
    case "sol_price_stale": return "SOL price stale, retrying";
    default: return `${String(code).replace(/_/g, " ")}, retrying`;
  }
}
/** Server refusal codes (API error `code`) to plain words; null when not one of the cap refusals. */
export function refusalWords(code: string | undefined): string | null {
  switch (code) {
    case "oi_cap": return "Above this market's open-interest cap";
    case "account_cap": return "Above your share of this market's cap";
    case "skew_cap": return "Too one-sided right now";
    case "lp_cap": return "This side is over the market's risk limit: you can only reduce here";
    default: return null;
  }
}
export { BPS };

// ---- stop-loss / take-profit / limit inputs ------------------------------------------------------------------------
/** A price typed as SOL per token ("0.00037", "3.7e-4") to Q64; null when empty or not a positive number. */
export function parsePriceInput(text: string, decimals: PriceUnit = 6): bigint | null {
  const t = text.trim();
  if (!t || !/^\d*\.?\d+(e[+-]?\d{1,2})?$/i.test(t)) return null;
  const v = Number(t);
  if (!Number.isFinite(v) || v <= 0) return null;
  try { return solPerTokenToQ64(v, decimals); } catch { return null; }
}
/** Percent change of `priceQ64` from `refQ64` (entry or mark), e.g. -10 for 10% below; NaN without a reference. */
export function pctFromRef(priceQ64: bigint | string | null | undefined, refQ64: bigint | string | null | undefined): number {
  try {
    if (priceQ64 === null || priceQ64 === undefined || refQ64 === null || refQ64 === undefined) return NaN;
    const p = BigInt(priceQ64), r = BigInt(refQ64);
    if (r <= 0n) return NaN;
    return Number(((p - r) * 1_000_000n) / r) / 10_000; // basis-point-of-a-percent precision
  } catch { return NaN; }
}
/** "+12.5%" / "−10.0%" from entry, or "" without a number. */
export const fmtPctFrom = (priceQ64: bigint | string | null | undefined, refQ64: bigint | string | null | undefined): string => {
  const v = pctFromRef(priceQ64, refQ64);
  return Number.isFinite(v) ? `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)}%` : "";
};
/** The Q64 level `pct` percent from `refQ64` (negative: below); null for a non-finite pct or a non-positive result. */
export function levelFromPct(refQ64: bigint, pct: number): bigint | null {
  if (!Number.isFinite(pct) || refQ64 <= 0n) return null;
  const v = (refQ64 * BigInt(Math.round((100 + pct) * 10_000))) / 1_000_000n;
  return v > 0n ? v : null;
}
