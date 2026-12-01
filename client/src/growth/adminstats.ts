/**
 * Admin statistics for the paper app, computed ONLY from our own SQLite database (no third-party scripts, no cookies, no per-visitor tracking).
 * Served by GET /paper/admin/stats to the wallets in PAPER_ADMIN_WALLETS (see routes.ts). Aggregates only: the one place a person appears is the
 * top-5 traders list, as the display name and short wallet that the leaderboards already show (private profiles are left out).
 *
 * Definitions (all days are calendar days in the challenge time zone, PAPER_CHALLENGE_TZ, default Australia/Perth; `daily` is the last 30, oldest first):
 *   signIns            wallets whose first-ever sign-in (users.first_seen) fell on the day
 *   activeTraders      distinct wallets that placed a limit order (paper_orders.created_ts) or had a fill (paper_trades.ts) that day
 *   tradesOpened       fills of kind "open" (a new position; adding to a position is not counted)
 *   tradesClosed       closing fills: close, partial reduce, liquidation, ADL (same definition as the leaderboards)
 *   volumeUsd          sum of the notional size of every fill that day
 *   liquidations       fills of kind "liquidation"
 *   challengeEntrants  distinct wallets with at least one closing fill that day (closing a trade is what puts a wallet in the day's challenge)
 * Every range query hits an index (paper_trades.ts, paper_orders.created_ts, users.first_seen); the answer is cached for CACHE_MS.
 * Everything is paper: there is no real money anywhere in these numbers.
 */
import type { DatabaseSync } from "node:sqlite";
import { fromJson, lpAssets, type Market, type Vault } from "../paper/engine.js";
import { addDays, dayWindow, localDate, shortWallet } from "./challenge.js";

export const ADMIN_CACHE_MS = 60_000;
export const ADMIN_DAYS = 30;
const CLOSING = "'reduce', 'close', 'liquidation', 'adl'";
const usd = (micro: number | bigint) => Math.round(Number(micro) / 1e4) / 100; // micro-USDC to dollars with 2 decimals

export interface AdminDay { date: string; signIns: number; activeTraders: number; tradesOpened: number; tradesClosed: number; volumeUsd: number; liquidations: number; challengeEntrants: number }
export type MarketType = "ringside" | "external" | "hyperliquid";
export interface AdminStatsView {
  paper: true; asOf: number; tz: string; today: string; cached: boolean;
  totals: { signedInUsers: number; accounts: number; withTrade: number; withClosedTrades: number; minClosedTrades: number };
  daily: AdminDay[];
  topMarkets: { symbol: string; type: MarketType; volumeUsd: number; trades: number; traders: number }[];
  topTraders: { displayName: string; shortWallet: string; pnlUsd: number; trades: number }[];
  invites: { linksCreated: number; claims: number; counted: number; active: number };
  vault: { tvlUsd: number; lpPnlUsd: number; lpHolders: number };
  openInterest: { type: MarketType; markets: number; longUsd: number; shortUsd: number; totalUsd: number }[];
  note: string;
}
export interface AdminStatsOptions { tz: string; now?: () => number; minTrades?: number; cacheMs?: number; days?: number }

/** What kind of market a stored market row is: Hyperliquid (hl: mints), an external pool (no creator), else a Ringside launch. */
export function marketType(mint: string, creator: string): MarketType { return mint.startsWith("hl:") ? "hyperliquid" : creator === "" ? "external" : "ringside"; }

export class AdminStats {
  private cache: { at: number; view: AdminStatsView } | null = null;
  constructor(private db: DatabaseSync, private o: AdminStatsOptions) {}
  private now = () => (this.o.now ?? Date.now)();
  private tables = new Set<string>();
  private has(name: string): boolean {
    if (this.tables.has(name)) return true;
    const ok = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    if (ok) this.tables.add(name);
    return ok;
  }
  private num(sql: string, ...args: (string | number)[]): number { return Number((this.db.prepare(sql).get(...args) as { c: number | null } | undefined)?.c ?? 0); }

  view(): AdminStatsView {
    const t = this.now();
    if (this.cache && t - this.cache.at < (this.o.cacheMs ?? ADMIN_CACHE_MS)) return { ...this.cache.view, cached: true };
    const view = this.compute();
    this.cache = { at: t, view };
    return view;
  }

  private compute(): AdminStatsView {
    const nowSec = Math.floor(this.now() / 1000), tz = this.o.tz, today = localDate(tz, nowSec), minTrades = Math.max(1, Math.floor(this.o.minTrades ?? 3));
    const hasTrades = this.has("paper_trades"), hasOrders = this.has("paper_orders");
    const n = this.o.days ?? ADMIN_DAYS, dates = Array.from({ length: n }, (_, i) => addDays(today, i - (n - 1)));
    const wins = dates.map((d) => dayWindow(tz, d));
    const daily: AdminDay[] = dates.map((date) => ({ date, signIns: 0, activeTraders: 0, tradesOpened: 0, tradesClosed: 0, volumeUsd: 0, liquidations: 0, challengeEntrants: 0 }));
    // One small day table (index, start, end) joined to each indexed range: SQLite walks every day's range through the ts index.
    const dayTable = `WITH d(i, s, e) AS (VALUES ${wins.map((w, i) => `(${i}, ${w.startsAt}, ${w.endsAt})`).join(", ")})`;
    for (const r of this.db.prepare(`${dayTable} SELECT d.i AS i, COUNT(u.wallet) AS c FROM d LEFT JOIN users u ON u.first_seen >= d.s AND u.first_seen < d.e GROUP BY d.i`).all() as { i: number; c: number }[]) daily[r.i].signIns = Number(r.c);
    if (hasTrades) {
      for (const r of this.db.prepare(`${dayTable} SELECT d.i AS i, COALESCE(SUM(t.kind = 'open'), 0) AS opened, COALESCE(SUM(t.kind IN (${CLOSING})), 0) AS closed, COALESCE(SUM(t.size), 0) AS vol,
          COALESCE(SUM(t.kind = 'liquidation'), 0) AS liqs, COUNT(DISTINCT CASE WHEN t.kind IN (${CLOSING}) THEN t.wallet END) AS entrants
        FROM d LEFT JOIN paper_trades t ON t.ts >= d.s AND t.ts < d.e GROUP BY d.i`).all() as Record<string, number>[]) {
        const x = daily[r.i];
        x.tradesOpened = Number(r.opened); x.tradesClosed = Number(r.closed); x.volumeUsd = usd(r.vol); x.liquidations = Number(r.liqs); x.challengeEntrants = Number(r.entrants);
      }
      const both = this.db.prepare("SELECT COUNT(*) AS c FROM (SELECT wallet FROM paper_trades WHERE ts >= ? AND ts < ? UNION SELECT wallet FROM paper_orders WHERE created_ts >= ? AND created_ts < ?)");
      const fills = this.db.prepare("SELECT COUNT(DISTINCT wallet) AS c FROM paper_trades WHERE ts >= ? AND ts < ?");
      wins.forEach((w, i) => { daily[i].activeTraders = Number(((hasOrders ? both.get(w.startsAt, w.endsAt, w.startsAt, w.endsAt) : fills.get(w.startsAt, w.endsAt)) as { c: number }).c); });
    }

    const markets = this.markets();
    const weekAgo = nowSec - 7 * 86_400;
    const mktName = this.symbolResolver();
    const topMarkets = !hasTrades ? [] : (this.db.prepare(`SELECT mint, SUM(size) AS vol, COUNT(*) AS n, COUNT(DISTINCT wallet) AS w FROM paper_trades WHERE ts >= ? GROUP BY mint ORDER BY vol DESC, mint LIMIT 10`).all(weekAgo) as Record<string, unknown>[])
      .map((r) => {
        const mint = String(r.mint);
        return { symbol: mktName(mint), type: marketType(mint, markets.get(mint) ?? "x"), volumeUsd: usd(Number(r.vol)), trades: Number(r.n), traders: Number(r.w) };
      });
    const topTraders = !hasTrades ? [] : (this.db.prepare(`SELECT t.wallet AS wallet, SUM(t.pnl) AS pnl, COUNT(*) AS n, COALESCE(p.display_name, '') AS dn
        FROM paper_trades t LEFT JOIN profiles p ON p.wallet = t.wallet WHERE t.kind IN (${CLOSING}) AND t.ts >= ? AND COALESCE(p.public, 1) = 1
        GROUP BY t.wallet ORDER BY pnl DESC, t.wallet LIMIT 5`).all(weekAgo) as Record<string, unknown>[])
      .map((r) => ({ displayName: String(r.dn), shortWallet: shortWallet(String(r.wallet)), pnlUsd: usd(Number(r.pnl)), trades: Number(r.n) }));

    const activeSql = `(SELECT COUNT(*) FROM (SELECT 1 FROM paper_trades t WHERE t.wallet = r.referred AND t.kind IN (${CLOSING}) LIMIT ${minTrades})) >= ${minTrades}`;
    const invites = {
      linksCreated: this.has("growth_codes") ? this.num("SELECT COUNT(*) AS c FROM growth_codes") : 0,
      claims: this.has("growth_referrals") ? this.num("SELECT COUNT(*) AS c FROM growth_referrals") : 0,
      counted: this.has("growth_referrals") ? this.num("SELECT COUNT(*) AS c FROM growth_referrals WHERE counted = 1") : 0,
      active: this.has("growth_referrals") && hasTrades ? this.num(`SELECT COUNT(*) AS c FROM growth_referrals r WHERE r.counted = 1 AND ${activeSql}`) : 0,
    };

    return {
      paper: true, asOf: nowSec, tz, today, cached: false,
      totals: {
        signedInUsers: this.num("SELECT COUNT(*) AS c FROM users"),
        accounts: this.has("paper_accounts") ? this.num("SELECT COUNT(*) AS c FROM paper_accounts") : 0,
        withTrade: hasTrades ? this.num("SELECT COUNT(*) AS c FROM (SELECT 1 FROM paper_trades GROUP BY wallet)") : 0,
        withClosedTrades: hasTrades ? this.num(`SELECT COUNT(*) AS c FROM (SELECT 1 FROM paper_trades WHERE kind IN (${CLOSING}) GROUP BY wallet HAVING COUNT(*) >= ?)`, minTrades) : 0,
        minClosedTrades: minTrades,
      },
      daily, topMarkets, topTraders, invites, vault: this.vault(), openInterest: this.openInterest(),
      note: "Aggregates from this server's own database. Days are calendar days in the time zone above. Paper trading only: nothing here is real money.",
    };
  }

  /** Every stored market's creator by mint ("" = an external pool), parsed once per computation. */
  private markets(): Map<string, string> {
    const out = new Map<string, string>();
    this.stored = [];
    if (!this.has("paper_markets")) return out;
    for (const r of this.db.prepare("SELECT json FROM paper_markets").all() as { json: string }[]) {
      try { const m = fromJson<Market>(r.json); out.set(m.mint, m.creator); this.stored.push(m); } catch { /* skip an unreadable row */ }
    }
    return out;
  }
  private stored: Market[] = [];
  /** Symbol of a market: Hyperliquid's name, the cached token symbol, else the short mint. */
  private symbolResolver(): (mint: string) => string {
    const syms = new Map<string, string>();
    if (this.has("paper_tokeninfo")) {
      for (const r of this.db.prepare("SELECT mint, info FROM paper_tokeninfo WHERE info IS NOT NULL").all() as { mint: string; info: string }[]) {
        try { const s = (JSON.parse(r.info) as { symbol?: unknown }).symbol; if (typeof s === "string" && s) syms.set(String(r.mint), s.slice(0, 24)); } catch { /* skip */ }
      }
    }
    return (mint) => (mint.startsWith("hl:") ? mint.slice(3) : syms.get(mint) ?? shortWallet(mint));
  }

  private vault() {
    if (!this.has("paper_vault")) return { tvlUsd: 0, lpPnlUsd: 0, lpHolders: 0 };
    const row = this.db.prepare("SELECT json FROM paper_vault WHERE id = 1").get() as { json: string } | undefined;
    if (!row) return { tvlUsd: 0, lpPnlUsd: 0, lpHolders: 0 };
    const meta = (k: string) => BigInt((this.db.prepare("SELECT value FROM paper_meta WHERE key = ?").get(k) as { value: string } | undefined)?.value ?? "0");
    const assets = lpAssets(fromJson<Vault>(row.json)), net = meta("lp_deposited") - meta("lp_withdrawn");
    return { tvlUsd: usd(assets), lpPnlUsd: usd(assets - net), lpHolders: this.has("paper_lp") ? this.num("SELECT COUNT(*) AS c FROM paper_lp WHERE CAST(shares AS INTEGER) > 0") : 0 };
  }

  private openInterest() {
    const by = new Map<MarketType, { markets: number; long: bigint; short: bigint }>(["ringside", "external", "hyperliquid"].map((t) => [t as MarketType, { markets: 0, long: 0n, short: 0n }]));
    for (const m of this.stored) {
      if (m.oiLong === 0n && m.oiShort === 0n) continue;
      const x = by.get(marketType(m.mint, m.creator))!;
      x.markets++; x.long += m.oiLong; x.short += m.oiShort;
    }
    return [...by].map(([type, x]) => ({ type, markets: x.markets, longUsd: usd(x.long), shortUsd: usd(x.short), totalUsd: usd(x.long + x.short) }));
  }
}
