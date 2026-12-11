/** Guards of scripts/zk-market-admin.mjs `final-mark`: refuse a mark that looks like a typo or that would overwrite a live feed, unless forced. */
export const MAX_MARK_JUMP = 0.5;
const Q64 = 2 ** 64;

/** The mark as a USD number (display and the sanity ratio only; never sent anywhere). */
export function markUsd(markQ64: bigint): number { return Number(markQ64) / Q64; }

/** Returns the reason to refuse, or null. `usd` is the requested price; the others are read from the market account. */
export function finalMarkRefusal(o: { usd: number; currentMarkQ64: bigint; markSlot: bigint; slot: bigint; maxMarkAgeSlots: bigint; force: boolean }): string | null {
  if (o.force) return null;
  const cur = markUsd(o.currentMarkQ64);
  if (cur > 0 && Math.abs(o.usd / cur - 1) > MAX_MARK_JUMP) return `${o.usd} USD is more than ${MAX_MARK_JUMP * 100}% away from the current mark (${cur}): check --market-id and --usd, or pass --force`;
  if (o.slot - o.markSlot <= o.maxMarkAgeSlots) return `the current mark is fresh (${o.slot - o.markSlot} slots old, a feed or keeper is still posting it): pass --force to overwrite it`;
  return null;
}
