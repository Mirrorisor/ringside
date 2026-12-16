/**
 * Where the trading page gets a market's price. A market priced by its authority keeps its mark in the market account. A Pyth-priced market
 * keeps none: the program reads the sponsored Pyth feed account named by the market's feed id, so the page reads that same account, and every
 * instruction that reads the price (request_open, refresh) must be passed it as its first remaining account. No DOM here.
 */
import type { PublicKey } from "@solana/web3.js";
import { pythFeedAccount, pythFresh, readPythMark } from "../pythmark.js";
import { COPY } from "./copy.js";

/** "market": the mark is in the market account (authority-priced, and any source this page does not read itself). "pyth": the feed account. */
export type PagePriceSource = { kind: "market" } | { kind: "pyth"; feedId: Uint8Array; account: PublicKey };

/** The price source of a decoded market account (Anchor's `{ authority: {} }` / `{ pyth: [feedId] }` / `{ perpsMarket: [key] }`). */
export function pagePriceSource(raw: { priceSource?: Record<string, unknown> | null }): PagePriceSource {
  const py = raw.priceSource?.pyth as ArrayLike<number>[] | undefined;
  if (!py) return { kind: "market" };
  const feedId = Uint8Array.from(py[0] as ArrayLike<number>);
  if (feedId.length !== 32 || feedId.every((b) => b === 0)) throw new Error(COPY.priceUnavailable);
  return { kind: "pyth", feedId, account: pythFeedAccount(feedId) };
}

/** The accounts a price-reading instruction takes after its own: the feed account for a Pyth market, none otherwise. */
export const priceRemaining = (s: PagePriceSource): PublicKey[] => (s.kind === "pyth" ? [s.account] : []);

/** The same accounts for a decoded market account: what every price-reading instruction on it is passed (request_open, refresh, request_close). */
export const marketPriceRemaining = (raw: { priceSource?: Record<string, unknown> | null }): PublicKey[] => priceRemaining(pagePriceSource(raw));

/** The accounts to fetch along with the market to price it. */
export const priceAccounts = priceRemaining;

export type PageMark = { ok: true; markQ64: bigint; markTs?: number } | { ok: false; message: string };

/**
 * The mark a trade on this market is priced at. A market-priced market gives its own `markQ64`. A Pyth market gives the feed account's price,
 * and is refused with plain copy when the account is missing, holds a price the program refuses (wrong feed, not fully verified, too wide a
 * confidence, out of range), or is older than the program accepts at `now` (the chain's time, in unix seconds).
 */
export function pageMark(
  src: PagePriceSource,
  marketMarkQ64: bigint,
  feed: { owner: PublicKey; data: Uint8Array } | null | undefined,
  now: number,
): PageMark {
  if (src.kind === "market") return { ok: true, markQ64: marketMarkQ64 };
  const r = readPythMark(feed, src.feedId);
  if (!r.ok || !pythFresh(r.mark.markTs, now)) return { ok: false, message: COPY.priceUnavailable };
  return { ok: true, markQ64: r.mark.markQ64, markTs: r.mark.markTs };
}
