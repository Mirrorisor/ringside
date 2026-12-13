/**
 * What the launch page shows for a launch's opening batch, worked out from the curve, the slot and
 * the wallet's own deposit. Pure and import-free apart from the maths, so the browser bundle and the
 * tests share it.
 */
import {
  ONE_TOKEN, OPENING_CROSSED, PRICE_UNITS, OPENING_WINDOW, claimAmounts, previewDeposit, worstLamportsPerMillion, type DepositPreview, type Reserves,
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
/** The cap the launch page sets: 40% of the curve supply, the cap decided on 11 Dec 2026. */
export const LAUNCH_CAP_BPS = 4_000;
/** Smallest deposit the program takes (`MIN_OPENING_DEPOSIT_LAMPORTS`), mainnet and devnet builds. */
export const MIN_DEPOSIT_LAMPORTS = { mainnet: 10_000_000n, devnet: 1_000_000n } as const;

/** The curve fields the panel needs, as bigints (the Anchor decoder's BNs converted by the caller). */
export interface OpeningCurve extends Reserves {
  openingStatus: number;
  windowEndSlot: bigint;
  batchCapTokens: bigint;
  batchGrossLamports: bigint;
  batchDepositors: bigint;
  batchTokensOut: bigint;
  batchSpentLamports: bigint;
}

/** The wallet's deposit account; a claimed deposit's account is closed, so `null` after a claim. */
export interface MyDeposit {
  lamports: bigint;
  claimed: boolean;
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
    };

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** `m:ss` for the slots left, at ~400 ms a slot. */
export function countdown(slotsLeft: bigint): string {
  const s = Number((slotsLeft * BigInt(SLOT_MS) + 999n) / 1000n);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The panel for `c` at `slot`. `typed` is the deposit being typed in, in lamports (0 for none). */
export function openingPanel(c: OpeningCurve, slot: bigint, mine: MyDeposit | null, typed: bigint): OpeningPanel {
  const deposited = mine && !mine.claimed ? mine.lamports : 0n;
  if (c.openingStatus === OPENING_CROSSED) {
    const out = c.batchTokensOut;
    const share = deposited > 0n && c.batchGrossLamports > 0n
      ? { deposit: deposited, ...claimAmounts(deposited, c.batchGrossLamports, c.batchSpentLamports, out) }
      : null;
    return { phase: "crossed", tokensOut: out, lamportsPerMillion: out === 0n ? 0n : ceilDiv(c.batchSpentLamports * PRICE_UNITS, out), mine: share };
  }
  if (c.openingStatus !== OPENING_WINDOW) return { phase: "none" };
  if (slot >= c.windowEndSlot) return { phase: "due", total: c.batchGrossLamports, depositors: c.batchDepositors, mine: deposited };
  const now = c.batchGrossLamports > 0n ? previewDeposit(c, c.batchGrossLamports, c.batchCapTokens, 0n) : null;
  const preview = typed > 0n ? previewDeposit(c, c.batchGrossLamports, c.batchCapTokens, typed) : null;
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
    preview,
  };
}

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
