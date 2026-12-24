/**
 * Devnet pilot parameters for market 1 (SOL, Authority price source). Single source for scripts/zk-devnet-init.mjs and docs/zk-devnet.md.
 * Equal to zk/spec/test-params.json, which the Rust tests check against `testing::test_params()` and `validate_params`
 * (test/zk-pilot-params.test.mjs checks this file against the same JSON), so the program accepts them by construction.
 * Slots are ~400 ms; amounts are micro-USDC (6 decimals).
 */
export const PILOT_MARKET_ID = 1;
export const PILOT_PARAMS = {
  /** Price source: the market authority posts the mark (devnet builds only). */
  priceSource: "authority",
  /** 150 slots (~60 s): three mark-bot periods (20 s) of slack, so two missed ticks do not stall fills. */
  maxMarkAgeSlots: 150n,
  /** Funding off for the pilot (it is not what is being tested); the circuits still budget for the cap below. */
  ratePerHour: 0n,
  /** Rate ceiling; with the 24 h lifetime it fixes the proofs' funding headroom (Fmax = 2.4e9, inside the 80-bit index). */
  maxRatePerHour: 100_000_000n,
  /** A range lives 24 h; the page refreshes it before expiry (< 2 h left). */
  rangeLifetimeSecs: 86_400n,
  /** Range half-widths 15% / 25% / 40%. With a 10% maintenance margin and the 1% band the open circuit accepts at most 4.0x / 2.9x / 2.1x long and 3.5x / 2.5x / 1.7x short (see `openLeverageCap` in math.ts); the page offers only that. */
  rangeWidthsBps: [1500, 2500, 4000],
  /** 300 slots (~2 min) out-of-range before a keeper may forfeit: rides out a mark-bot hiccup, short enough for a demo. */
  graceSlots: 300n,
  /** 10 slots (~4 s) between request and fill, so the request's public band cannot be chosen with hindsight. */
  fillDelaySlots: 10n,
  /** 7 days to claim after a request-close fill. */
  claimWindowSecs: 604_800n,
  /** 30 days for the owner to settle before anyone may sweep the escrow to the LP. */
  settleWindowSecs: 2_592_000n,
  /** Public price band at request: mark -/+ 1%. */
  bandBps: 100,
  /** 10% maintenance margin. */
  maintBps: 1000,
  maxLev: 5,
  /** Largest notional per position: tier 10,000 USDC x 5 = 50,000 USDC. */
  maxNotional: 50_000_000_000n,
  /** A position can be paid at most 10x its tier. */
  maxPayoutMult: 10,
  /** Collateral tiers 100 / 1,000 / 10,000 USDC. */
  tiers: [100_000_000n, 1_000_000_000n, 10_000_000_000n],
  /** Fees (USDC): open 1, close 0.5, keeper reward 1. Fees are below the smallest tier; the keeper reward is at most the open fee. */
  openFee: 1_000_000n,
  closeFee: 500_000n,
  keeperReward: 1_000_000n,
  /** Forfeit penalty: 10% (1000 bps). */
  forfeitPenaltyBps: 1000,
  /** The "private enough" flag the program emits needs 5 open accounts. */
  minPrivatePositions: 5,
  /**
   * OI cap: sum(tiers) x maxLev <= LP x 5. The payout reserve (sum(tiers) x 10 <= LP) always binds first, so with this setting LP capital
   * L supports aggregate tier collateral of L/10 (1,000,000 USDC of LP covers 100,000 USDC of collateral at max payout).
   */
  oiInsuranceMultBps: 50_000,
  /** A refresh proof may lag the on-chain funding index by 120 s of the maximum rate. */
  refreshSlackSecs: 120n,
  /** A pending open can be filled for 300 slots (~2 min) after its earliest fill slot; then it is refunded. */
  openWindowSlots: 300n,
} as const;

/** Default LP seed (whole USDC). */
export const PILOT_LP_USDC = 1_000_000n;

/** The SOL/major tier preset (market 1 and the other Hyperliquid-sourced majors). */
export const MAJOR_PARAMS = PILOT_PARAMS;

/** Params of one market, as the init script and `validateParams` see them. */
export type MarketParams = {
  priceSource: string;
  maxMarkAgeSlots: bigint; ratePerHour: bigint; maxRatePerHour: bigint; rangeLifetimeSecs: bigint;
  rangeWidthsBps: readonly number[];
  graceSlots: bigint; fillDelaySlots: bigint; claimWindowSecs: bigint; settleWindowSecs: bigint;
  bandBps: number; maintBps: number; maxLev: number; maxNotional: bigint; maxPayoutMult: number;
  tiers: readonly bigint[];
  openFee: bigint; closeFee: bigint; keeperReward: bigint; forfeitPenaltyBps: number; minPrivatePositions: number;
  oiInsuranceMultBps: number; refreshSlackSecs: bigint; openWindowSlots: bigint;
};

/**
 * Memecoin tier (paper-sourced markets): lower leverage, a wider price band (2% vs 1%), a shorter grace, smaller tiers and fees, a 3,000 USDC notional cap.
 * Everything not listed is the SOL pilot's. At maint 10% and band 2%, the leverage the open circuit accepts per range width is 3.0 / 2.9 / 2.1 (long) and
 * 3.0 / 2.4 / 1.7 (short) for 15% / 25% / 40% (see `openLeverageCap` in math.ts; the same for every tier).
 */
export const MEMECOIN_PARAMS: MarketParams = {
  ...PILOT_PARAMS,
  maxLev: 3,
  maintBps: 1000,
  rangeWidthsBps: [1500, 2500, 4000],
  bandBps: 200,
  graceSlots: 150n,
  tiers: [50_000_000n, 100_000_000n, 1_000_000_000n],
  openFee: 500_000n,
  closeFee: 250_000n,
  keeperReward: 500_000n,
  maxNotional: 3_000_000_000n,
  maxPayoutMult: 10,
};

export type Tier = "major" | "memecoin";
export const TIER_PARAMS: Record<Tier, MarketParams> = { major: MAJOR_PARAMS, memecoin: MEMECOIN_PARAMS };
/** Default LP seed per tier (whole USDC). */
export const TIER_LP_USDC: Record<Tier, bigint> = { major: 1_000_000n, memecoin: 300_000n };

const BIGINT_KEYS = ["maxMarkAgeSlots", "ratePerHour", "maxRatePerHour", "rangeLifetimeSecs", "graceSlots", "fillDelaySlots", "claimWindowSecs",
  "settleWindowSecs", "maxNotional", "openFee", "closeFee", "keeperReward", "refreshSlackSecs", "openWindowSlots"] as const;
const NUMBER_KEYS = ["bandBps", "maintBps", "maxLev", "maxPayoutMult", "forfeitPenaltyBps", "minPrivatePositions", "oiInsuranceMultBps"] as const;

/** `base` with the fields of `over` (a parsed --params-file: bigints may be numbers or decimal strings) replaced. Unknown keys throw. */
export function mergeParams(base: MarketParams, over: Record<string, unknown>): MarketParams {
  const out: Record<string, unknown> = { ...base };
  const big = (k: string, v: unknown): bigint => {
    if (typeof v === "bigint") return v;
    if ((typeof v === "number" && Number.isSafeInteger(v) && v >= 0) || (typeof v === "string" && /^\d+$/.test(v))) return BigInt(v);
    throw new Error(`${k}: expected a non-negative integer`);
  };
  for (const [k, v] of Object.entries(over)) {
    if ((BIGINT_KEYS as readonly string[]).includes(k)) out[k] = big(k, v);
    else if ((NUMBER_KEYS as readonly string[]).includes(k)) {
      if (typeof v !== "number" || !Number.isInteger(v)) throw new Error(`${k}: expected an integer`);
      out[k] = v;
    } else if (k === "rangeWidthsBps") {
      if (!Array.isArray(v) || v.length !== 3 || !v.every((x) => Number.isInteger(x))) throw new Error("rangeWidthsBps: expected 3 integers");
      out[k] = v;
    } else if (k === "tiers") {
      if (!Array.isArray(v) || v.length !== 3) throw new Error("tiers: expected 3 amounts");
      out[k] = v.map((x) => big("tiers", x));
    } else if (k === "priceSource") out[k] = v;
    else throw new Error(`unknown param ${k}`);
  }
  return out as MarketParams;
}

const AMOUNT_BITS = 48n, INDEX_BITS = 80n, BPS_BITS = 14, MAX_LEV_LIMIT = 100;

/** Mirror of `validate_params` in programs/ringside_zk_perps/src/state.rs (devnet build: authority price source only). Throws on the first violation. */
export function validateParams(p: MarketParams): void {
  const amt = 1n << AMOUNT_BITS, bps = 1 << BPS_BITS;
  const fail = (m: string) => { throw new Error(`invalid params: ${m}`); };
  if (p.tiers.length !== 3) fail("tiers: expected 3");
  if (p.rangeWidthsBps.length !== 3) fail("rangeWidthsBps: expected 3");
  const minTier = p.tiers.reduce((a, b) => (b < a ? b : a));
  if (!p.tiers.every((t) => t >= 1n && t < amt)) fail("tiers must be in [1, 2^48)");
  if (!p.rangeWidthsBps.every((w) => w >= 1 && w < 10_000)) fail("range widths must be in [1, 10000) bps");
  if (!(p.bandBps >= 1 && p.bandBps < 10_000)) fail("bandBps must be in [1, 10000)");
  if (!(p.maintBps >= 1 && p.maintBps < bps)) fail(`maintBps must be in [1, ${bps})`);
  if (!(p.maxLev >= 1 && p.maxLev <= MAX_LEV_LIMIT)) fail(`maxLev must be in [1, ${MAX_LEV_LIMIT}]`);
  if (!(p.maxNotional >= 1n && p.maxNotional < amt)) fail("maxNotional must be in [1, 2^48)");
  if (!(p.maxPayoutMult >= 1)) fail("maxPayoutMult must be >= 1");
  if (!(p.openFee < minTier && p.closeFee < minTier)) fail("fees must be below the smallest tier");
  if (!(p.keeperReward <= p.openFee)) fail("keeperReward must not exceed openFee");
  if (!(p.forfeitPenaltyBps <= 10_000)) fail("forfeitPenaltyBps must be <= 10000");
  if (!(p.ratePerHour <= p.maxRatePerHour)) fail("ratePerHour exceeds maxRatePerHour");
  if (!(p.rangeLifetimeSecs > 0n && p.claimWindowSecs > 0n && p.settleWindowSecs > 0n)) fail("rangeLifetimeSecs, claimWindowSecs, settleWindowSecs must be > 0");
  if (!(p.maxMarkAgeSlots >= 1n && p.refreshSlackSecs > 0n && p.openWindowSlots >= 1n)) fail("maxMarkAgeSlots/openWindowSlots must be >= 1 and refreshSlackSecs > 0 (slots, slack)");
  if (!(p.oiInsuranceMultBps >= 1)) fail("oiInsuranceMultBps must be >= 1 (oi)");
  if (!(p.graceSlots >= 1n)) fail("graceSlots must be >= 1 (grace)");
  if (!(p.fillDelaySlots >= 1n)) fail("fillDelaySlots must be >= 1 (fill)");
  if (p.priceSource !== "authority") fail("priceSource must be authority (devnet build)");
  const lim = 1n << INDEX_BITS;
  const f = (p.maxRatePerHour * p.rangeLifetimeSecs) / 3600n;
  if (!(f < lim)) fail("funding index headroom exceeds 80 bits (maxRatePerHour x rangeLifetimeSecs)");
  const g = (p.maxRatePerHour * p.refreshSlackSecs) / 3600n;
  if (!(f + g < lim)) fail("funding index headroom with refresh slack exceeds 80 bits");
}

/** A coin label for the social `ZK_MARKETS` list: 1-16 of letters, digits, dot, underscore, hyphen. */
export function validCoinLabel(label: string): boolean { return /^[A-Za-z0-9._-]{1,16}$/.test(label); }

/** The `ZK_MARKETS` entry the init script prints (`<market address>:<COIN>`); throws on a bad label. */
export function zkMarketsEntry(marketAddress: string, coin: string): string {
  if (!validCoinLabel(coin)) throw new Error("--coin is 1-16 characters: letters, digits, . _ -");
  return `${marketAddress}:${coin}`;
}

/** The overrides in a parsed --params-file: a bare params object, or a calibrator line `{"mint", "params": {...} | null}` (null = too volatile for the pilot: refused). */
export function paramsFileOverrides(j: unknown): Record<string, unknown> {
  if (typeof j !== "object" || j === null || Array.isArray(j)) throw new Error("--params-file: expected a JSON object");
  const o = j as Record<string, unknown>;
  if (!("params" in o && "mint" in o)) return o;
  if (o.params === null || typeof o.params !== "object") throw new Error(`--params-file: calibration gave no params for ${String(o.mint)} (${String(o.reason ?? "too volatile")}): too volatile for the pilot, pick another coin`);
  return o.params as Record<string, unknown>;
}

/** The majors (Hyperliquid-priced, `major` tier by default). Any other coin label is a memecoin or something unknown and must name its tier. */
export const MAJOR_COINS: readonly string[] = ["SOL", "BTC", "ETH"];

/** `--tier` for the init script: defaults to `major` only for SOL, BTC and ETH (and for no `--coin`, which means SOL); any other coin must pass `--tier` explicitly. */
export function resolveTier(coin: string | undefined, tier: string | undefined): Tier {
  if (tier === undefined) {
    if (coin !== undefined && !MAJOR_COINS.includes(coin)) throw new Error(`--tier is required for --coin ${coin} (major or memecoin): only SOL, BTC and ETH default to major`);
    return "major";
  }
  if (!Object.hasOwn(TIER_PARAMS, tier)) throw new Error("--tier is major or memecoin");
  return tier as Tier;
}
