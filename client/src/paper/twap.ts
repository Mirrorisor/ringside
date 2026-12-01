/**
 * The service-side time-weighted average shared by the sampled price sources (external pools in external.ts, Hyperliquid in hyperliquid.ts).
 * Neither has an on-chain oracle, so the service keeps its own TWAP from the samples it takes: 300 s like prices.ts' pool window.
 */
import { POOL_TWAP_SECONDS } from "../perps/pool.js";

export const TWAP_WINDOW_MS = Number(POOL_TWAP_SECONDS) * 1000;
export const MIN_SAMPLE_GAP_MS = 1_000;

/**
 * Time-weighted average of the service's own samples over the last `windowMs`. Each sample's price holds until the next one (never
 * extended past the newest sample). `coveredMs` is how much of the window the history spans; the market is warming until it is full.
 * Samples closer together than `minGapMs` are dropped, so API-driven reads cannot flood it.
 */
export class TwapRing {
  private t: number[] = [];
  private p: bigint[] = [];
  constructor(readonly windowMs: number = TWAP_WINDOW_MS, readonly minGapMs: number = MIN_SAMPLE_GAP_MS) {}
  get length() { return this.t.length; }
  get lastMs(): number | null { return this.t.length ? this.t[this.t.length - 1] : null; }
  clear() { this.t = []; this.p = []; }
  add(tMs: number, priceQ64: bigint): boolean {
    const last = this.lastMs;
    if (last !== null && tMs - last < this.minGapMs) return false;
    if (priceQ64 <= 0n) return false;
    this.t.push(tMs); this.p.push(priceQ64);
    // Keep one sample at or before the window start (it prices the start of the window); drop everything older.
    const start = tMs - this.windowMs;
    let keep = 0;
    for (let i = 0; i < this.t.length; i++) if (this.t[i] <= start) keep = i;
    if (keep > 0) { this.t.splice(0, keep); this.p.splice(0, keep); }
    if (this.t.length > 2_000) { this.t.splice(0, this.t.length - 2_000); this.p.splice(0, this.p.length - 2_000); }
    return true;
  }
  /** `[twap, coveredMs]` over the window ending at the newest sample, or null when empty. */
  twap(): [bigint, number] | null {
    const n = this.t.length;
    if (!n) return null;
    const end = this.t[n - 1], start = end - this.windowMs;
    const from = Math.max(this.t[0], start);
    if (end === from) return [this.p[n - 1], 0];
    let sum = 0n;
    for (let i = 0; i < n - 1; i++) {
      const a = Math.max(this.t[i], from), b = this.t[i + 1];
      if (b > a) sum += this.p[i] * BigInt(b - a);
    }
    return [sum / BigInt(end - from), end - from];
  }
}
