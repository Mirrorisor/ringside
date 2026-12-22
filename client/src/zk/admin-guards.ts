import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import { MARK_MOVE_BPS_CAP } from "./keeper.js";

/**
 * Guards of scripts/zk-market-admin.mjs `final-mark`: refuse a mark that looks like a typo or that would overwrite a live feed, unless forced.
 * The jump limit is the program's per-update bound (`MAX_MARK_MOVE_BPS`, 20%), the same constant the keeper clamps to: a bigger move cannot be
 * one `set_mark` anyway. With `--force` the script walks to a farther target in several bounded updates.
 */
export const MAX_MARK_JUMP = Number(MARK_MOVE_BPS_CAP) / 10_000;
const Q64 = 2 ** 64;

/** The mark as a USD number (display and the sanity ratio only; never sent anywhere). */
export function markUsd(markQ64: bigint): number { return Number(markQ64) / Q64; }

/** Returns the reason to refuse, or null. `usd` is the requested price; the others are read from the market account. */
export function finalMarkRefusal(o: { usd: number; currentMarkQ64: bigint; markSlot: bigint; slot: bigint; maxMarkAgeSlots: bigint; force: boolean }): string | null {
  if (o.force) return null;
  const cur = markUsd(o.currentMarkQ64);
  if (cur > 0 && Math.abs(o.usd / cur - 1) > MAX_MARK_JUMP) return `${o.usd} USD is more than ${MAX_MARK_JUMP * 100}% away from the current mark (${cur}), more than one set_mark may move: check --market-id and --usd, or pass --force to walk there in bounded steps`;
  if (o.slot - o.markSlot <= o.maxMarkAgeSlots) return `the current mark is fresh (${o.slot - o.markSlot} slots old, a feed or keeper is still posting it): pass --force to overwrite it`;
  return null;
}

/**
 * LP capital the program lets the authority withdraw: all of it above the larger of the payout reserve and the open-interest bound. Once that is
 * gone, any new open fails one of the two checks, which is how opens are blocked on a build with no pause (docs/zk-bls12381-cutover.md).
 */
export function lpWithdrawable(m: { lpCapital: bigint; liablePayoutTotal: bigint; liableTierTotal: bigint; maxLev: number; oiInsuranceMultBps: bigint }): bigint {
  const mult = m.oiInsuranceMultBps;
  const oi = m.liableTierTotal === 0n ? 0n : (m.liableTierTotal * BigInt(m.maxLev) * 10_000n + mult - 1n) / mult;
  const floor = oi > m.liablePayoutTotal ? oi : m.liablePayoutTotal;
  return m.lpCapital > floor ? m.lpCapital - floor : 0n;
}

/**
 * Reads a keypair file (a JSON array of secret-key bytes) for the admin scripts. A file that cannot be read at all (missing, no permission, a directory)
 * is "cannot read <flag> file"; one that can be read but is not a keypair is "<flag> file is not a JSON byte array". Neither message, nor anything
 * attached to the error, carries the path's error text or any of the file's contents. `read` is injectable for tests.
 */
export function readKeypairFile(path: string, flag: string, read: (p: string, enc: "utf8") => string = readFileSync): Keypair {
  let text: string;
  try { text = read(path, "utf8"); } catch { throw new Error(`cannot read ${flag} file`); }
  try { return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(text))); } catch { throw new Error(`${flag} file is not a JSON byte array`); }
}
