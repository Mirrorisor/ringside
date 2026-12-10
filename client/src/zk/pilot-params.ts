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
  /** Range half-widths 15% / 25% / 40% (wide enough for 5x max leverage with a 10% maintenance margin). */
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
  /** Fees (USDC): open 1, close 0.5, keeper reward 1. All below the smallest tier. */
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
