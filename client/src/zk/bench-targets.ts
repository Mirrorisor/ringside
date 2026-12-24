// The bar phone proving is held to (phone proving plan, PR 1). Two phone classes, from the plan's decision 1: a Seeker-class Android and an
// iPhone 13-class phone must be fast ("mid"); a 4 GB budget Android must still work ("budget"). The numbers are the plan's targets, set on
// BN254 before the proofs moved to BLS12-381 and not changed since; docs/zk-proving-bench.md records how real phones compare.
import type { BenchReport } from "./bench.js";

export type PhoneClass = "mid" | "budget";
export const PHONE_CLASSES: readonly PhoneClass[] = ["mid", "budget"];

/** Warm proof time, seconds, per circuit. */
export const WARM_TARGET_S: Record<PhoneClass, Record<"open" | "refresh" | "settle", number>> = {
  mid: { open: 0.3, refresh: 0.2, settle: 0.2 },
  budget: { open: 1.5, refresh: 1, settle: 1 },
};
/** The plan's watchtower ladder is 160 to 280 refresh proofs; the target is for 280. */
export const LADDER_RUNGS = 280;
export const LADDER_TARGET_S: Record<PhoneClass, number> = { mid: 40, budget: 240 };

export interface TargetCheck { what: string; measuredS: number; targetS: number; pass: boolean }

/**
 * Compares a report with one phone class's targets. Warm proofs use the median warm time. A ladder of LADDER_RUNGS proofs or more is judged
 * on its measured time, scaled to LADDER_RUNGS. A shorter one is projected from the slower of its median and its last ten proofs, so a
 * phone that slows down as it heats up is judged on that.
 */
export function checkTargets(r: BenchReport, cls: PhoneClass): TargetCheck[] {
  const out: TargetCheck[] = [];
  for (const c of r.circuits) {
    const targetS = WARM_TARGET_S[cls][c.circuit];
    const measuredS = c.warmMedianMs / 1000;
    out.push({ what: `${c.circuit} warm`, measuredS, targetS, pass: measuredS < targetS });
  }
  if (r.ladder) {
    const full = r.ladder.count >= LADDER_RUNGS;
    const perProofMs = Math.max(r.ladder.medianMs, r.ladder.lastTenMedianMs);
    const measuredS = (full ? r.ladder.totalMs * (LADDER_RUNGS / r.ladder.count) : perProofMs * LADDER_RUNGS) / 1000;
    const targetS = LADDER_TARGET_S[cls];
    out.push({ what: `${LADDER_RUNGS}-proof ladder${r.ladder.count === LADDER_RUNGS ? "" : ` (projected from ${r.ladder.count})`}`, measuredS, targetS, pass: measuredS < targetS });
  }
  return out;
}

const fmt = (x: number): string => (x < 10 ? x.toFixed(2) : x.toFixed(0));
/** One markdown line per check, for the bench page and docs/zk-proving-bench.md. */
export function targetLines(r: BenchReport, cls: PhoneClass): string[] {
  return checkTargets(r, cls).map((t) => `- ${t.what}: ${fmt(t.measuredS)} s against under ${fmt(t.targetS)} s (${cls} phones): ${t.pass ? "meets it" : "misses it"}`);
}
