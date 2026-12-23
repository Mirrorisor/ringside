/**
 * The price of a Pyth-priced ZK market, read the way the program reads it (programs/ringside_zk_perps/src/state.rs `current_mark`, and
 * `ringside_perps::pyth::read_price`). The market pins Pyth's sponsored feed account for its feed id (push oracle, shard 0): the keeper
 * reads that account to plan, and passes it as the one remaining account of every instruction that needs a price.
 *
 * The age check (published at most 120 s before the chain's time, and not more than 5 s after it) needs the chain's clock, so it is made
 * when planning (`planActions`), not here.
 */
import { PublicKey } from "@solana/web3.js";

export const PYTH_RECEIVER = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
export const PYTH_PUSH_ORACLE = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
/** `ringside_perps::pyth::MAX_AGE_SECONDS`: a price published longer ago than this is stale. */
export const PYTH_MAX_AGE_SECS = 120;
/** `ringside_zk_perps::PYTH_FILL_MAX_AGE_SECS`: fills (open and close) and forfeits take only a price published at most this long ago. */
export const PYTH_FILL_MAX_AGE_SECS = 30;
/** A price published more than this after the chain's time is refused too (clock drift allowance). */
export const PYTH_MAX_FUTURE_SECS = 5;
/** `ringside_perps::pyth::MAX_CONF_BPS`: the confidence interval may be at most 2% of the price. */
export const PYTH_MAX_CONF_BPS = 200n;
const PRICE_UPDATE_V2_DISC = [34, 241, 35, 99, 157, 126, 244, 205];
const PRICE_UPDATE_V2_MIN_LEN = 133;
const PRICE_BITS = 96n;

/** The sponsored feed account the program pins: the push oracle's PDA with seeds [shard u16 LE, feed id]. */
export function pythFeedAccount(feedId: Uint8Array, shard = 0): PublicKey {
  if (feedId.length !== 32) throw new Error("a Pyth feed id is 32 bytes");
  const s = Buffer.alloc(2);
  s.writeUInt16LE(shard);
  return PublicKey.findProgramAddressSync([s, Buffer.from(feedId)], PYTH_PUSH_ORACLE)[0];
}

/** The feed id as Hermes spells it ("0x" and 64 hex digits). */
export const feedIdHex = (feedId: Uint8Array): string => `0x${Buffer.from(feedId).toString("hex")}`;

/** `pyth_q64`: price * 10^exponent as Q64, or null when it is not positive or falls outside [1, 2^96). */
export function pythQ64(price: bigint, exponent: number): bigint | null {
  if (price <= 0n || !Number.isInteger(exponent)) return null;
  let q: bigint;
  if (exponent >= 0) {
    if (exponent >= 39) return null; // 10^39 overflows a u128 in the program
    const whole = price * 10n ** BigInt(exponent);
    if (whole >= 1n << (PRICE_BITS - 64n)) return null;
    q = whole << 64n;
  } else {
    // The program divides by u128::MAX when 10^|exponent| overflows, which leaves 0 for any i64 price.
    if (-exponent > 38) return null;
    q = (price << 64n) / 10n ** BigInt(-exponent);
  }
  return q >= 1n && q < 1n << PRICE_BITS ? q : null;
}

/** A usable Pyth price: the Q64 mark, the slot it was posted at and the unix time it was published. */
export interface PythMark { markQ64: bigint; markSlot: number; markTs: number }
export type PythRead = { ok: true; mark: PythMark } | { ok: false; reason: "missing" | "bad" };

/**
 * Parses the feed account. "missing": no account, or not owned by the Pyth receiver. "bad": anything the program refuses with
 * BadPriceAccount or BadMark (wrong layout, not fully verified, another feed, a price that is not positive, a confidence interval
 * over 2% of the price, or a price outside the mark range). Staleness is checked when planning.
 */
export function readPythMark(info: { owner: PublicKey; data: Uint8Array } | null | undefined, feedId: Uint8Array): PythRead {
  if (!info || !info.owner.equals(PYTH_RECEIVER)) return { ok: false, reason: "missing" };
  const d = Buffer.from(info.data);
  if (d.length < PRICE_UPDATE_V2_MIN_LEN || PRICE_UPDATE_V2_DISC.some((x, i) => d[i] !== x)) return { ok: false, reason: "bad" };
  if (d[40] !== 1) return { ok: false, reason: "bad" }; // only Full verification
  if (!d.subarray(41, 73).equals(Buffer.from(feedId))) return { ok: false, reason: "bad" };
  const price = d.readBigInt64LE(73), conf = d.readBigUInt64LE(81), exponent = d.readInt32LE(89);
  const publishTime = d.readBigInt64LE(93), postedSlot = d.readBigUInt64LE(125);
  if (price <= 0n || conf * 10_000n > price * PYTH_MAX_CONF_BPS) return { ok: false, reason: "bad" };
  const q = pythQ64(price, exponent);
  if (q === null) return { ok: false, reason: "bad" };
  return { ok: true, mark: { markQ64: q, markSlot: Number(postedSlot), markTs: Number(publishTime) } };
}

/** True when a price published at `publishTs` passes the program's age check at chain time `now`. */
export const pythFresh = (publishTs: number, now: number): boolean => now - publishTs <= PYTH_MAX_AGE_SECS && publishTs <= now + PYTH_MAX_FUTURE_SECS;
