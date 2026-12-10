/**
 * The pilot page's market list. It comes from the social service (`GET /zk/markets`, which lists exactly ZK_MARKETS and reads each market from chain);
 * if that endpoint is off or fails, the page falls back to the one market configured at build time (VITE_ZK_MARKET). No DOM here.
 */
import type { MarketEntry } from "./state.js";

type Fetch = (url: string) => Promise<{ status: number; json(): Promise<unknown> }>;

/** Market ids the program accepts (u32). Anything else in a response is dropped. */
const isId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;
const COIN = /^[A-Za-z0-9._-]{1,16}$/;

/** The usable markets of a `/zk/markets` response: available ones with a valid id and coin, each id once. Unknown shapes give an empty list. */
export function parseMarkets(json: unknown): MarketEntry[] {
  const list = (json as { markets?: unknown } | null)?.markets;
  if (!Array.isArray(list)) return [];
  const seen = new Set<number>();
  const out: MarketEntry[] = [];
  for (const m of list as Record<string, unknown>[]) {
    if (!m || typeof m !== "object" || m.available !== true || !isId(m.id) || typeof m.coin !== "string" || !COIN.test(m.coin) || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push({ id: m.id, coin: m.coin.toUpperCase(), ...(typeof m.address === "string" ? { address: m.address } : {}) });
  }
  return out;
}

/** The single configured market (`VITE_ZK_MARKET` + `VITE_ZK_COIN`), or none if it is not a valid id. */
export function fallbackMarkets(marketId: string, coin: string): MarketEntry[] {
  const t = marketId.trim();
  const id = Number(t);
  return t !== "" && isId(id) ? [{ id, coin: coin.trim().toUpperCase() || "SOL" }] : [];
}

/** The markets to offer: the social service's list when it gives at least one, else the fallback. `base` empty means the social service is off. Never throws. */
export async function loadMarkets(base: string, fallback: MarketEntry[], f?: Fetch): Promise<MarketEntry[]> {
  if (!base) return fallback;
  try {
    const r = await (f ?? ((u: string) => fetch(u)))(`${base}/zk/markets`);
    if (r.status !== 200) return fallback;
    const list = parseMarkets(await r.json());
    return list.length ? list : fallback;
  } catch { return fallback; }
}

/** Majors (priced from Hyperliquid) keep the SOL pilot's parameters; every other market is a memecoin with the stricter tier. */
export const MAJOR_COINS: readonly string[] = ["SOL", "BTC", "ETH"];
export const isMemecoin = (coin: string): boolean => !MAJOR_COINS.includes(coin.toUpperCase());
