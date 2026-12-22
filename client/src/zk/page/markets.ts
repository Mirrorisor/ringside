/**
 * The pilot page's market list. It comes from the social service (`GET /zk/markets`, which lists exactly ZK_MARKETS and reads each market from chain);
 * if that endpoint is off or fails, the page falls back to the one market configured at build time (VITE_ZK_MARKET). No DOM here.
 */
import type { MarketEntry, MarketView } from "./state.js";
import { MAJOR_PARAMS } from "../pilot-params.js";

type Fetch = (url: string, init?: { signal: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;
/** How long a request for the market list may take before the page treats it as failed and asks again later. */
const LIST_TIMEOUT_MS = 10_000;

/** Market ids the program accepts (u32). Anything else in a response is dropped. */
const isId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;
const COIN = /^[A-Za-z0-9._-]{1,16}$/;

/** Decides whether an endpoint entry's `address` is acceptable for its `id`. */
export type EndpointGuard = (id: number, address: unknown) => boolean;

/**
 * The guard for `/zk/markets`: an entry is kept only if its address is exactly the market PDA of its id (`derive`, the page's program id). Anything
 * else is dropped and `warn` is called once per distinct (id, address), not on every retry. The warning names the id and address, never more.
 */
export function endpointGuard(derive: (id: number) => string, warn: (message: string) => void): EndpointGuard {
  const seen = new Set<string>();
  return (id, address) => {
    if (typeof address === "string" && address === derive(id)) return true;
    const key = `${id}:${String(address).slice(0, 64)}`;
    if (!seen.has(key)) { seen.add(key); warn(`Ignoring market ${id} from the social service: its address is not this program's market account for that id.`); }
    return false;
  };
}

/**
 * The usable markets of a `/zk/markets` response: available ones with a valid id and coin, each id once, and (with a `guard`) an address that is
 * the market PDA of the id. Unknown shapes give an empty list.
 */
export function parseMarkets(json: unknown, guard?: EndpointGuard): MarketEntry[] {
  const list = (json as { markets?: unknown } | null)?.markets;
  if (!Array.isArray(list)) return [];
  const seen = new Set<number>();
  const out: MarketEntry[] = [];
  for (const m of list as Record<string, unknown>[]) {
    if (!m || typeof m !== "object" || m.available !== true || !isId(m.id) || typeof m.coin !== "string" || !COIN.test(m.coin) || seen.has(m.id)) continue;
    if (guard && !guard(m.id, m.address)) continue;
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

/**
 * `complete` is false (so the list is asked for again) when it came from the fallback, or the service reported a listed market as unavailable
 * (or it was dropped by the guard). `fromService` is true only when `markets` is the service's own list.
 */
export interface LoadedMarkets { markets: MarketEntry[]; complete: boolean; fromService: boolean }
/**
 * The build's own market, before (or without) the service's list. With a service to ask it is only read, so existing positions stay manageable:
 * it is not listed, and no open is offered on it.
 */
export const startMarkets = (base: string, fallback: MarketEntry[]): MarketEntry[] => (base ? fallback.map((m) => ({ ...m, discovered: true as const })) : fallback);

export async function loadMarketsInfo(base: string, fallback: MarketEntry[], f?: Fetch, guard?: EndpointGuard): Promise<LoadedMarkets> {
  const fell = { markets: startMarkets(base, fallback), complete: false, fromService: false };
  if (!base) return fell;
  try {
    const r = await (f ?? ((u: string, init?: { signal: AbortSignal }) => fetch(u, init)))(`${base}/zk/markets`, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    if (r.status !== 200) return fell;
    const json = await r.json();
    const list = parseMarkets(json, guard);
    const all = (json as { markets?: unknown[] }).markets;
    return list.length ? { markets: list, complete: Array.isArray(all) && all.length === list.length, fromService: true } : fell;
  } catch { return fell; }
}

/**
 * The list to dispatch after a load, or null for none. The first load may fall back; a retry only replaces the list when it came from the service,
 * so a failed retry never swaps a service list for the single configured market.
 */
export function listUpdate(first: boolean, info: LoadedMarkets): MarketEntry[] | null {
  if (!info.markets.length) return null;
  return info.fromService || first ? info.markets : null;
}

/**
 * The market id of an account's market that is not in the page's list. Reads the id out of the account at `address` (`readId`; Anchor's `fetch` checks
 * the account's discriminator but not its owner, so nothing is assumed about who owns it) and accepts it only if the market PDA derived from that id
 * (`derive`) is the very address the account names. That equality is the guard: only the program can create an account at its own PDA.
 * Remembers answers in `known` (also negative ones, so a bad address is not re-read every poll). A read that fails (RPC trouble) is not a verdict
 * on the address: it is remembered for 60 s in `failures` (address -> time of the failure, ms) and then tried again. Never throws.
 */
export const RESOLVE_RETRY_MS = 60_000;
export async function resolveMarketId(
  address: string, known: Map<string, number | null>, readId: (address: string) => Promise<number | null>, derive: (id: number) => string,
  failures: Map<string, number> = new Map(), now: () => number = Date.now,
): Promise<number | null> {
  if (known.has(address)) return known.get(address)!;
  const failedAt = failures.get(address);
  if (failedAt !== undefined && now() - failedAt < RESOLVE_RETRY_MS) return null;
  let id: number | null = null;
  try {
    const got = await readId(address);
    if (got !== null && isId(got) && derive(got) === address) id = got;
  } catch { failures.set(address, now()); return null; }
  failures.delete(address);
  known.set(address, id);
  return id;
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

/**
 * True when the page may open a position on a market whose on-chain authority is `authority`. `expected` is VITE_ZK_AUTHORITY: the key the
 * operator runs the market with (it posts the marks and decides every payout). Empty means the build did not pin one, so nothing is checked.
 */
export function marketOwnerOk(authority: string, expected: string): boolean {
  return expected === "" || authority === expected;
}

/** Majors (priced from Hyperliquid) keep the SOL pilot's parameters; every other market is a memecoin with the stricter tier. */
export const MAJOR_COINS: readonly string[] = ["SOL", "BTC", "ETH"];
/** By the server's coin label. Display fallback only, while a market's params are still loading: see `isMemecoinMarket`. */
export const isMemecoin = (coin: string): boolean => !MAJOR_COINS.includes(coin.toUpperCase());

/**
 * Is this a memecoin-tier market? Decided from the params read from chain, not from the label the server gives it: a market whose max leverage is below
 * the major tier's (`MAJOR_PARAMS.maxLev` 5; the memecoin tier is 3), or whose price band is wider than the major tier's (1%; the memecoin tier is 2%), is not a major, so its mark-risk note is shown. A label never hides the note.
 * While the params are loading (`view` null) the label decides, for display only.
 */
export function isMemecoinMarket(view: Pick<MarketView, "maxLev" | "bandBps"> | null | undefined, label: string): boolean {
  return view ? view.maxLev < MAJOR_PARAMS.maxLev || view.bandBps > MAJOR_PARAMS.bandBps : isMemecoin(label);
}

/**
 * The privacy meter's line for a market: how many positions are open in it now against the market's own minimum. Side and size stay private
 * either way; with fewer open positions a new one is simply easier to tell apart from the rest. `null` when the counts are unknown.
 */
export function privacyLine(openAccounts: number | undefined, minPrivatePositions: number | undefined): { text: string; enough: boolean } | null {
  if (!Number.isSafeInteger(openAccounts) || !Number.isSafeInteger(minPrivatePositions) || openAccounts! < 0 || minPrivatePositions! < 0) return null;
  const n = openAccounts!, min = minPrivatePositions!;
  const open = `${n} open position${n === 1 ? "" : "s"}`;
  return n >= min
    ? { enough: true, text: `${open}: enough for yours to blend in (this market aims for ${min} or more).` }
    : { enough: false, text: `${open}: fewer than the ${min} this market aims for, so a new position is easier to tell apart. Side and size still stay private.` };
}
