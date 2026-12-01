/**
 * HTTP routes of the PAPER perps API (mounted by the social server under /paper). Every body is JSON and carries `paper: true`.
 * Sign-in, rate limits and CORS are the social server's own (this handler runs after them, for an authenticated wallet).
 *
 *   GET  /paper/status                       crank health, capMult (PAPER_CAP_MULT), external: per-pool health of the external markets (null when off)
 *   GET  /paper/account                      cash, equity, PnL, positions, LP, top-up state
 *   POST /paper/topup                        daily top-up (capped, see PAPER_TOPUP_*)
 *   GET  /paper/markets?q&limit&offset       every launch token and every external market (external: true, venue) with its paper market state and quotes; q matches mint, symbol or name
 *   GET  /paper/markets/:mint                adds room: {long, short: {maxSizeUsd, limit}} for the caller
 *   POST /paper/orders                       {mint, side: long|short, action: open|increase|reduce|close, collateral, size, acceptablePriceQ64 | referencePriceQ64 + slippageBps}
 *   GET  /paper/positions
 *   GET  /paper/trades?limit&before          the caller's trade log
 *   GET  /paper/vault                        the LP vault
 *   GET  /paper/lp                           the caller's LP position and withdrawal request
 *   POST /paper/lp/deposit {amount}
 *   POST /paper/lp/withdraw/request {shares | "all"}
 *   POST /paper/lp/withdraw/cancel
 *   POST /paper/lp/withdraw/complete
 *   GET  /paper/leaderboard?metric=pnl|roi|winrate&window=24h|7d|all&limit
 *   GET  /paper/stats                        analytics: per market and overall
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { isWallet } from "../social/siws.js";
import { PaperError, parseUsdc, type OrderRequest, type PaperService } from "./service.js";

export interface PaperContext {
  req: IncomingMessage; res: ServerResponse; me: string; path: string; method: string; url: URL;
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
const KNOWN = ["mint", "side", "action", "collateral", "size", "acceptablePriceQ64", "referencePriceQ64", "slippageBps"];

export function parseOrder(b: Record<string, unknown>): OrderRequest {
  for (const k of Object.keys(b)) if (!KNOWN.includes(k)) throw bad("unknown_field", `Unknown field: ${k.slice(0, 40)}`);
  if (!isWallet(b.mint)) throw bad("invalid_mint", "mint must be a token address.");
  if (b.side !== "long" && b.side !== "short") throw bad("invalid_side", "side must be long or short.");
  if (b.action !== "open" && b.action !== "increase" && b.action !== "reduce" && b.action !== "close") throw bad("invalid_action", "action must be open, increase, reduce or close.");
  const o: OrderRequest = { mint: b.mint, side: b.side === "long" ? 0 : 1, action: b.action };
  if (b.action === "open" || b.action === "increase") {
    o.collateral = parseUsdc(b.collateral, "collateral");
    o.sizeUsd = parseUsdc(b.size, "size");
  } else if (b.action === "reduce") {
    o.sizeUsd = parseUsdc(b.size, "size");
  }
  if (b.acceptablePriceQ64 !== undefined) o.acceptablePriceQ64 = big(b.acceptablePriceQ64, "acceptablePriceQ64");
  if (b.referencePriceQ64 !== undefined) o.referencePriceQ64 = big(b.referencePriceQ64, "referencePriceQ64");
  if (b.slippageBps !== undefined) {
    if (typeof b.slippageBps !== "number" || !Number.isInteger(b.slippageBps)) throw bad("invalid_slippage", "slippageBps must be an integer.");
    o.slippageBps = b.slippageBps;
  }
  return o;
}

export function createPaperHandler(svc: PaperService): PaperHandler {
  return async (c) => {
    const { path, method, me, url } = c;
    const need = (m: string) => { if (method !== m) throw methodNotAllowed(); };
    const write = () => {
      const wait = c.limitWrite();
      if (wait) throw new PaperError(429, "rate_limited", "Too many requests.");
    };
    const ok = (body: unknown) => c.send(200, body);

    if (path === "/paper/status") { need("GET"); return ok({ paper: true, enabled: true, lastCrankMs: svc.lastCrankMs(), capMult: svc.cfg.capMult, external: svc.externalStatus() }); }
    if (path === "/paper/account") { need("GET"); return ok(svc.summary(me)); }
    if (path === "/paper/positions") { need("GET"); return ok({ paper: true, positions: svc.summary(me).positions }); }
    if (path === "/paper/topup") { need("POST"); write(); return ok(svc.topup(me)); }
    if (path === "/paper/markets") {
      need("GET");
      return ok(svc.markets({ q: url.searchParams.get("q") ?? undefined, limit: intParam(url.searchParams.get("limit"), 100, 1, 500, "limit"), offset: intParam(url.searchParams.get("offset"), 0, 0, 1_000_000, "offset") }));
    }
    let m = /^\/paper\/markets\/([^/]+)$/.exec(path);
    if (m) {
      need("GET");
      if (!isWallet(m[1])) throw bad("invalid_mint", "mint must be a token address.");
      return ok(await svc.marketDetail(m[1], me));
    }
    if (path === "/paper/orders") { need("POST"); write(); return ok(await svc.order(me, parseOrder(await c.readJson()))); }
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
      const metric = url.searchParams.get("metric") ?? "pnl", window = url.searchParams.get("window") ?? "7d";
      if (metric !== "pnl" && metric !== "roi" && metric !== "winrate") throw bad("invalid_param", "metric must be pnl, roi or winrate.");
      if (window !== "24h" && window !== "7d" && window !== "all") throw bad("invalid_param", "window must be 24h, 7d or all.");
      return ok(svc.leaderboard(metric, window, intParam(url.searchParams.get("limit"), 25, 1, 100, "limit"), me));
    }
    if (path === "/paper/stats") { need("GET"); return ok(svc.stats()); }
    throw new PaperError(404, "not_found", "Not found.");
  };
}
