/**
 * Hyperliquid candle backfill: `POST <HL_API_URL> {"type":"candleSnapshot","req":{"coin","interval","startTime","endTime"}}` answers an array of
 * {t, T, o, h, l, c, v, n, s, i} with string prices; `t` is the candle's open time in ms. Read once per market after a start (and only when the
 * recorded history does not already reach back that far), one request at a time, `gapMs` apart, so majors have a 24 h and 7 d chart at once.
 * The history is display only; nothing here prices or settles anything.
 */
import { decimalToQ64, isHlMint, HL_PREFIX, HL_NAME_RE } from "./hyperliquid.js";
import { DAY_MS, MINUTE_MS, MIN15_MS, WEEK_MS, type Candle, type PriceHistory, type Res } from "./history.js";

/** The candles of a candleSnapshot answer (invalid entries skipped; at most 5,000). Throws for anything that is not an array. */
export function parseCandleSnapshot(json: unknown): Candle[] {
  if (!Array.isArray(json)) throw new Error("candleSnapshot: expected an array");
  const out: Candle[] = [];
  for (const e of json.slice(0, 5_000)) {
    if (typeof e !== "object" || e === null) continue;
    const r = e as Record<string, unknown>;
    if (typeof r.t !== "number" || !Number.isFinite(r.t) || r.t <= 0) continue;
    const o = decimalToQ64(String(r.o)), h = decimalToQ64(String(r.h)), l = decimalToQ64(String(r.l)), c = decimalToQ64(String(r.c));
    if (o === null || h === null || l === null || c === null || typeof r.o !== "string" || typeof r.h !== "string" || typeof r.l !== "string" || typeof r.c !== "string") continue;
    out.push({ t: r.t, o, h, l, c });
  }
  return out;
}
export type HlPost = (url: string, body: string) => Promise<unknown>;
export const hlPostDefault: HlPost = async (url, body) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Hyperliquid answered ${res.status}`);
  const text = await res.text();
  if (text.length > 2_000_000) throw new Error("Hyperliquid answer too large");
  return JSON.parse(text);
};
export interface BackfillOptions { apiUrl: string; post?: HlPost; sleep?: (ms: number) => Promise<void>; gapMs?: number; nowMs?: () => number; log?: (m: string) => void }

/** The requests one market needs: 15-minute candles for 7 d and 1-minute candles for 24 h, each only when the recorded history starts later than that. */
export function backfillPlan(history: PriceHistory, mint: string, now: number): { interval: "1m" | "15m"; res: Res; start: number }[] {
  const plan: { interval: "1m" | "15m"; res: Res; start: number }[] = [];
  const f15 = history.firstT(mint, 15), f1 = history.firstT(mint, 1);
  if (f15 === null || f15 > now - WEEK_MS + 2 * MIN15_MS) plan.push({ interval: "15m", res: 15, start: now - WEEK_MS });
  if (f1 === null || f1 > now - DAY_MS + 5 * MINUTE_MS) plan.push({ interval: "1m", res: 1, start: now - DAY_MS });
  return plan;
}
/** Backfills the named `hl:` markets one after another. Never throws; a market that fails is skipped (logged). Returns the candles added. */
export async function backfillHl(history: PriceHistory, mints: string[], o: BackfillOptions): Promise<number> {
  const post = o.post ?? hlPostDefault, sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), gap = o.gapMs ?? 1_200, now = o.nowMs ?? Date.now;
  let calls = 0, added = 0;
  for (const mint of mints) {
    if (!isHlMint(mint)) continue;
    const coin = mint.slice(HL_PREFIX.length);
    if (!HL_NAME_RE.test(coin)) continue;
    for (const p of backfillPlan(history, mint, now())) {
      if (calls++ > 0) await sleep(gap);
      try {
        const t = now();
        const json = await post(o.apiUrl, JSON.stringify({ type: "candleSnapshot", req: { coin, interval: p.interval, startTime: p.start, endTime: t } }));
        added += history.backfill(mint, p.res, parseCandleSnapshot(json));
      } catch (e) { o.log?.(`[paper] hyperliquid backfill ${coin} ${p.interval} failed: ${(e as Error).message.slice(0, 100)}`); }
    }
  }
  return added;
}
