/**
 * Opening batch maths with no imports, so both the keeper (via opening.ts) and the browser launch
 * page can use it. It mirrors `quote_buy`, `quote_cross`, `claim_amounts` and, for limit prices,
 * `limit_gross`, `cross_budget`, `cross_marginal` and `claim_amounts_at` in
 * programs/ringside_launch/src/lib.rs to the lamport; both sides are checked against
 * client/test/fixtures/opening-vectors.txt.
 */
export const OPENING_NONE = 0;
export const OPENING_WINDOW = 1;
export const OPENING_CROSSED = 2;
/** Window lengths `create_token` accepts, in slots (about 1, 2 and 5 minutes). */
export const OPENING_WINDOW_CHOICES = [150n, 300n, 750n] as const;
export const MIN_CAP_BPS = 1_000;
export const MAX_CAP_BPS = 2_500;
/** Slots after the cross during which the curve takes no sells: about 2 minutes. */
export const SELL_PAUSE_SLOTS = 300n;
/** Mirrors `Curve::sells_paused`: never without a window; else until `SELL_PAUSE_SLOTS` after the cross. */
export const sellsPaused = (openingStatus: number, openedSlot: bigint, slot: bigint): boolean =>
  openingStatus === OPENING_WINDOW || (openingStatus === OPENING_CROSSED && slot < openedSlot + SELL_PAUSE_SLOTS);
export const BPS = 10_000n;
export const ONE_TOKEN = 1_000_000n;
export const CURVE_SUPPLY = 800_000_000n * ONE_TOKEN;
/** Prices are lamports per million whole tokens: a whole token costs only tens of lamports near launch. */
export const PRICE_UNITS = 1_000_000n * ONE_TOKEN;
export const MAX_DEV_BUY_TOKENS = 50_000_000n * ONE_TOKEN;
/** Limit price steps a deposit picks from: step i allows a batch average of `openingLimitBps(i)` / 10_000 times the launch price. */
export const OPENING_LIMIT_STEPS = 32;
export const OPENING_LIMIT_STEP_BPS = 150n;
/** 1.48x, above anything the 25% cap lets a batch pay: no limit in effect. Plain `deposit_open` and the dev buy book here. */
export const OPENING_NO_LIMIT_STEP = OPENING_LIMIT_STEPS - 1;
/** Highest batch average curve price for a limit step, in bps of the launch price: 10_150 (1.015x) to 14_800 (1.48x). */
export const openingLimitBps = (step: number) => BPS + OPENING_LIMIT_STEP_BPS * BigInt(step + 1);

// --- Maths (mirrors the program) -----------------------------------------------

export interface FeeBps {
  protocol: number;
  creator: number;
  insurance: number;
}
export const DEFAULT_FEES: FeeBps = { protocol: 50, creator: 30, insurance: 20 };

export interface Reserves {
  virtualSol: bigint;
  virtualTokens: bigint;
  realTokens: bigint;
}

export interface BuyFees {
  grossIn: bigint;
  netIn: bigint;
  protocol: bigint;
  creator: bigint;
  insurance: bigint;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const mulBps = (a: bigint, bps: number) => (a * BigInt(bps)) / BPS;
const totalBps = (f: FeeBps) => BigInt(f.protocol + f.creator + f.insurance);

/** Tokens the batch may buy at most for a cap in bps of the curve supply. */
export const openingCapTokens = (capBps: number) => (CURVE_SUPPLY * BigInt(capBps)) / BPS;

/** `Curve::quote_buy`: tokens out and fees for `solIn` gross lamports. */
export function quoteBuy(r: Reserves, solIn: bigint, f: FeeBps = DEFAULT_FEES): { out: bigint; fees: BuyFees } {
  if (solIn <= 0n) throw new Error("zero amount");
  const t = totalBps(f);
  let gross = solIn;
  let net = gross - (gross * t) / BPS;
  const k = r.virtualSol * r.virtualTokens;
  let out = r.virtualTokens - ceilDiv(k, r.virtualSol + net);
  if (out > r.realTokens) {
    out = r.realTokens;
    net = ceilDiv(k, r.virtualTokens - out) - r.virtualSol;
    gross = ceilDiv(net * BPS, BPS - t);
    if (gross > solIn) gross = solIn;
  }
  const protocol = mulBps(gross, f.protocol);
  const creator = mulBps(gross, f.creator);
  return { out, fees: { grossIn: gross, netIn: net, protocol, creator, insurance: gross - net - protocol - creator } };
}

const NO_FEES: BuyFees = { grossIn: 0n, netIn: 0n, protocol: 0n, creator: 0n, insurance: 0n };

/**
 * `Curve::step_total` for every step: the SOL booked at each limit step, with any deposits the steps
 * don't account for (no steps given, or a curve resized mid-window) counted at the top step.
 */
export function stepTotals(batchGross: bigint, steps?: readonly bigint[]): bigint[] {
  const t = Array.from({ length: OPENING_LIMIT_STEPS }, (_, i) => steps?.[i] ?? 0n);
  const booked = t.reduce((a, b) => a + b, 0n);
  if (batchGross > booked) t[OPENING_NO_LIMIT_STEP] += batchGross - booked;
  return t;
}

/** `Curve::limit_gross`: the most gross SOL a batch may spend so that its average stays at or under `step`'s limit. */
export function limitGross(r: Reserves, step: number, f: FeeBps = DEFAULT_FEES): bigint {
  const net = (r.virtualSol * (openingLimitBps(step) - BPS)) / BPS;
  return (net * BPS) / (BPS - totalBps(f));
}

/** `Curve::cross_budget`: what the cross spends at most before the cap, filling the steps from the top. */
export function crossBudget(r: Reserves, totals: readonly bigint[], f: FeeBps = DEFAULT_FEES): bigint {
  let above = 0n, budget = 0n;
  for (let s = OPENING_LIMIT_STEPS - 1; s >= 0; s--) {
    const t = totals[s];
    if (t === 0n) continue;
    const limit = limitGross(r, s, f);
    if (above > limit) break;
    const withT = above + t;
    budget = withT < limit ? withT : limit;
    above = withT;
  }
  return budget;
}

/** `Curve::cross_marginal`: the marginal step of a crossed batch and the SOL filled from it. */
export function crossMarginal(totals: readonly bigint[], spent: bigint): { step: number; filled: bigint } {
  let above = 0n;
  for (let s = OPENING_LIMIT_STEPS - 1; s >= 0; s--) {
    const t = totals[s];
    if (t === 0n) continue;
    if (above + t >= spent) return { step: s, filled: spent - above };
    above += t;
  }
  return { step: OPENING_NO_LIMIT_STEP, filled: 0n };
}

/** `Curve::quote_cross` for a batch with no limit prices: `batchGross` lamports, all at the top step. */
export function quoteCross(r: Reserves, batchGross: bigint, capTokens: bigint, f: FeeBps = DEFAULT_FEES): { out: bigint; fees: BuyFees } {
  return quoteCrossSteps(r, stepTotals(batchGross), capTokens, f);
}

/** `Curve::quote_cross`: what the cross buys for the step totals `totals` (see `stepTotals`) under a cap of `capTokens`. */
export function quoteCrossSteps(r: Reserves, totals: readonly bigint[], capTokens: bigint, f: FeeBps = DEFAULT_FEES): { out: bigint; fees: BuyFees } {
  const budget = crossBudget(r, totals, f);
  if (budget === 0n) return { out: 0n, fees: NO_FEES };
  const all = quoteBuy(r, budget, f);
  if (all.out <= capTokens) return all;
  const k = r.virtualSol * r.virtualTokens;
  const net = ceilDiv(k, r.virtualTokens - capTokens) - r.virtualSol;
  let gross = ceilDiv(net * BPS, BPS - totalBps(f));
  if (gross > budget) gross = budget;
  const protocol = mulBps(gross, f.protocol);
  const creator = mulBps(gross, f.creator);
  const insurance = gross - net - protocol - creator;
  if (insurance < 0n) throw new Error("math overflow");
  return { out: capTokens, fees: { grossIn: gross, netIn: net, protocol, creator, insurance } };
}

/** `claim_amounts`: one deposit's tokens and refund from a crossed batch, both floored. */
export function claimAmounts(deposit: bigint, batchGross: bigint, batchSpent: bigint, batchOut: bigint): { tokens: bigint; refund: bigint } {
  if (batchGross === 0n || deposit > batchGross) throw new Error("math overflow");
  return { tokens: (deposit * batchOut) / batchGross, refund: (deposit * (batchGross - batchSpent)) / batchGross };
}

/**
 * `claim_amounts_at`: a deposit at `step` of a crossed batch with step totals `totals`. Steps above the
 * marginal one fill in full, the marginal one pro rata, the ones below get their SOL back.
 */
export function claimAmountsAt(deposit: bigint, step: number, totals: readonly bigint[], batchSpent: bigint, batchOut: bigint): { tokens: bigint; refund: bigint } {
  if (step < 0 || step >= OPENING_LIMIT_STEPS) throw new Error("bad opening limit");
  const t = totals[step];
  if (t === 0n || deposit > t) throw new Error("math overflow");
  if (batchSpent === 0n) return { tokens: 0n, refund: deposit };
  const m = crossMarginal(totals, batchSpent);
  if (step > m.step) return { tokens: (deposit * batchOut) / batchSpent, refund: 0n };
  if (step < m.step) return { tokens: 0n, refund: deposit };
  const stepTokens = (m.filled * batchOut) / batchSpent;
  return { tokens: (deposit * stepTokens) / t, refund: (deposit * (t - m.filled)) / t };
}

export interface DepositPreview {
  /** What the deposit gets if the window closed now with it added. */
  tokens: bigint;
  refund: bigint;
  /** The SOL it spends then (deposit minus refund). */
  spent: bigint;
  /** True when the batch, with this deposit, is already past the cap: more deposits only shrink everyone's fill. */
  capBinds: boolean;
  /**
   * The highest average price any depositor can pay, as lamports per million whole tokens: the price of buying
   * the whole cap. However large the batch grows, nobody pays more per token than this; what doesn't
   * fill comes back as a refund.
   */
  worstLamportsPerMillion: bigint;
  /** The average price now, as lamports per million whole tokens (0 for an empty fill). */
  lamportsPerMillion: bigint;
}

/** Where a preview's deposit sits among the limit steps: the batch's SOL per step so far, and the step it picks. */
export interface LimitChoice {
  steps: readonly bigint[];
  step: number;
}

/**
 * The launch page's preview for depositing `deposit` lamports into an open window. `r` is the curve's
 * reserves (still the starting ones: nothing trades before the cross), `batchGross` the deposits so far.
 * `limit` gives the batch's SOL per limit step and the step this deposit picks; without it every deposit
 * has no limit.
 */
export function previewDeposit(r: Reserves, batchGross: bigint, capTokens: bigint, deposit: bigint, f: FeeBps = DEFAULT_FEES, limit?: LimitChoice): DepositPreview {
  const gross = batchGross + deposit;
  const step = limit?.step ?? OPENING_NO_LIMIT_STEP;
  const totals = stepTotals(batchGross, limit?.steps);
  totals[step] += deposit;
  const { out, fees } = quoteCrossSteps(r, totals, capTokens, f);
  const { tokens, refund } = out === 0n || deposit === 0n ? { tokens: 0n, refund: deposit } : claimAmountsAt(deposit, step, totals, fees.grossIn, out);
  return {
    tokens,
    refund,
    spent: deposit - refund,
    capBinds: quoteBuy(r, crossBudget(r, totals, f) || 1n, f).out > capTokens,
    worstLamportsPerMillion: worstLamportsPerMillion(r, capTokens, f),
    lamportsPerMillion: out === 0n ? 0n : ceilDiv(fees.grossIn * PRICE_UNITS, out),
  };
}

/** The highest average any depositor can pay, as lamports per million whole tokens: the price of buying the whole cap. */
export function worstLamportsPerMillion(r: Reserves, capTokens: bigint, f: FeeBps = DEFAULT_FEES): bigint {
  return capTokens === 0n ? 0n : ceilDiv(capCost(r, capTokens, f) * PRICE_UNITS, capTokens);
}

/** Gross lamports the cross spends to buy exactly the cap. */
function capCost(r: Reserves, capTokens: bigint, f: FeeBps): bigint {
  if (capTokens === 0n) return 0n;
  const k = r.virtualSol * r.virtualTokens;
  const net = ceilDiv(k, r.virtualTokens - capTokens) - r.virtualSol;
  return ceilDiv(net * BPS, BPS - totalBps(f));
}
