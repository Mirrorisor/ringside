/**
 * Opening batch maths with no imports, so both the keeper (via opening.ts) and the browser launch
 * page can use it. It mirrors `quote_buy`, `quote_cross` and `claim_amounts` in
 * programs/ringside_launch/src/lib.rs to the lamport; both sides are checked against
 * client/test/fixtures/opening-vectors.txt.
 */
export const OPENING_NONE = 0;
export const OPENING_WINDOW = 1;
export const OPENING_CROSSED = 2;
/** Window lengths `create_token` accepts, in slots (about 1, 2 and 5 minutes). */
export const OPENING_WINDOW_CHOICES = [150n, 300n, 750n] as const;
export const MIN_CAP_BPS = 1_000;
export const MAX_CAP_BPS = 4_000;
export const BPS = 10_000n;
export const ONE_TOKEN = 1_000_000n;
export const CURVE_SUPPLY = 800_000_000n * ONE_TOKEN;
/** Prices are lamports per million whole tokens: a whole token costs only tens of lamports near launch. */
export const PRICE_UNITS = 1_000_000n * ONE_TOKEN;
export const MAX_DEV_BUY_TOKENS = 50_000_000n * ONE_TOKEN;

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

/** `Curve::quote_cross`: what the cross of `batchGross` lamports buys under a cap of `capTokens`. */
export function quoteCross(r: Reserves, batchGross: bigint, capTokens: bigint, f: FeeBps = DEFAULT_FEES): { out: bigint; fees: BuyFees } {
  if (batchGross === 0n) return { out: 0n, fees: NO_FEES };
  const all = quoteBuy(r, batchGross, f);
  if (all.out <= capTokens) return all;
  const k = r.virtualSol * r.virtualTokens;
  const net = ceilDiv(k, r.virtualTokens - capTokens) - r.virtualSol;
  let gross = ceilDiv(net * BPS, BPS - totalBps(f));
  if (gross > batchGross) gross = batchGross;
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

/**
 * The launch page's preview for depositing `deposit` lamports into an open window. `r` is the curve's
 * reserves (still the starting ones: nothing trades before the cross), `batchGross` the deposits so far.
 */
export function previewDeposit(r: Reserves, batchGross: bigint, capTokens: bigint, deposit: bigint, f: FeeBps = DEFAULT_FEES): DepositPreview {
  const gross = batchGross + deposit;
  const { out, fees } = quoteCross(r, gross, capTokens, f);
  const { tokens, refund } = out === 0n ? { tokens: 0n, refund: deposit } : claimAmounts(deposit, gross, fees.grossIn, out);
  return {
    tokens,
    refund,
    spent: deposit - refund,
    capBinds: quoteBuy(r, gross, f).out > capTokens,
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
