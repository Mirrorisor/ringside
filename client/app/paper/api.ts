import { SOCIAL } from "../social/config";
import { clearToken, getToken } from "../social/auth";

/** Client of the social server's /paper API (simulation only). Error bodies are `{ paper, error: { code, message } }`. */
export class PaperApiError extends Error {
  constructor(message: string, public status: number, public code?: string) { super(message); }
}
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function call(path: string, opts: { method?: string; body?: unknown; root?: string } = {}): Promise<Json> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const token = getToken("social");
  if (token) headers.authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`${SOCIAL}${opts.root ?? "/paper"}${path}`, { method: opts.method ?? "GET", headers, signal: AbortSignal.timeout(20_000), body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  } catch { throw new PaperApiError("Paper service unreachable. Check your connection and try again.", 0); }
  const text = await res.text();
  let data: Json = {};
  try { data = text ? JSON.parse(text) : {}; } catch { /* non-JSON */ }
  if (res.status === 401) clearToken();
  if (!res.ok) {
    const e = data?.error;
    const msg = typeof e?.message === "string" ? e.message : typeof e === "string" ? e : `Request failed (${res.status})`;
    throw new PaperApiError(msg, res.status, typeof e?.code === "string" ? e.code : undefined);
  }
  return data;
}
const enc = encodeURIComponent;
const post = (path: string, body: unknown = {}) => call(path, { method: "POST", body });

export const paperApi = {
  status: () => call("/status"),
  account: () => call("/account"),
  /** One market with its candles for `range` (5m, 1h, 6h, 24h or 7d; 1-minute candles up to 24h, 15-minute ones for 7d). Public: works without a sign-in. */
  market: (mint: string, range = "1h") => call(`/markets/${enc(mint)}?range=${enc(range)}`),
  /** Search every paper market (Ringside launches and external pools) by mint, symbol or name. */
  markets: (q: string, limit = 12) => call(`/markets?limit=${limit}&q=${enc(q)}`),
  /** Search any coin: finds the deepest SOL pool of a token, checks it on chain and (signed in) adds it as a market; anonymous callers get a preview. Works without a sign-in. */
  resolve: (mint: string) => post("/markets/resolve", { mint }),
  /** `body` is one order: {mint, side, action, collateral?, size?, referencePriceQ64, slippageBps}. The server refuses unknown fields. */
  order: (body: Record<string, unknown>) => post("/orders", body),
  topup: () => post("/topup"),
  /** The caller's resting limit orders: open ones, or the last 50 of every status. */
  orders: (all = false) => call(all ? "/orders?status=all" : "/orders"),
  cancelOrder: (id: number) => call(`/orders/${enc(String(id))}`, { method: "DELETE" }),
  /** Sets or clears a position's stop-loss / take-profit: {stopLossQ64?, takeProfitQ64?} Q64 strings, null clears. */
  setTriggers: (mint: string, side: string, body: Record<string, string | null>) => call(`/positions/${enc(mint)}/${enc(side)}`, { method: "PATCH", body }),
  trades: (limit = 50) => call(`/trades?limit=${limit}`),
  /** Markets delisted lately (drained / unusable / inactive pools) and the caller's voided positions (sign-in required). */
  delisted: () => call("/delisted"),
  lp: () => call("/lp"),
  lpDeposit: (amount: string) => post("/lp/deposit", { amount }),
  lpRequest: (shares: string) => post("/lp/withdraw/request", { shares }),
  lpCancel: () => post("/lp/withdraw/cancel"),
  lpComplete: () => post("/lp/withdraw/complete"),
  /** `season`: "current", a past season's index, or "all". */
  leaderboard: (metric: string, season: string) => call(`/leaderboard?metric=${enc(metric)}&season=${enc(season)}&limit=50`),
  seasons: () => call("/seasons"),
  /** The caller's own profile from the social server ({public, allowCopy, hideFromLeaderboard, ...}); private by default (docs/privacy.md). */
  me: () => call("/me", { root: "" }),
  /** Changes privacy settings: any of {public, allowCopy, hideFromLeaderboard} (booleans). allowCopy needs public. */
  putMe: (body: Record<string, unknown>) => call("/me", { method: "PUT", body, root: "" }),
  stats: () => call("/stats"),
  /** Growth: the caller's invite link and counts (sign-in required). */
  invite: () => call("/invite", { root: "/social" }),
  /** Today's daily challenge with its top 10 (public; adds `me` when signed in). */
  challenge: () => call("/challenge"),
  /** Winners of the previous days, most recent first (public). */
  challengeHistory: (days = 7) => call(`/challenge/history?days=${days}`),
  /** The ready-to-post winner text for a finished day. Admin wallets only: everyone else gets 403. */
  challengePost: (date: string) => call(`/challenge/post?date=${enc(date)}`),
  /** Aggregate admin statistics (our own database only). Admin wallets only: everyone else gets 403, so the page probes it once and quietly. */
  adminStats: () => call("/admin/stats"),
};

/**
 * Is the paper API there? Every /paper route needs a sign-in, but a server with PAPER_ENABLED=0 answers 404 before checking it.
 * So: 404 = off; 401 = on (and we are not signed in); 200 with enabled = on. Anything else (network, 5xx) = off.
 */
export async function probePaper(): Promise<boolean> {
  try {
    const headers: Record<string, string> = {};
    const token = getToken("social");
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${SOCIAL}/paper/status`, { headers, signal: AbortSignal.timeout(8_000) });
    if (res.status === 401) return true;
    if (!res.ok) return false;
    const d = (await res.json()) as Json;
    return d?.enabled === true;
  } catch { return false; }
}
