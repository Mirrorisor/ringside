/**
 * What the launch page shows for a launch's opening batch, worked out from the curve, the slot and
 * the wallet's own deposit. Pure and import-free apart from the maths, so the browser bundle and the
 * tests share it.
 */
import {
  MAX_DEV_BUY_TOKENS, ONE_TOKEN, OPENING_CROSSED, OPENING_LIMIT_STEPS, OPENING_NO_LIMIT_STEP, PRICE_UNITS, OPENING_WINDOW, claimAmountsAt,
  SELL_PAUSE_SLOTS, openingCapTokens, openingLimitBps, previewDeposit, stepTotals, worstLamportsPerMillion, type DepositPreview, type Reserves,
} from "./openingquote.js";

/** Roughly 400 ms a slot; countdowns are estimates. */
export const SLOT_MS = 400;
/** The window lengths the launch form offers. Two minutes is the default decided on 11 Dec 2026. */
export const WINDOW_OPTIONS = [
  { slots: 150, label: "1 minute" },
  { slots: 300, label: "2 minutes" },
  { slots: 750, label: "5 minutes" },
] as const;
export const DEFAULT_WINDOW_SLOTS = 300;
/** The cap the launch page sets: 25% of the curve supply, the most the program takes. */
export const LAUNCH_CAP_BPS = 2_500;
/** Opening windows are devnet-only until the outside audit: a mainnet build of the launch program refuses one. */
export const openingWindows = (network: string): boolean => network === "devnet" || network === "local";
/** The window arguments the launch form sends with `create_token` (`picked` 0 means the default). */
export const launchWindow = (network: string, picked: number): { windowSlots: number; capBps: number } =>
  openingWindows(network) ? { windowSlots: picked || DEFAULT_WINDOW_SLOTS, capBps: LAUNCH_CAP_BPS } : { windowSlots: 0, capBps: 0 };
/** Smallest deposit the program takes (`MIN_OPENING_DEPOSIT_LAMPORTS`), mainnet and devnet builds. */
export const MIN_DEPOSIT_LAMPORTS = { mainnet: 10_000_000n, devnet: 1_000_000n } as const;

/** Virtual token reserves of a fresh curve (the same in every build). */
const LAUNCH_VIRTUAL_TOKENS = 1_073_000_000n * ONE_TOKEN;
/** Whether a batch at the page's cap can average above the step's limit, so that the limit can matter. */
const reachable = (step: number) => openingLimitBps(step) * (LAUNCH_VIRTUAL_TOKENS - openingCapTokens(LAUNCH_CAP_BPS)) < LAUNCH_VIRTUAL_TOKENS * 10_000n;

/**
 * The limit prices the deposit form offers, highest first: "No limit" (the top step), then every step
 * down to 1.015x the launch price that a batch can reach. A limit is the highest batch average price the
 * deposit pays; if the batch would pass it, the deposit fills only in part or not at all, and the rest
 * comes back as SOL. The program also takes higher steps: no batch reaches them, so they would pay the
 * same as no limit and still fill after it.
 */
export const LIMIT_OPTIONS: readonly { step: number; label: string }[] = [
  { step: OPENING_NO_LIMIT_STEP, label: "No limit" },
  ...Array.from({ length: OPENING_NO_LIMIT_STEP }, (_, i) => OPENING_NO_LIMIT_STEP - 1 - i).filter(reachable).map((step) => ({
    step,
    label: `Up to ${limitText(step)} the launch price`,
  })),
];

/** A limit step as a multiple of the launch price, e.g. "1.015x", "1.06x". */
export function limitText(step: number): string {
  return `${Number(openingLimitBps(step)) / 10_000}x`;
}

/** The curve fields the panel needs, as bigints (the Anchor decoder's BNs converted by the caller). */
export interface OpeningCurve extends Reserves {
  openingStatus: number;
  windowEndSlot: bigint;
  batchCapTokens: bigint;
  batchGrossLamports: bigint;
  batchDepositors: bigint;
  batchTokensOut: bigint;
  batchSpentLamports: bigint;
  /** SOL per limit step (index = step); missing or all zeros on a curve from before limit prices. */
  batchStepLamports?: readonly bigint[];
  /** The creator's dev buy still to be claimed (0 once it is). */
  devDepositLamports?: bigint;
  /** Slot of the cross (0 before it). */
  openedSlot?: bigint;
}

/** The wallet's deposit account; a claimed deposit's account is closed, so `null` after a claim. */
export interface MyDeposit {
  lamports: bigint;
  claimed: boolean;
  /** Its limit step; `OPENING_NO_LIMIT_STEP` (or missing) for no limit. Later deposits must use the same one. */
  limitStep?: number;
}

export type OpeningPanel =
  | { phase: "none" }
  | {
      phase: "window";
      slotsLeft: bigint;
      countdown: string;
      total: bigint;
      depositors: bigint;
      /** Average price if the window closed now, lamports per million whole tokens (0 with no deposits). */
      lamportsPerMillion: bigint;
      /** The most anyone can pay on average: the price of buying the whole cap. */
      worstLamportsPerMillion: bigint;
      /** Price of the first token, lamports per million whole tokens. */
      launchLamportsPerMillion: bigint;
      mine: bigint;
      /** The limit step the next deposit uses: the wallet's own once it has deposited, else the one picked. */
      limitStep: number;
      /** True when the wallet has deposited already, so its limit can't change. */
      limitLocked: boolean;
      /** What the amount typed in would get if the window closed now (null when nothing is typed). */
      preview: DepositPreview | null;
    }
  | { phase: "due"; total: bigint; depositors: bigint; mine: bigint }
  | {
      phase: "crossed";
      lamportsPerMillion: bigint;
      tokensOut: bigint;
      /** The wallet's unclaimed share, or null when it has none (never deposited, or already claimed). */
      mine: { deposit: bigint; tokens: bigint; refund: bigint } | null;
      /** The creator's unclaimed dev share, when this is the creator's wallet. */
      dev: { deposit: bigint; tokens: bigint; refund: bigint } | null;
      /** Slots until the curve takes sells (0 once it does). */
      sellSlotsLeft: bigint;
    };

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** `m:ss` for the slots left, at ~400 ms a slot. */
export function countdown(slotsLeft: bigint): string {
  const s = Number((slotsLeft * BigInt(SLOT_MS) + 999n) / 1000n);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const validStep = (s: number | undefined) => (s !== undefined && Number.isInteger(s) && s >= 0 && s < OPENING_LIMIT_STEPS ? s : OPENING_NO_LIMIT_STEP);

/**
 * The panel for `c` at `slot`. `typed` is the deposit being typed in, in lamports (0 for none), and
 * `pickedStep` the limit step picked in the form (no limit by default).
 */
export function openingPanel(c: OpeningCurve, slot: bigint, mine: MyDeposit | null, typed: bigint, pickedStep: number = OPENING_NO_LIMIT_STEP, creator = false): OpeningPanel {
  const deposited = mine && !mine.claimed ? mine.lamports : 0n;
  const myStep = validStep(mine?.limitStep);
  if (c.openingStatus === OPENING_CROSSED) {
    const out = c.batchTokensOut;
    const totals = stepTotals(c.batchGrossLamports, c.batchStepLamports);
    const share = deposited > 0n && c.batchGrossLamports > 0n && deposited <= totals[myStep]
      ? { deposit: deposited, ...claimAmountsAt(deposited, myStep, totals, c.batchSpentLamports, out) }
      : null;
    const opens = (c.openedSlot ?? 0n) + SELL_PAUSE_SLOTS;
    const devDeposit = creator ? c.devDepositLamports ?? 0n : 0n;
    let dev = null;
    // The dev buy has no limit price: it shares as the top step does.
    if (devDeposit > 0n && devDeposit <= totals[OPENING_NO_LIMIT_STEP]) {
      const got = claimAmountsAt(devDeposit, OPENING_NO_LIMIT_STEP, totals, c.batchSpentLamports, out);
      dev = { deposit: devDeposit, tokens: got.tokens < MAX_DEV_BUY_TOKENS ? got.tokens : MAX_DEV_BUY_TOKENS, refund: got.refund };
    }
    return { phase: "crossed", tokensOut: out, lamportsPerMillion: out === 0n ? 0n : ceilDiv(c.batchSpentLamports * PRICE_UNITS, out), mine: share, dev, sellSlotsLeft: slot < opens ? opens - slot : 0n };
  }
  if (c.openingStatus !== OPENING_WINDOW) return { phase: "none" };
  if (slot >= c.windowEndSlot) return { phase: "due", total: c.batchGrossLamports, depositors: c.batchDepositors, mine: deposited };
  const limitLocked = deposited > 0n;
  const limitStep = limitLocked ? myStep : validStep(pickedStep);
  const steps = c.batchStepLamports ?? [];
  const now = c.batchGrossLamports > 0n ? previewDeposit(c, c.batchGrossLamports, c.batchCapTokens, 0n, undefined, { steps, step: OPENING_NO_LIMIT_STEP }) : null;
  const preview = typed > 0n ? previewDeposit(c, c.batchGrossLamports, c.batchCapTokens, typed, undefined, { steps, step: limitStep }) : null;
  const worst = worstLamportsPerMillion(c, c.batchCapTokens);
  const left = c.windowEndSlot - slot;
  return {
    phase: "window",
    slotsLeft: left,
    countdown: countdown(left),
    total: c.batchGrossLamports,
    depositors: c.batchDepositors,
    lamportsPerMillion: now?.lamportsPerMillion ?? 0n,
    worstLamportsPerMillion: worst,
    launchLamportsPerMillion: ceilDiv(c.virtualSol * PRICE_UNITS, c.virtualTokens),
    mine: deposited,
    limitStep,
    limitLocked,
    preview,
  };
}

/** What a holder reads while selling is paused (the sell button, the card and a refused sell). */
export const sellPauseText = (slotsLeft: bigint): string => `Selling opens in ${countdown(slotsLeft)}`;
/** Said before anyone deposits. */
export const SELL_PAUSE_NOTE = "Selling stays closed for about 2 minutes after the batch crosses; buying and claims stay open.";

/** Lamports as SOL with up to 4 decimals. */
export function solText(lamports: bigint): string {
  return `${(Number(lamports) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 })} SOL`;
}

/** Base units (6 decimals) as whole tokens, no decimals. */
export function tokenText(units: bigint): string {
  return (units / ONE_TOKEN).toLocaleString("en-US");
}

/** A price in lamports per million whole tokens, shown as SOL per token like the rest of the page. */
export function priceText(lamportsPerMillion: bigint): string {
  return `${(Number(lamportsPerMillion) / 1e15).toExponential(3)} SOL`;
}

/** `price` as a multiple of the launch price, e.g. "1.43x". */
export function multipleText(price: bigint, launch: bigint): string {
  return launch === 0n ? "–" : `${(Number(price) / Number(launch)).toFixed(2)}x`;
}
