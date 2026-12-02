/**
 * HTTP routes of the PAPER perps API (mounted by the social server under /paper). Every body is JSON and carries `paper: true`.
 * Sign-in, rate limits and CORS are the social server's own (this handler runs after them, for an authenticated wallet).
 *
 * PUBLIC (no sign-in; the social server's per-IP limit still applies): the read-only market preview, see `isPublicPaperRoute`:
 *   GET /paper/markets, GET /paper/markets/:id, GET /paper/seasons, GET /paper/leaderboard.
 * An anonymous caller gets the public view of a market (no `room`, no creator wallet, no vault budget / engine internals) and no `me` on the
 * leaderboard. Anonymous answers are built from a shared snapshot cached for PAPER_PUBLIC_CACHE_MS (default 4 s), so any amount of anonymous
 * traffic costs one build per interval: no RPC or DB work per request. Everything else (account, orders, positions, trades, LP, vault,
 * stats, status, every write) answers 401 without a sign-in.
 *
 *   POST /paper/markets/resolve {mint}       SEARCH ANY COIN (resolve.ts): finds the deepest SOL pool of the token on a supported venue, verifies it on chain and adds it as an
 *                                            on-demand external market (signed in), or only previews it (anonymous, stricter limit). Answers {market, state: warming|ready|preview,
 *                                            etaSec, venue, pool, solLiquidity, added} or a refusal (422 no_sol_pool / unsupported_venue / low_liquidity / pool_unusable, 429 add_limit, 503 on_demand_full)
 *   GET  /paper/status                       crank health, capMult (PAPER_CAP_MULT), rpc: per-provider RPC health (hostnames only; null when not configured), external: per-pool health of the external markets (null when off), hyperliquid: health of the Hyperliquid markets (null when off)
 *   GET  /paper/account                      cash, equity (cash + positions + LP + cash reserved by open limit orders, `openOrdersCash`), PnL, positions, LP, top-up state
 *   POST /paper/topup                        daily top-up (capped, see PAPER_TOPUP_*)
 *   GET  /paper/markets?q&limit&offset       every launch token and every external market (external: true, venue) with its paper market state and quotes; q matches mint, symbol or name
 *                                            rows carry change1h / change24h (fraction strings, null while the history is too short)
 *   GET  /paper/markets/:mint?range=1h|24h   adds room: {long, short: {maxSizeUsd, limit}} for a signed-in caller, and candles: [[tMs, open, high, low, close], ...]
 *                                            (1-minute candles of the last 1h (default) or 24h, at most 1,440; prices Q64 strings in the market's unit)
 *   POST /paper/orders                       {mint, side: long|short, action: open|increase|reduce|close, collateral, size, acceptablePriceQ64 | referencePriceQ64 + slippageBps,
 *                                             stopLossQ64?, takeProfitQ64?}; or a limit order {type: "limit", action: open|increase, collateral, size, limitPriceQ64, expiresInSec?, stopLossQ64?, takeProfitQ64?}
 *   GET  /paper/positions
 *   PATCH /paper/positions/:mint/:side       {stopLossQ64?, takeProfitQ64?} Q64 levels (null clears; a long's SL below the mark, TP above; a short the reverse)
 *   GET  /paper/seasons                      the current season (with secondsLeft) and past ones: windows computed from PAPER_SEASON_START / PAPER_SEASON_DAYS
 *   GET  /paper/orders?status=open|all       the caller's resting limit orders (open by default)
 *   DELETE /paper/orders/:id                 cancel a limit order; its collateral returns to cash
 *   GET  /paper/delisted                     {markets: the 50 most recently delisted markets (drained / unusable / inactive pools), mine: the caller's positions that were VOIDED in the last 30 days (zero PnL, margin and fees returned)}; docs/delisting.md
 *   GET  /paper/trades?limit&before          the caller's trade log
 *   GET  /paper/vault                        the LP vault
 *   GET  /paper/lp                           the caller's LP position and withdrawal request
 *   POST /paper/lp/deposit {amount}
 *   POST /paper/lp/withdraw/request {shares | "all"}
 *   POST /paper/lp/withdraw/cancel
 *   POST /paper/lp/withdraw/complete
 *   GET  /paper/leaderboard?metric=pnl|roi|winrate&season=current|<index>|all&limit    (legacy: window=24h|7d|all when no season is given)
 *   GET  /paper/stats                        analytics: per market and overall
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { isWallet } from "../social/siws.js";
import { isHlMint } from "./hyperliquid.js";
/** A paper market id: a Solana token address, or `hl:<NAME>` (a Hyperliquid market). */
/** A path segment, percent-decoded once (`hl%3ABTC` -> `hl:BTC`); a malformed escape stays as it is and then fails validation. */
const seg = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };
const isMint = (s: unknown): s is string => isWallet(s) || isHlMint(s);
import { HISTORY_RANGES, PaperError, PaperService, parseUsdc, type HistoryRange, type OrderRequest } from "./service.js";

/** The routes anyone may GET without signing in (the signed-out preview). Everything else needs a wallet. */
export const isPublicPaperRoute = (method: string, path: string): boolean =>
  (method === "GET" && (path === "/paper/markets" || path === "/paper/seasons" || path === "/paper/leaderboard" || /^\/paper\/markets\/[^/]+$/.test(path)))
  || (method === "POST" && path === "/paper/markets/resolve"); // anonymous: a read-only preview under a stricter limit

/** A small answer cache: one build per key per `ttlMs`, concurrent callers share it, and it never holds more than `max` keys. */
class TtlCache {
  private m = new Map<string, { at: number; v: Promise<unknown> }>();
  constructor(private ttlMs: number, private nowMs: () => number, private max = 512) {}
  get<T>(key: string, make: () => T | Promise<T>): Promise<T> {
    const now = this.nowMs(), hit = this.m.get(key);
    if (hit && now - hit.at < this.ttlMs) return hit.v as Promise<T>;
    const v = Promise.resolve().then(make);
    v.catch(() => { if (this.m.get(key)?.v === v) this.m.delete(key); }); // a failure is not cached
    this.m.delete(key); this.m.set(key, { at: now, v });
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value as string);
    return v;
  }
}
export interface PaperHandlerOptions { /** how long an anonymous answer is reused (default PAPER_PUBLIC_CACHE_MS or 4000; 0 turns the cache off) */ publicCacheMs?: number; nowMs?: () => number }

export interface PaperContext {
  req: IncomingMessage; res: ServerResponse; /** the signed-in wallet; null for an anonymous call to a public route */ me: string | null; path: string; method: string; url: URL;
  /** the caller's address as the social server sees it (the per-IP limits' key); anonymous resolve previews are limited by it */ ip?: string;
  readJson: () => Promise<Record<string, unknown>>;
  send: (status: number, body: unknown) => void;
  /** Seconds to wait when the caller is over the write limit, else 0. */
  limitWrite: () => number;
}
export type PaperHandler = (c: PaperContext) => Promise<void>;

const bad = (code: string, message: string) => new PaperError(400, code, message);
const methodNotAllowed = () => new PaperError(405, "method_not_allowed", "Method not allowed.");
const big = (v: unknown, field: string): bigint => {
  if (typeof v !== "string" || !/^\d{1,40}$/.test(v)) throw bad("invalid_price", `${field} must be a decimal integer string.`);
  return BigInt(v);
};
const intParam = (v: string | null, def: number, min: number, max: number, name: string) => {
  if (v === null || v === "") return def;
  if (!/^\d{1,9}$/.test(v) || Number(v) < min) throw bad("invalid_param", `${name} must be an integer from ${min}.`);
  return Math.min(Number(v), max);
};
const KNOWN = ["mint", "side", "action", "collateral", "size", "acceptablePriceQ64", "referencePriceQ64", "slippageBps", "type", "limitPriceQ64", "expiresInSec", "stopLossQ64", "takeProfitQ64"];
const level = (v: unknown, field: string): bigint | null => (v === null || v === undefined ? null : big(v, field));

export function parseOrder(b: Record<string, unknown>): OrderRequest {
  for (const k of Object.keys(b)) if (!KNOWN.includes(k)) throw bad("unknown_field", `Unknown field: ${k.slice(0, 40)}`);
  if (!isMint(b.mint)) throw bad("invalid_mint", "mint must be a token address.");
  if (b.side !== "long" && b.side !== "short") throw bad("invalid_side", "side must be long or short.");
  if (b.action !== "open" && b.action !== "increase" && b.action !== "reduce" && b.action !== "close") throw bad("invalid_action", "action must be open, increase, reduce or close.");
  const o: OrderRequest = { mint: b.mint, side: b.side === "long" ? 0 : 1, action: b.action };
  if (b.action === "open" || b.action === "increase") {
    o.collateral = parseUsdc(b.collateral, "collateral");
    o.sizeUsd = parseUsdc(b.size, "size");
  } else if (b.action === "reduce") {
    o.sizeUsd = parseUsdc(b.size, "size");
  }
  if (b.type !== undefined && b.type !== "market" && b.type !== "limit") throw bad("invalid_type", "type must be market or limit.");
  if (b.type === "limit") {
    if (b.action !== "open" && b.action !== "increase") throw bad("invalid_action", "A limit order opens or increases a position.");
    o.type = "limit";
    if (b.limitPriceQ64 === undefined) throw bad("invalid_price", "A limit order needs limitPriceQ64.");
    o.limitPriceQ64 = big(b.limitPriceQ64, "limitPriceQ64");
    if (b.expiresInSec !== undefined) {
      if (typeof b.expiresInSec !== "number" || !Number.isInteger(b.expiresInSec)) throw bad("invalid_expiry", "expiresInSec must be an integer.");
      o.expiresInSec = b.expiresInSec;
    }
  } else if (b.limitPriceQ64 !== undefined || b.expiresInSec !== undefined) throw bad("unknown_field", "limitPriceQ64 and expiresInSec are for type: \"limit\".");
  if (b.stopLossQ64 !== undefined) o.stopLossQ64 = level(b.stopLossQ64, "stopLossQ64");
  if (b.takeProfitQ64 !== undefined) o.takeProfitQ64 = level(b.takeProfitQ64, "takeProfitQ64");
  if (b.acceptablePriceQ64 !== undefined) o.acceptablePriceQ64 = big(b.acceptablePriceQ64, "acceptablePriceQ64");
  if (b.referencePriceQ64 !== undefined) o.referencePriceQ64 = big(b.referencePriceQ64, "referencePriceQ64");
  if (b.slippageBps !== undefined) {
    if (typeof b.slippageBps !== "number" || !Number.isInteger(b.slippageBps)) throw bad("invalid_slippage", "slippageBps must be an integer.");
    o.slippageBps = b.slippageBps;
  }
  return o;
}

const parseRange = (v: string | null): HistoryRange => {
  if (v === null || v === "") return "1h";
  if (!Object.prototype.hasOwnProperty.call(HISTORY_RANGES, v)) throw bad("invalid_param", "range must be 1h or 24h.");
  return v as HistoryRange;
};
/** Does a market row match the search text (symbol, name, exact mint, or "hl" / "hyperliquid" for the Hyperliquid markets)? */
const rowMatches = (r: Record<string, unknown>, q: string): boolean => {
  const needle = q.toLowerCase();
  return String(r.symbol ?? "").toLowerCase().includes(needle) || String(r.name ?? "").toLowerCase().includes(needle) || r.mint === q || (r.hyperliquid === true && (needle === "hyperliquid" || needle === "hl"));
};

export function createPaperHandler(svc: PaperService, ho: PaperHandlerOptions = {}): PaperHandler {
  const envMs = Number(process.env.PAPER_PUBLIC_CACHE_MS);
  const pub = new TtlCache(ho.publicCacheMs ?? (Number.isInteger(envMs) && envMs >= 0 && process.env.PAPER_PUBLIC_CACHE_MS ? envMs : 4_000), ho.nowMs ?? Date.now);
  return async (c) => {
    const { path, method, url } = c;
    if (!c.me && !isPublicPaperRoute(method, path)) throw new PaperError(401, "unauthorized", "Sign in required.");
    const me = c.me as string; // non-null on every route below that is not public; the public ones check `c.me` themselves
    const need = (m: string) => { if (method !== m) throw methodNotAllowed(); };
    const write = () => {
      const wait = c.limitWrite();
      if (wait) throw new PaperError(429, "rate_limited", "Too many requests.");
    };
    const ok = (body: unknown) => c.send(200, body);

    if (path === "/paper/status") { need("GET"); return ok({ paper: true, enabled: true, lastCrankMs: svc.lastCrankMs(), capMult: svc.cfg.capMult, external: svc.externalStatus(), rpc: svc.rpcStatus(), hyperliquid: svc.hyperliquidStatus() }); }
    if (path === "/paper/account") { need("GET"); return ok(svc.summary(me)); }
    if (path === "/paper/positions") { need("GET"); return ok({ paper: true, positions: svc.summary(me).positions }); }
    let pm = /^\/paper\/positions\/([^/]+)\/(long|short)$/.exec(path);
    if (pm) {
      need("PATCH"); write();
      const pmint = seg(pm[1]);
      if (!isMint(pmint)) throw bad("invalid_mint", "mint must be a token address.");
      const b = await c.readJson();
      for (const k of Object.keys(b)) if (k !== "stopLossQ64" && k !== "takeProfitQ64") throw bad("unknown_field", `Unknown field: ${k.slice(0, 40)}`);
      if (b.stopLossQ64 === undefined && b.takeProfitQ64 === undefined) throw bad("invalid_trigger", "Give stopLossQ64 and/or takeProfitQ64 (null clears one).");
      return ok(await svc.setTriggers(me, pmint, pm[2] === "long" ? 0 : 1, {
        ...(b.stopLossQ64 !== undefined ? { stopLossQ64: level(b.stopLossQ64, "stopLossQ64") } : {}), ...(b.takeProfitQ64 !== undefined ? { takeProfitQ64: level(b.takeProfitQ64, "takeProfitQ64") } : {}),
      }));
    }
    if (path === "/paper/delisted") { need("GET"); return ok(svc.delisted(me)); }
    if (path === "/paper/topup") { need("POST"); write(); return ok(svc.topup(me)); }
    if (path === "/paper/markets/resolve") {
      need("POST");
      if (c.me) write();
      const b = await c.readJson();
      for (const k of Object.keys(b)) if (k !== "mint") throw bad("unknown_field", `Unknown field: ${k.slice(0, 40)}`);
      if (typeof b.mint !== "string" || !isWallet(b.mint)) throw bad("invalid_mint", "mint must be a Solana token address.");
      return ok(await svc.resolveMarket(b.mint, c.me ? { wallet: me } : { ip: c.ip ?? "unknown" }));
    }
    if (path === "/paper/markets") {
      need("GET");
      const q = url.searchParams.get("q") ?? undefined, limit = intParam(url.searchParams.get("limit"), 100, 1, 500, "limit"), offset = intParam(url.searchParams.get("offset"), 0, 0, 1_000_000, "offset");
      if (q !== undefined && q.length > 64) throw bad("invalid_param", "q is at most 64 characters.");
      if (c.me) return ok(svc.markets({ q, limit, offset }));
      // anonymous: filter and page the shared snapshot (built at most once per interval), never the service
      const snap = await pub.get("markets", () => svc.publicSnapshot());
      const rows = q ? snap.rows.filter((r) => rowMatches(r as Record<string, unknown>, q)) : snap.rows;
      return ok({ paper: true, total: q ? rows.length : snap.total, markets: rows.slice(offset, offset + limit) });
    }
    let m = /^\/paper\/markets\/([^/]+)$/.exec(path);
    if (m) {
      need("GET");
      const mmint = seg(m[1]);
      if (!isMint(mmint)) throw bad("invalid_mint", "mint must be a token address.");
      const range = parseRange(url.searchParams.get("range"));
      if (c.me) return ok(await svc.marketDetail(mmint, me, range));
      if (!svc.hasMarket(mmint)) throw new PaperError(404, "unknown_market", "Unknown token."); // an address the service has never listed costs nothing (no RPC read)
      return ok(await pub.get(`market|${mmint}|${range}`, async () => PaperService.publicView(await svc.marketDetail(mmint, undefined, range))));
    }
    if (path === "/paper/orders") {
      if (method === "GET") {
        const st = url.searchParams.get("status") ?? "open";
        if (st !== "open" && st !== "all") throw bad("invalid_param", "status must be open or all.");
        return ok(svc.orders(me, st === "all"));
      }
      need("POST"); write(); return ok(await svc.order(me, parseOrder(await c.readJson())));
    }
    const om = /^\/paper\/orders\/(\d{1,12})$/.exec(path);
    if (om) { need("DELETE"); write(); return ok(svc.cancelOrder(me, Number(om[1]))); }
    if (path === "/paper/trades") {
      need("GET");
      const before = url.searchParams.get("before");
      if (before !== null && before !== "" && !/^\d{1,15}$/.test(before)) throw bad("invalid_cursor", "Invalid cursor.");
      return ok(svc.trades(me, intParam(url.searchParams.get("limit"), 50, 1, 200, "limit"), before ? Number(before) : null));
    }
    if (path === "/paper/vault") { need("GET"); return ok(svc.vaultView()); }
    if (path === "/paper/lp") { need("GET"); return ok(svc.lp(me)); }
    if (path === "/paper/lp/deposit") { need("POST"); write(); return ok(svc.lpDeposit(me, parseUsdc((await c.readJson()).amount, "amount"))); }
    if (path === "/paper/lp/withdraw/request") {
      need("POST"); write();
      const s = (await c.readJson()).shares;
      let shares: bigint | "all";
      if (s === "all") shares = "all";
      else if (typeof s === "string" && /^\d{1,20}$/.test(s)) shares = BigInt(s);
      else throw bad("invalid_shares", 'shares must be a decimal integer string or "all".');
      return ok(svc.lpRequest(me, shares));
    }
    if (path === "/paper/lp/withdraw/cancel") { need("POST"); write(); return ok(svc.lpCancel(me)); }
    if (path === "/paper/lp/withdraw/complete") { need("POST"); write(); return ok(svc.lpComplete(me)); }
    if (path === "/paper/leaderboard") {
      need("GET");
      const metric = url.searchParams.get("metric") ?? "pnl", window = url.searchParams.get("window"), season = url.searchParams.get("season");
      if (metric !== "pnl" && metric !== "roi" && metric !== "winrate") throw bad("invalid_param", "metric must be pnl, roi or winrate.");
      if (window !== null && window !== "24h" && window !== "7d" && window !== "all") throw bad("invalid_param", "window must be 24h, 7d or all.");
      if (season !== null && !/^(current|all|\d{1,6})$/.test(season)) throw bad("invalid_param", "season must be current, all, or a season index.");
      const limit = intParam(url.searchParams.get("limit"), 25, 1, 100, "limit");
      if (c.me) return ok(svc.leaderboard(metric, season === null ? window : null, limit, me, season ?? undefined));
      // anonymous: the top 100 of each board is built once per interval and sliced to the asked size (a public board has no `me`)
      const board = await pub.get(`board|${metric}|${season === null ? `w:${window ?? ""}` : `s:${season}`}`, () => svc.leaderboard(metric, season === null ? window : null, 100, undefined, season ?? undefined));
      return ok({ ...board, leaders: board.leaders.slice(0, limit) });
    }
    if (path === "/paper/seasons") { need("GET"); return ok(svc.seasons()); }
    if (path === "/paper/stats") { need("GET"); return ok(svc.stats()); }
    throw new PaperError(404, "not_found", "Not found.");
  };
}
