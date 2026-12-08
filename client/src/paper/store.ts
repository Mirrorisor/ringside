/**
 * SQLite storage for PAPER perps, in the social backend's database (same file, same connection, same transactions).
 * Tables are created with the store's existing pattern: CREATE TABLE IF NOT EXISTS, plus ALTER TABLE ADD COLUMN guarded by
 * PRAGMA table_info for anything added later. Engine state (vault, markets, positions) is JSON with bigints as "bi:123";
 * amounts that are summed in SQL (the trade log) are INTEGER micro-USDC (bounded by the OI caps, far below 2^53).
 * Every record is paper: nothing here is real money.
 */
import type { DatabaseSync } from "node:sqlite";
import type { SocialStore } from "../social/store.js";
import type { Entry as TokenInfoEntry, TokenInfoStore } from "./tokeninfo.js";
import type { HistoryStore, Res, StoredCandle } from "./history.js";
import { fromJson, toJson, type LpAccount, type Market, type Position, type Side, type Vault, type Withdrawal } from "./engine.js";

export interface AccountRow { wallet: string; cash: bigint; startUsdc: bigint; topupsTotal: bigint; lastTopupTs: number; createdAt: number }
export interface PositionRow { pos: Position; /** cost basis: everything the trader posted into this position (collateral incl. fees), reduced pro rata as it closes */ basis: bigint }
/** "void": the market was delisted (pool drained, broken or dead) and the position was voided by the system: closed with zero PnL, margin and fees returned (docs/delisting.md). */
export type TradeKind = "open" | "increase" | "reduce" | "close" | "liquidation" | "adl" | "void";
export interface TradeRow {
  id: number; ts: number; wallet: string; mint: string; kind: TradeKind; side: Side;
  sizeUsd: bigint; collateral: bigint; px: bigint; mark: bigint; fee: bigint; payout: bigint;
  /** realised result of this event vs the basis released (0 for opens) */ pnl: bigint; basis: bigint;
  /** set when a stop-loss, take-profit or limit order filled this trade */ trigger?: TradeTrigger | null;
  /** The position's entry price (Q64): before the close for closing trades, after the fill for opens; null on rows from before it was recorded */ entryPx?: bigint | null;
}
/** What filled a trade: a stop-loss, a take-profit or a resting limit order (null: a normal order, liquidation or ADL). */
export type TradeTrigger = "sl" | "tp" | "limit";
export interface TriggerRow { owner: string; mint: string; side: Side; stopLossQ64: bigint | null; takeProfitQ64: bigint | null; lastRefusal: string | null; lastRefusalTs: number }
export type OrderStatus = "open" | "filled" | "cancelled" | "expired";
/** A resting limit order that opens or increases a position when the mark crosses `limitQ64`. `collateral` is reserved out of the wallet's cash while it is open. */
export interface LimitOrderRow {
  id: number; wallet: string; mint: string; side: Side; collateral: bigint; sizeUsd: bigint; limitQ64: bigint;
  stopLossQ64: bigint | null; takeProfitQ64: bigint | null; createdTs: number; expiresTs: number; status: OrderStatus;
  /** Why it has not filled yet (last refusal), or a note on how it ended. */ reason: string | null; reasonTs: number; closedTs: number; tradeId: number | null;
}
export const CLOSING: readonly TradeKind[] = ["reduce", "close", "liquidation", "adl", "void"];
/** Why an external market was delisted (external.ts `DelistNotice`). */
export type DelistReason = "drained" | "broken" | "inactive" | "unsafe";
/** A delisted market's record: kept forever so history, orders and the market page can explain what happened. */
export interface DelistedRow {
  mint: string; pool: string; symbol: string; name: string; decimals: number; reason: DelistReason; detail: string; ts: number;
  /** How many positions were voided and orders refunded. */
  positions: number; orders: number;
}

const n = (v: unknown) => Number(v);
const big = (v: unknown) => BigInt(v as number | string);

export class PaperStore implements HistoryStore, TokenInfoStore {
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
      CREATE TABLE IF NOT EXISTS paper_triggers (
        owner TEXT NOT NULL, mint TEXT NOT NULL, side INTEGER NOT NULL, sl TEXT, tp TEXT, last_refusal TEXT, last_refusal_ts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (owner, mint, side));
      CREATE TABLE IF NOT EXISTS paper_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT, wallet TEXT NOT NULL, mint TEXT NOT NULL, side INTEGER NOT NULL, collateral TEXT NOT NULL, size TEXT NOT NULL,
        limit_q64 TEXT NOT NULL, sl TEXT, tp TEXT, created_ts INTEGER NOT NULL, expires_ts INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open',
        reason TEXT, reason_ts INTEGER NOT NULL DEFAULT 0, closed_ts INTEGER NOT NULL DEFAULT 0, trade_id INTEGER);
      CREATE INDEX IF NOT EXISTS paper_orders_wallet ON paper_orders (wallet, status, id);
      CREATE INDEX IF NOT EXISTS paper_orders_mint ON paper_orders (mint, status, id);
      CREATE INDEX IF NOT EXISTS paper_orders_created ON paper_orders (created_ts);
      CREATE TABLE IF NOT EXISTS paper_candles (mint TEXT NOT NULL, res INTEGER NOT NULL, t INTEGER NOT NULL, ohlc BLOB NOT NULL, PRIMARY KEY (mint, res, t)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS paper_tokeninfo (mint TEXT PRIMARY KEY, info TEXT, info_at INTEGER NOT NULL DEFAULT 0, mkt TEXT, mkt_at INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS paper_candles_t ON paper_candles (res, t);
      CREATE TABLE IF NOT EXISTS paper_delisted (
        mint TEXT PRIMARY KEY, pool TEXT NOT NULL, symbol TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', decimals INTEGER NOT NULL DEFAULT 6, reason TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
        ts INTEGER NOT NULL, positions INTEGER NOT NULL DEFAULT 0, orders INTEGER NOT NULL DEFAULT 0);
    `);
    this.migrate();
  }

  /** Later schema changes: add columns guarded by table_info, then bump the stored version. */
  private migrate() {
    const v = Number(this.getMeta("schema") ?? "0");
    if (v < 1) this.setMeta("schema", "1");
    // v2/v3: which trigger filled a trade. `trigger` is an SQL keyword, so the column is `fill_trigger`. Guarded, so it is safe on a DB that already has it
    // and on one created before it existed (old rows read as NULL = no trigger). paper_triggers and paper_orders are new tables (CREATE IF NOT EXISTS above).
    // v3: the position's entry price on each trade (for PnL cards). Same guard; old rows read as NULL.
    if (v < 3) {
      const cols = this.db.prepare("PRAGMA table_info(paper_trades)").all() as { name: string }[];
      if (!cols.some((c) => c.name === "fill_trigger")) this.db.exec("ALTER TABLE paper_trades ADD COLUMN fill_trigger TEXT");
      if (!cols.some((c) => c.name === "entry_px")) this.db.exec("ALTER TABLE paper_trades ADD COLUMN entry_px TEXT");
      this.setMeta("schema", "3");
    }
    // v4: paper_candles (1-minute price history, history.ts), a new table created above with IF NOT EXISTS: nothing to alter on an existing DB.
    if (v < 4) this.setMeta("schema", "4");
    // paper_delisted once carried the price positions were settled at (a design that never shipped: positions are voided now). Drop those columns on a DB that has them.
    const dcols = this.db.prepare("PRAGMA table_info(paper_delisted)").all() as { name: string }[];
    for (const c of ["price", "price_source", "price_at_ms"]) if (dcols.some((d) => d.name === c)) this.db.exec(`ALTER TABLE paper_delisted DROP COLUMN ${c}`);
  }

  // ---- token info cache (TokenInfoStore): display data from GeckoTerminal, JSON text; unreadable rows are skipped ----
  loadTokenInfo(): ({ mint: string } & TokenInfoEntry)[] {
    const rows = this.db.prepare("SELECT mint, info, info_at, mkt, mkt_at FROM paper_tokeninfo ORDER BY info_at DESC LIMIT 2000").all() as Record<string, unknown>[];
    const out: ({ mint: string } & TokenInfoEntry)[] = [];
    for (const r of rows) {
      try { out.push({ mint: String(r.mint), info: r.info ? JSON.parse(String(r.info)) : null, infoAt: n(r.info_at), mkt: r.mkt ? JSON.parse(String(r.mkt)) : null, mktAt: n(r.mkt_at) }); } catch { /* skip */ }
    }
    return out;
  }
  saveTokenInfo(mint: string, e: TokenInfoEntry) {
    this.db.prepare(`INSERT INTO paper_tokeninfo (mint, info, info_at, mkt, mkt_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (mint) DO UPDATE SET info = excluded.info, info_at = excluded.info_at, mkt = excluded.mkt, mkt_at = excluded.mkt_at`).run(mint, e.info ? JSON.stringify(e.info) : null, e.infoAt, e.mkt ? JSON.stringify(e.mkt) : null, e.mktAt);
  }

  // ---- price history (HistoryStore): 1-minute candles, each row a 64-byte blob of four big-endian u128 (open, high, low, close in Q64) ----
  loadCandles(since1Ms: number, since15Ms: number): StoredCandle[] {
    const rows = this.db.prepare("SELECT mint, res, t, ohlc FROM paper_candles WHERE (res = 1 AND t >= ?) OR (res = 15 AND t >= ?) ORDER BY mint, res, t").all(since1Ms, since15Ms) as { mint: string; res: number; t: number; ohlc: Uint8Array }[];
    const out: StoredCandle[] = [];
    for (const r of rows) {
      if (r.ohlc.length !== 64 || (r.res !== 1 && r.res !== 15)) continue;
      const b = Buffer.from(r.ohlc.buffer, r.ohlc.byteOffset, r.ohlc.length), q = (i: number) => BigInt("0x" + b.toString("hex", i * 16, i * 16 + 16));
      out.push({ mint: String(r.mint), res: r.res as Res, candle: { t: n(r.t), o: q(0), h: q(1), l: q(2), c: q(3) } });
    }
    return out;
  }
  saveCandles(rows: StoredCandle[]) {
    const st = this.db.prepare("INSERT INTO paper_candles (mint, res, t, ohlc) VALUES (?, ?, ?, ?) ON CONFLICT (mint, res, t) DO UPDATE SET ohlc = excluded.ohlc");
    const hex = (v: bigint) => v.toString(16).padStart(32, "0");
    this.tx(() => { for (const { mint, res, candle: c } of rows) st.run(mint, res, c.t, Buffer.from(hex(c.o) + hex(c.h) + hex(c.l) + hex(c.c), "hex")); });
  }
  pruneCandles(before1Ms: number, before15Ms: number) { this.db.prepare("DELETE FROM paper_candles WHERE (res = 1 AND t < ?) OR (res = 15 AND t < ?)").run(before1Ms, before15Ms); }
  dropCandleMints(mints: string[]) { const st = this.db.prepare("DELETE FROM paper_candles WHERE mint = ?"); this.tx(() => { for (const m of mints) st.run(m); }); }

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
    if (pos.sizeUsd === 0n) {
      this.db.prepare("DELETE FROM paper_positions WHERE owner = ? AND mint = ? AND side = ?").run(pos.owner, pos.mint, pos.side);
      this.db.prepare("DELETE FROM paper_triggers WHERE owner = ? AND mint = ? AND side = ?").run(pos.owner, pos.mint, pos.side); // stop-loss / take-profit die with the position
      return;
    }
    this.db.prepare(`INSERT INTO paper_positions (owner, mint, side, json, basis) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (owner, mint, side) DO UPDATE SET json = excluded.json, basis = excluded.basis`).run(pos.owner, pos.mint, pos.side, toJson(pos), String(basis));
  }
  positionsOf(owner: string): PositionRow[] { return (this.db.prepare("SELECT json, basis FROM paper_positions WHERE owner = ? ORDER BY mint, side").all(owner) as { json: string; basis: string }[]).map(this.posRow); }
  positionsIn(mint: string): PositionRow[] { return (this.db.prepare("SELECT json, basis FROM paper_positions WHERE mint = ? ORDER BY owner, side").all(mint) as { json: string; basis: string }[]).map(this.posRow); }
  allPositions(): PositionRow[] { return (this.db.prepare("SELECT json, basis FROM paper_positions ORDER BY mint, owner, side").all() as { json: string; basis: string }[]).map(this.posRow); }
  positionCount(owner: string): number { return n((this.db.prepare("SELECT COUNT(*) AS c FROM paper_positions WHERE owner = ?").get(owner) as { c: number }).c); }

  // ---- stop-loss / take-profit ----
  private trigRow = (r: Record<string, unknown>): TriggerRow => ({
    owner: String(r.owner), mint: String(r.mint), side: n(r.side) as Side, stopLossQ64: r.sl === null ? null : big(r.sl), takeProfitQ64: r.tp === null ? null : big(r.tp),
    lastRefusal: r.last_refusal === null ? null : String(r.last_refusal), lastRefusalTs: n(r.last_refusal_ts),
  });
  getTriggers(owner: string, mint: string, side: Side): TriggerRow | null {
    const r = this.db.prepare("SELECT * FROM paper_triggers WHERE owner = ? AND mint = ? AND side = ?").get(owner, mint, side) as Record<string, unknown> | undefined;
    return r ? this.trigRow(r) : null;
  }
  /** Sets the levels (null clears one). A row with both cleared is deleted. Changing the levels clears the last refusal. */
  putTriggers(owner: string, mint: string, side: Side, sl: bigint | null, tp: bigint | null) {
    if (sl === null && tp === null) { this.db.prepare("DELETE FROM paper_triggers WHERE owner = ? AND mint = ? AND side = ?").run(owner, mint, side); return; }
    this.db.prepare(`INSERT INTO paper_triggers (owner, mint, side, sl, tp, last_refusal, last_refusal_ts) VALUES (?, ?, ?, ?, ?, NULL, 0)
      ON CONFLICT (owner, mint, side) DO UPDATE SET sl = excluded.sl, tp = excluded.tp, last_refusal = NULL, last_refusal_ts = 0`).run(owner, mint, side, sl === null ? null : String(sl), tp === null ? null : String(tp));
  }
  setTriggerRefusal(owner: string, mint: string, side: Side, reason: string, ts: number) {
    this.db.prepare("UPDATE paper_triggers SET last_refusal = ?, last_refusal_ts = ? WHERE owner = ? AND mint = ? AND side = ?").run(reason, ts, owner, mint, side);
  }

  // ---- limit orders ----
  private orderRow = (r: Record<string, unknown>): LimitOrderRow => ({
    id: n(r.id), wallet: String(r.wallet), mint: String(r.mint), side: n(r.side) as Side, collateral: big(r.collateral), sizeUsd: big(r.size), limitQ64: big(r.limit_q64),
    stopLossQ64: r.sl === null ? null : big(r.sl), takeProfitQ64: r.tp === null ? null : big(r.tp), createdTs: n(r.created_ts), expiresTs: n(r.expires_ts),
    status: String(r.status) as OrderStatus, reason: r.reason === null ? null : String(r.reason), reasonTs: n(r.reason_ts), closedTs: n(r.closed_ts), tradeId: r.trade_id === null ? null : n(r.trade_id),
  });
  addOrder(o: Omit<LimitOrderRow, "id" | "status" | "reason" | "reasonTs" | "closedTs" | "tradeId">): number {
    const r = this.db.prepare(`INSERT INTO paper_orders (wallet, mint, side, collateral, size, limit_q64, sl, tp, created_ts, expires_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .get(o.wallet, o.mint, o.side, String(o.collateral), String(o.sizeUsd), String(o.limitQ64), o.stopLossQ64 === null ? null : String(o.stopLossQ64), o.takeProfitQ64 === null ? null : String(o.takeProfitQ64), o.createdTs, o.expiresTs) as { id: number };
    return r.id;
  }
  getOrder(id: number): LimitOrderRow | null { const r = this.db.prepare("SELECT * FROM paper_orders WHERE id = ?").get(id) as Record<string, unknown> | undefined; return r ? this.orderRow(r) : null; }
  /** A wallet's orders, newest first; open ones only unless `all`. */
  ordersOf(wallet: string, all: boolean, limit = 50): LimitOrderRow[] {
    return (this.db.prepare(`SELECT * FROM paper_orders WHERE wallet = ? ${all ? "" : "AND status = 'open'"} ORDER BY id DESC LIMIT ?`).all(wallet, limit) as Record<string, unknown>[]).map(this.orderRow);
  }
  /** Collateral reserved by a wallet's open limit orders (it left `cash` when the order was placed and returns on cancel or expiry; on a fill it becomes the position's collateral). */
  openOrderCollateral(wallet: string): bigint {
    let sum = 0n;
    for (const r of this.db.prepare("SELECT collateral FROM paper_orders WHERE wallet = ? AND status = 'open'").all(wallet) as { collateral: string }[]) sum += big(r.collateral);
    return sum;
  }
  openOrderCount(wallet: string): number { return n((this.db.prepare("SELECT COUNT(*) AS c FROM paper_orders WHERE wallet = ? AND status = 'open'").get(wallet) as { c: number }).c); }
  /** Open orders on a market, oldest first (the order the crank tries them in). */
  openOrdersIn(mint: string): LimitOrderRow[] { return (this.db.prepare("SELECT * FROM paper_orders WHERE mint = ? AND status = 'open' ORDER BY id").all(mint) as Record<string, unknown>[]).map(this.orderRow); }
  openOrderMints(): string[] { return (this.db.prepare("SELECT DISTINCT mint FROM paper_orders WHERE status = 'open' ORDER BY mint").all() as { mint: string }[]).map((r) => r.mint); }
  /** Open orders past their expiry, oldest first. */
  dueOrders(nowSec: number): LimitOrderRow[] { return (this.db.prepare("SELECT * FROM paper_orders WHERE status = 'open' AND expires_ts <= ? ORDER BY id").all(nowSec) as Record<string, unknown>[]).map(this.orderRow); }
  setOrderReason(id: number, reason: string, ts: number) { this.db.prepare("UPDATE paper_orders SET reason = ?, reason_ts = ? WHERE id = ? AND status = 'open'").run(reason, ts, id); }
  closeOrder(id: number, status: Exclude<OrderStatus, "open">, ts: number, reason: string | null, tradeId: number | null = null) {
    this.db.prepare("UPDATE paper_orders SET status = ?, closed_ts = ?, reason = COALESCE(?, reason), trade_id = ? WHERE id = ? AND status = 'open'").run(status, ts, reason, tradeId, id);
  }
  /** Stop-loss / take-profit rows of a market's positions, as a map keyed "owner:side". */
  triggersIn(mint: string): Map<string, TriggerRow> {
    return new Map((this.db.prepare("SELECT * FROM paper_triggers WHERE mint = ?").all(mint) as Record<string, unknown>[]).map((r) => { const t = this.trigRow(r); return [`${t.owner}:${t.side}`, t] as const; }));
  }
  triggerMints(): string[] { return (this.db.prepare("SELECT DISTINCT mint FROM paper_triggers ORDER BY mint").all() as { mint: string }[]).map((r) => r.mint); }

  // ---- LP ----
  getLp(wallet: string): LpAccount { const r = this.db.prepare("SELECT shares FROM paper_lp WHERE wallet = ?").get(wallet) as { shares: string } | undefined; return { owner: wallet, shares: r ? big(r.shares) : 0n }; }
  putLp(lp: LpAccount) { this.db.prepare("INSERT INTO paper_lp (wallet, shares) VALUES (?, ?) ON CONFLICT (wallet) DO UPDATE SET shares = excluded.shares").run(lp.owner, String(lp.shares)); }
  getWithdrawal(wallet: string): Withdrawal | null { const r = this.db.prepare("SELECT json FROM paper_withdrawals WHERE wallet = ?").get(wallet) as { json: string } | undefined; return r ? fromJson<Withdrawal>(r.json) : null; }
  putWithdrawal(w: Withdrawal) { this.db.prepare("INSERT INTO paper_withdrawals (wallet, json) VALUES (?, ?) ON CONFLICT (wallet) DO UPDATE SET json = excluded.json").run(w.owner, toJson(w)); }
  deleteWithdrawal(wallet: string) { this.db.prepare("DELETE FROM paper_withdrawals WHERE wallet = ?").run(wallet); }
  allWithdrawals(): Withdrawal[] { return (this.db.prepare("SELECT json FROM paper_withdrawals ORDER BY wallet").all() as { json: string }[]).map((r) => fromJson<Withdrawal>(r.json)); }
  lpHolders(): number { return n((this.db.prepare("SELECT COUNT(*) AS c FROM paper_lp WHERE CAST(shares AS INTEGER) > 0").get() as { c: number }).c); }

  // ---- delisted markets (docs/delisting.md) ----
  getDelisted(mint: string): DelistedRow | null { const r = this.db.prepare("SELECT * FROM paper_delisted WHERE mint = ?").get(mint) as Record<string, unknown> | undefined; return r ? this.delistedRow(r) : null; }
  /** Newest first. */
  delistedList(limit = 100): DelistedRow[] { return (this.db.prepare("SELECT * FROM paper_delisted ORDER BY ts DESC, mint LIMIT ?").all(limit) as Record<string, unknown>[]).map(this.delistedRow); }
  /** Records a delisting (a market delisted again later, after a re-listing, replaces its record). */
  putDelisted(d: DelistedRow) {
    this.db.prepare(`INSERT INTO paper_delisted (mint, pool, symbol, name, decimals, reason, detail, ts, positions, orders) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (mint) DO UPDATE SET pool = excluded.pool, symbol = excluded.symbol, name = excluded.name, decimals = excluded.decimals, reason = excluded.reason, detail = excluded.detail, ts = excluded.ts,
      positions = excluded.positions, orders = excluded.orders`)
      .run(d.mint, d.pool, d.symbol, d.name, d.decimals, d.reason, d.detail, d.ts, d.positions, d.orders);
  }
  /** A re-listed market (its pool recovered and passed the listing checks again) is no longer delisted; its record is kept in the trade log's notes only. */
  clearDelisted(mint: string) { this.db.prepare("DELETE FROM paper_delisted WHERE mint = ?").run(mint); }
  /** The caller's voided positions since `sinceSec`, newest first. */
  voidedPositions(wallet: string, sinceSec: number): TradeRow[] {
    return (this.db.prepare("SELECT * FROM paper_trades WHERE wallet = ? AND kind = 'void' AND ts >= ? ORDER BY id DESC LIMIT 50").all(wallet, sinceSec) as Record<string, unknown>[]).map(this.tradeRow);
  }
  private delistedRow = (r: Record<string, unknown>): DelistedRow => ({
    mint: String(r.mint), pool: String(r.pool), symbol: String(r.symbol), name: String(r.name), decimals: n(r.decimals), reason: r.reason as DelistReason, detail: String(r.detail), ts: n(r.ts),
    positions: n(r.positions), orders: n(r.orders),
  });

  // ---- trade log, events ----
  addTrade(t: Omit<TradeRow, "id">): number {
    const r = this.db.prepare(`INSERT INTO paper_trades (ts, wallet, mint, kind, side, size, collateral, px, mark, fee, payout, pnl, basis, fill_trigger, entry_px) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .get(t.ts, t.wallet, t.mint, t.kind, t.side, Number(t.sizeUsd), Number(t.collateral), String(t.px), String(t.mark), Number(t.fee), Number(t.payout), Number(t.pnl), Number(t.basis), t.trigger ?? null, t.entryPx == null ? null : String(t.entryPx)) as { id: number };
    return r.id;
  }
  private tradeRow = (r: Record<string, unknown>): TradeRow => ({
    id: n(r.id), ts: n(r.ts), wallet: String(r.wallet), mint: String(r.mint), kind: r.kind as TradeKind, side: n(r.side) as Side, sizeUsd: big(r.size), collateral: big(r.collateral),
    px: big(r.px), mark: big(r.mark), fee: big(r.fee), payout: big(r.payout), pnl: big(r.pnl), basis: big(r.basis), trigger: (r.fill_trigger as TradeTrigger | null) ?? null, entryPx: r.entry_px == null ? null : big(r.entry_px),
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
   * Leaderboard rows over closing events in [`sinceSec`, `untilSec`) (0 and no end = all time): realised PnL, return on closed capital, win rate.
   * Every trader is ranked except those who chose `hideFromLeaderboard`; `isPublic` says whether the profile opted in to being public (a missing
   * profile is private). The display name is only returned for public profiles: the service shows everyone else under a season pseudonym.
   */
  leaderboard(sinceSec: number, minTrades: number, metric: "pnl" | "roi" | "winrate", limit: number, untilSec = Number.MAX_SAFE_INTEGER): LeaderRow[] {
    const order = metric === "pnl" ? "pnl DESC" : metric === "roi" ? "(pnl * 1.0 / basis) DESC" : "(wins * 1.0 / trades) DESC, pnl DESC";
    const rows = this.db.prepare(`SELECT t.wallet AS wallet, SUM(t.pnl) AS pnl, SUM(t.basis) AS basis, COUNT(*) AS trades, SUM(CASE WHEN t.pnl > 0 THEN 1 ELSE 0 END) AS wins,
        CASE WHEN COALESCE(p.public, 0) = 1 THEN COALESCE(p.display_name, '') ELSE '' END AS display_name, COALESCE(p.public, 0) AS pub
      FROM paper_trades t LEFT JOIN profiles p ON p.wallet = t.wallet
      WHERE t.kind IN ('reduce', 'close', 'liquidation', 'adl') AND t.ts >= ? AND t.ts < ? AND COALESCE(p.hide_board, 0) = 0
      GROUP BY t.wallet HAVING COUNT(*) >= ? AND SUM(t.basis) > 0 ORDER BY ${order}, t.wallet LIMIT ?`).all(sinceSec, untilSec, minTrades, limit) as Record<string, unknown>[];
    return rows.map((r) => ({ wallet: String(r.wallet), displayName: String(r.display_name), isPublic: Number(r.pub) === 1, pnl: big(r.pnl), basis: big(r.basis), trades: n(r.trades), wins: n(r.wins) }));
  }
  /** The wallet's profile (private defaults when it has none), for the owner's own identity in the account summary. */
  profileOf(wallet: string) { return this.social.getProfile(wallet); }
  /** One wallet's numbers for the same window (for "your rank"), even when private. */
  walletStats(wallet: string, sinceSec: number, untilSec = Number.MAX_SAFE_INTEGER): LeaderRow {
    const r = this.db.prepare(`SELECT COALESCE(SUM(pnl), 0) AS pnl, COALESCE(SUM(basis), 0) AS basis, COUNT(*) AS trades, COALESCE(SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END), 0) AS wins
      FROM paper_trades WHERE wallet = ? AND kind IN ('reduce', 'close', 'liquidation', 'adl') AND ts >= ? AND ts < ?`).get(wallet, sinceSec, untilSec) as Record<string, unknown>;
    return { wallet, displayName: "", isPublic: false, pnl: big(r.pnl), basis: big(r.basis), trades: n(r.trades), wins: n(r.wins) };
  }
  /** Trade-log totals per market for analytics (volume and counts). */
  tradeTotals(): Map<string, { trades: number; traders: number; volume: bigint }> {
    const rows = this.db.prepare("SELECT mint, COUNT(*) AS trades, COUNT(DISTINCT wallet) AS traders, SUM(size) AS volume FROM paper_trades GROUP BY mint").all() as Record<string, unknown>[];
    return new Map(rows.map((r) => [String(r.mint), { trades: n(r.trades), traders: n(r.traders), volume: big(r.volume) }]));
  }
  activeTraders(sinceSec: number): number { return n((this.db.prepare("SELECT COUNT(DISTINCT wallet) AS c FROM paper_trades WHERE ts >= ?").get(sinceSec) as { c: number }).c); }
}
export interface LeaderRow { wallet: string; displayName: string; isPublic: boolean; pnl: bigint; basis: bigint; trades: number; wins: number }
