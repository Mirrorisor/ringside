/**
 * Where the trading page gets a market's price. A market priced by its authority keeps its mark in the market account. A Pyth-priced market
 * keeps none: the program reads the sponsored Pyth feed account named by the market's feed id, so the page reads that same account, and every
 * instruction that reads the price (request_open, refresh) must be passed it as its first remaining account. No DOM here.
 */
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2.js";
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

/** The perps market a launch-priced market (`perpsMarket` source) reads its anchor from, or null for any other source. */
export function perpsLaunchKey(raw: { priceSource?: Record<string, unknown> | null }): PublicKey | null {
  const pm = raw.priceSource?.perpsMarket as ArrayLike<unknown>[] | undefined;
  return pm ? (pm[0] as unknown as PublicKey) : null;
}

/**
 * The accounts every price-reading instruction on a decoded market account is passed (request_open, refresh, request_close): the Pyth feed
 * for a Pyth market, the perps market for a launch market, none otherwise. One function for all of them, so they cannot drift.
 */
export const marketPriceRemaining = (raw: { priceSource?: Record<string, unknown> | null }): PublicKey[] => {
  const perps = perpsLaunchKey(raw);
  return perps ? [perps] : priceRemaining(pagePriceSource(raw));
};

// ringside_perps `Market` (Anchor account): 8-byte discriminator, mint, curve, creator, then tier (u8).
const PERPS_CURVE_AT = 8 + 32;
const PERPS_TIER_AT = 8 + 32 + 32 + 32;
const CRANK_FUNDING_DISC = sha256(new TextEncoder().encode("global:crank_funding")).subarray(0, 8);

/**
 * `crank_funding` on the perps program (permissionless): rolls the market's anchor to the current window. A launch-market close must follow it in
 * the same transaction, because the program refuses a stale anchor (`StaleAnchor`). Only a Tier 0 market is built here: a graduated one also needs
 * its four pool accounts, which the page does not know, so it is refused in plain words instead of sending a transaction that would fail.
 */
export function perpsCrankIx(perpsProgram: PublicKey, perpsMarket: PublicKey, perpsMarketData: Uint8Array): TransactionInstruction {
  if (perpsMarketData[PERPS_TIER_AT] !== 0) throw new Error("This market has moved to its pool; closing it from this page is not available yet.");
  const curve = new PublicKey(perpsMarketData.subarray(PERPS_CURVE_AT, PERPS_CURVE_AT + 32));
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], perpsProgram);
  return new TransactionInstruction({
    programId: perpsProgram,
    keys: [
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: perpsMarket, isSigner: false, isWritable: true },
      { pubkey: curve, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(CRANK_FUNDING_DISC),
  });
}

/**
 * What a close request needs besides its own accounts: the price accounts, and for a launch market the perps crank to put in front of it
 * (`pre`). `readAccount` returns the perps market account's data. Empty `pre` for every other source.
 */
export async function closePriceAccess(
  raw: { priceSource?: Record<string, unknown> | null },
  perpsProgram: PublicKey,
  readAccount: (key: PublicKey) => Promise<Uint8Array | null>,
): Promise<{ remaining: PublicKey[]; pre: TransactionInstruction[] }> {
  const remaining = marketPriceRemaining(raw);
  const perps = perpsLaunchKey(raw);
  if (!perps) return { remaining, pre: [] };
  const data = await readAccount(perps);
  if (!data) throw new Error(COPY.priceUnavailable);
  return { remaining, pre: [perpsCrankIx(perpsProgram, perps, data)] };
}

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
