/**
 * SQLite storage for PAPER perps, in the social backend's database (same file, same connection, same transactions).
 * Tables are created with the store's existing pattern: CREATE TABLE IF NOT EXISTS, plus ALTER TABLE ADD COLUMN guarded by
 * PRAGMA table_info for anything added later. Engine state (vault, markets, positions) is JSON with bigints as "bi:123";
 * amounts that are summed in SQL (the trade log) are INTEGER micro-USDC (bounded by the OI caps, far below 2^53).
 * Every record is paper: nothing here is real money.
 */
import type { DatabaseSync } from "node:sqlite";
import type { SocialStore } from "../social/store.js";
import { fromJson, toJson, type LpAccount, type Market, type Position, type Side, type Vault, type Withdrawal } from "./engine.js";

export interface AccountRow { wallet: string; cash: bigint; startUsdc: bigint; topupsTotal: bigint; lastTopupTs: number; createdAt: number }
export interface PositionRow { pos: Position; /** cost basis: everything the trader posted into this position (collateral incl. fees), reduced pro rata as it closes */ basis: bigint }
export type TradeKind = "open" | "increase" | "reduce" | "close" | "liquidation" | "adl";
export interface TradeRow {
  id: number; ts: number; wallet: string; mint: string; kind: TradeKind; side: Side;
  sizeUsd: bigint; collateral: bigint; px: bigint; mark: bigint; fee: bigint; payout: bigint;
  /** realised result of this event vs the basis released (0 for opens) */ pnl: bigint; basis: bigint;
}
export const CLOSING: readonly TradeKind[] = ["reduce", "close", "liquidation", "adl"];

const n = (v: unknown) => Number(v);
const big = (v: unknown) => BigInt(v as number | string);

export class PaperStore {
  private db: DatabaseSync;
  constructor(private social: SocialStore) {
    this.db = social.database;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS paper_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_vault (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_markets (mint TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS paper_accounts (
        wallet TEXT PRIMARY KEY, cash TEXT NOT NULL, start_usdc TEXT NOT NULL, topups_total TEXT NOT NULL DEFAULT '0',
        last_topup_ts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_positions (
        owner TEXT NOT NULL, mint TEXT NOT NULL, side INTEGER NOT NULL, json TEXT NOT NULL, basis TEXT NOT NULL,
        PRIMARY KEY (owner, mint, side));
      CREATE INDEX IF NOT EXISTS paper_positions_mint ON paper_positions (mint);
      CREATE TABLE IF NOT EXISTS paper_lp (wallet TEXT PRIMARY KEY, shares TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_withdrawals (wallet TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, wallet TEXT NOT NULL, mint TEXT NOT NULL, kind TEXT NOT NULL, side INTEGER NOT NULL,
        size INTEGER NOT NULL, collateral INTEGER NOT NULL, px TEXT NOT NULL, mark TEXT NOT NULL, fee INTEGER NOT NULL, payout INTEGER NOT NULL,
        pnl INTEGER NOT NULL, basis INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS paper_trades_wallet ON paper_trades (wallet, id);
      CREATE INDEX IF NOT EXISTS paper_trades_ts ON paper_trades (ts);
      CREATE INDEX IF NOT EXISTS paper_trades_mint ON paper_trades (mint, id);
      CREATE TABLE IF NOT EXISTS paper_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, wallet TEXT NOT NULL, kind TEXT NOT NULL, amount TEXT NOT NULL, note TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS paper_events_wallet ON paper_events (wallet, id);
    `);
    this.migrate();
  }

  /** Later schema changes: add columns guarded by table_info, then bump the stored version. */
  private migrate() {
    const v = Number(this.getMeta("schema") ?? "0");
    if (v < 1) this.setMeta("schema", "1");
  }

  tx<T>(fn: () => T): T { return this.social.transaction(fn); }

  // ---- meta ----
  getMeta(key: string): string | null { return (this.db.prepare("SELECT value FROM paper_meta WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null; }
  setMeta(key: string, value: string) { this.db.prepare("INSERT INTO paper_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value); }

  // ---- vault, markets ----
  getVault(): Vault | null { const r = this.db.prepare("SELECT json FROM paper_vault WHERE id = 1").get() as { json: string } | undefined; return r ? fromJson<Vault>(r.json) : null; }
  putVault(v: Vault) { this.db.prepare("INSERT INTO paper_vault (id, json) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json").run(toJson(v)); }
  getMarket(mint: string): Market | null { const r = this.db.prepare("SELECT json FROM paper_markets WHERE mint = ?").get(mint) as { json: string } | undefined; return r ? fromJson<Market>(r.json) : null; }
  putMarket(m: Market, nowSec: number) {
    this.db.prepare("INSERT INTO paper_markets (mint, json, updated_at) VALUES (?, ?, ?) ON CONFLICT (mint) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at").run(m.mint, toJson(m), nowSec);
  }
  allMarkets(): Market[] { return (this.db.prepare("SELECT json FROM paper_markets ORDER BY mint").all() as { json: string }[]).map((r) => fromJson<Market>(r.json)); }
  /** Markets with open positions: the ones the crank must keep marked. */
  exposedMints(): string[] { return (this.db.prepare("SELECT DISTINCT mint FROM paper_positions ORDER BY mint").all() as { mint: string }[]).map((r) => r.mint); }

  // ---- accounts ----
  getAccount(wallet: string): AccountRow | null {
    const r = this.db.prepare("SELECT * FROM paper_accounts WHERE wallet = ?").get(wallet) as { cash: string; start_usdc: string; topups_total: string; last_topup_ts: number; created_at: number } | undefined;
    return r ? { wallet, cash: big(r.cash), startUsdc: big(r.start_usdc), topupsTotal: big(r.topups_total), lastTopupTs: r.last_topup_ts, createdAt: r.created_at } : null;
  }
  putAccount(a: AccountRow) {
    this.db.prepare(`INSERT INTO paper_accounts (wallet, cash, start_usdc, topups_total, last_topup_ts, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (wallet) DO UPDATE SET cash = excluded.cash, topups_total = excluded.topups_total, last_topup_ts = excluded.last_topup_ts`)
      .run(a.wallet, String(a.cash), String(a.startUsdc), String(a.topupsTotal), a.lastTopupTs, a.createdAt);
  }
  accountCount(): number { return n((this.db.prepare("SELECT COUNT(*) AS c FROM paper_accounts").get() as { c: number }).c); }

  // ---- positions ----
  private posRow = (r: { json: string; basis: string }): PositionRow => ({ pos: fromJson<Position>(r.json), basis: big(r.basis) });
  getPosition(owner: string, mint: string, side: Side): PositionRow | null {
    const r = this.db.prepare("SELECT json, basis FROM paper_positions WHERE owner = ? AND mint = ? AND side = ?").get(owner, mint, side) as { json: string; basis: string } | undefined;
    return r ? this.posRow(r) : null;
  }
  /** Stores an open position; a closed one (size 0) is deleted, since a position row exists only while it is open. */
  putPosition(pos: Position, basis: bigint) {
    if (pos.sizeUsd === 0n) { this.db.prepare("DELETE FROM paper_positions WHERE owner = ? AND mint = ? AND side = ?").run(pos.owner, pos.mint, pos.side); return; }
    this.db.prepare(`INSERT INTO paper_positions (owner, mint, side, json, basis) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (owner, mint, side) DO UPDATE SET json = excluded.json, basis = excluded.basis`).run(pos.owner, pos.mint, pos.side, toJson(pos), String(basis));
  }
  positionsOf(owner: string): PositionRow[] { return (this.db.prepare("SELECT json, basis FROM paper_positions WHERE owner = ? ORDER BY mint, side").all(owner) as { json: string; basis: string }[]).map(this.posRow); }
  positionsIn(mint: string): PositionRow[] { return (this.db.prepare("SELECT json, basis FROM paper_positions WHERE mint = ? ORDER BY owner, side").all(mint) as { json: string; basis: string }[]).map(this.posRow); }
  allPositions(): PositionRow[] { return (this.db.prepare("SELECT json, basis FROM paper_positions ORDER BY mint, owner, side").all() as { json: string; basis: string }[]).map(this.posRow); }
  positionCount(owner: string): number { return n((this.db.prepare("SELECT COUNT(*) AS c FROM paper_positions WHERE owner = ?").get(owner) as { c: number }).c); }

  // ---- LP ----
  getLp(wallet: string): LpAccount { const r = this.db.prepare("SELECT shares FROM paper_lp WHERE wallet = ?").get(wallet) as { shares: string } | undefined; return { owner: wallet, shares: r ? big(r.shares) : 0n }; }
  putLp(lp: LpAccount) { this.db.prepare("INSERT INTO paper_lp (wallet, shares) VALUES (?, ?) ON CONFLICT (wallet) DO UPDATE SET shares = excluded.shares").run(lp.owner, String(lp.shares)); }
  getWithdrawal(wallet: string): Withdrawal | null { const r = this.db.prepare("SELECT json FROM paper_withdrawals WHERE wallet = ?").get(wallet) as { json: string } | undefined; return r ? fromJson<Withdrawal>(r.json) : null; }
  putWithdrawal(w: Withdrawal) { this.db.prepare("INSERT INTO paper_withdrawals (wallet, json) VALUES (?, ?) ON CONFLICT (wallet) DO UPDATE SET json = excluded.json").run(w.owner, toJson(w)); }
  deleteWithdrawal(wallet: string) { this.db.prepare("DELETE FROM paper_withdrawals WHERE wallet = ?").run(wallet); }
  allWithdrawals(): Withdrawal[] { return (this.db.prepare("SELECT json FROM paper_withdrawals ORDER BY wallet").all() as { json: string }[]).map((r) => fromJson<Withdrawal>(r.json)); }
  lpHolders(): number { return n((this.db.prepare("SELECT COUNT(*) AS c FROM paper_lp WHERE CAST(shares AS INTEGER) > 0").get() as { c: number }).c); }

  // ---- trade log, events ----
  addTrade(t: Omit<TradeRow, "id">): number {
    const r = this.db.prepare(`INSERT INTO paper_trades (ts, wallet, mint, kind, side, size, collateral, px, mark, fee, payout, pnl, basis) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .get(t.ts, t.wallet, t.mint, t.kind, t.side, Number(t.sizeUsd), Number(t.collateral), String(t.px), String(t.mark), Number(t.fee), Number(t.payout), Number(t.pnl), Number(t.basis)) as { id: number };
    return r.id;
  }
  private tradeRow = (r: Record<string, unknown>): TradeRow => ({
    id: n(r.id), ts: n(r.ts), wallet: String(r.wallet), mint: String(r.mint), kind: r.kind as TradeKind, side: n(r.side) as Side, sizeUsd: big(r.size), collateral: big(r.collateral),
    px: big(r.px), mark: big(r.mark), fee: big(r.fee), payout: big(r.payout), pnl: big(r.pnl), basis: big(r.basis),
  });
  trades(wallet: string, limit: number, before: number | null): { items: TradeRow[]; next: number | null } {
    const rows = this.db.prepare("SELECT * FROM paper_trades WHERE wallet = ? AND id < ? ORDER BY id DESC LIMIT ?").all(wallet, before ?? Number.MAX_SAFE_INTEGER, limit) as Record<string, unknown>[];
    const items = rows.map(this.tradeRow);
    return { items, next: items.length === limit ? items[items.length - 1].id : null };
  }
  addEvent(ts: number, wallet: string, kind: string, amount: bigint, note = "") { this.db.prepare("INSERT INTO paper_events (ts, wallet, kind, amount, note) VALUES (?, ?, ?, ?, ?)").run(ts, wallet, kind, String(amount), note); }
  events(wallet: string, limit: number): { ts: number; kind: string; amount: string; note: string }[] {
    return this.db.prepare("SELECT ts, kind, amount, note FROM paper_events WHERE wallet = ? ORDER BY id DESC LIMIT ?").all(wallet, limit) as { ts: number; kind: string; amount: string; note: string }[];
  }

  /**
   * Leaderboard rows over closing events since `sinceSec` (0 = all time): realised PnL, return on closed capital, win rate.
   * Wallets whose profile is private are left out, like the social lists.
   */
  leaderboard(sinceSec: number, minTrades: number, metric: "pnl" | "roi" | "winrate", limit: number): LeaderRow[] {
    const order = metric === "pnl" ? "pnl DESC" : metric === "roi" ? "(pnl * 1.0 / basis) DESC" : "(wins * 1.0 / trades) DESC, pnl DESC";
    const rows = this.db.prepare(`SELECT t.wallet AS wallet, SUM(t.pnl) AS pnl, SUM(t.basis) AS basis, COUNT(*) AS trades, SUM(CASE WHEN t.pnl > 0 THEN 1 ELSE 0 END) AS wins,
        COALESCE(p.display_name, '') AS display_name
      FROM paper_trades t LEFT JOIN profiles p ON p.wallet = t.wallet
      WHERE t.kind IN ('reduce', 'close', 'liquidation', 'adl') AND t.ts >= ? AND COALESCE(p.public, 1) = 1
      GROUP BY t.wallet HAVING COUNT(*) >= ? AND SUM(t.basis) > 0 ORDER BY ${order}, t.wallet LIMIT ?`).all(sinceSec, minTrades, limit) as Record<string, unknown>[];
    return rows.map((r) => ({ wallet: String(r.wallet), displayName: String(r.display_name), pnl: big(r.pnl), basis: big(r.basis), trades: n(r.trades), wins: n(r.wins) }));
  }
  /** One wallet's numbers for the same window (for "your rank"), even when private. */
  walletStats(wallet: string, sinceSec: number): LeaderRow {
    const r = this.db.prepare(`SELECT COALESCE(SUM(pnl), 0) AS pnl, COALESCE(SUM(basis), 0) AS basis, COUNT(*) AS trades, COALESCE(SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END), 0) AS wins
      FROM paper_trades WHERE wallet = ? AND kind IN ('reduce', 'close', 'liquidation', 'adl') AND ts >= ?`).get(wallet, sinceSec) as Record<string, unknown>;
    return { wallet, displayName: "", pnl: big(r.pnl), basis: big(r.basis), trades: n(r.trades), wins: n(r.wins) };
  }
  /** Trade-log totals per market for analytics (volume and counts). */
  tradeTotals(): Map<string, { trades: number; traders: number; volume: bigint }> {
    const rows = this.db.prepare("SELECT mint, COUNT(*) AS trades, COUNT(DISTINCT wallet) AS traders, SUM(size) AS volume FROM paper_trades GROUP BY mint").all() as Record<string, unknown>[];
    return new Map(rows.map((r) => [String(r.mint), { trades: n(r.trades), traders: n(r.traders), volume: big(r.volume) }]));
  }
  activeTraders(sinceSec: number): number { return n((this.db.prepare("SELECT COUNT(DISTINCT wallet) AS c FROM paper_trades WHERE ts >= ?").get(sinceSec) as { c: number }).c); }
}
export interface LeaderRow { wallet: string; displayName: string; pnl: bigint; basis: bigint; trades: number; wins: number }
