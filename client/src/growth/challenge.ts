/**
 * Daily paper-trading challenge. One challenge per local day (PAPER_CHALLENGE_TZ, default Australia/Perth), chosen by rotating through a fixed
 * list on the day's calendar date, so every process agrees without storing anything. Ranking is computed from the paper trade log
 * (paper_trades, indexed by ts) over the day window [start, end), cached for 30 s per day and challenge. Everything is PAPER: no real money.
 *
 * A "trade" is one closing event: a close, a partial reduce, a liquidation or an ADL. It belongs to the day in which it CLOSED, so a position
 * opened before the window and closed inside it counts, and one opened inside but still open at the end does not (yet). pnl is the realised
 * result net of fees and funding; a liquidation loses the whole collateral. Only positive results can win. Wallets with a private profile are
 * not listed (like the leaderboards) but still see their own rank. Ties: earliest close first (then lowest trade id, then wallet).
 */
import type { DatabaseSync } from "node:sqlite";

export const DAY_SEC = 86_400;
export const CACHE_MS = 30_000;
export const MIN_TRADES_TOP_TRADER = 3;
/** Smallest basis (collateral incl. fees) a trade needs to enter an ROI ranking, in micro-USDC ($5): keeps dust trades out. */
export const MIN_ROI_BASIS = 5_000_000;
export const MAJORS = ["hl:BTC", "hl:ETH", "hl:SOL"] as const;
/** Hyperliquid markets that count as memecoins (upper-case, without the "hl:" prefix). Every Solana token or pool market is a memecoin too. */
export const HL_MEMECOINS = ["DOGE", "SHIB", "KSHIB", "1000SHIB", "PEPE", "KPEPE", "1000PEPE", "BONK", "KBONK", "1000BONK", "FLOKI", "KFLOKI", "1000FLOKI", "WIF", "POPCAT", "FARTCOIN",
  "TRUMP", "PNUT", "GOAT", "MOODENG", "MEW", "BOME", "MEME", "PENGU", "TURBO", "NEIRO", "KNEIRO", "CHILLGUY", "BRETT", "SPX", "GIGA", "MOG", "PONKE", "MICHI", "MYRO", "KDOGS", "HMSTR", "ANIME", "VINE", "PUMP"] as const;
const CLOSING = "'reduce', 'close', 'liquidation', 'adl'";
const MAX_ROWS = 5_000;

export type ChallengeKind = "roi" | "usd";
export interface ChallengeDef { id: string; title: string; kind: ChallengeKind; rule: string }
const COMMON = "Counts closed trades (closes, partial reduces, liquidations and ADL) that closed inside the day window, including positions opened before the window and closed in it; fees and funding are included, a liquidation is a total loss. Only profitable results can win; ties go to the earliest close. Paper trading only.";
const roiNote = `A trade needs at least $${MIN_ROI_BASIS / 1e6} of collateral to be ranked.`;
export const CHALLENGES: readonly ChallengeDef[] = [
  { id: "majors-roi", title: "Best ROI on a single BTC/ETH/SOL trade", kind: "roi", rule: `Highest return on collateral (PnL / collateral) of one closed trade on BTC, ETH or SOL. ${roiNote} ${COMMON}` },
  { id: "meme-win", title: "Biggest memecoin win (USD PnL, single trade)", kind: "usd", rule: `Highest USD PnL of one closed trade on a memecoin (any non-BTC/ETH/SOL token market). ${COMMON}` },
  { id: "short-roi", title: "Best ROI on any short", kind: "roi", rule: `Highest return on collateral (PnL / collateral) of one closed short, on any market. ${roiNote} ${COMMON}` },
  { id: "top-trader", title: "Most profitable trader of the day", kind: "usd", rule: `Highest total realised PnL over all of a wallet's trades closed in the window, with at least ${MIN_TRADES_TOP_TRADER} closed trades; a tie goes to the wallet that reached the total first. ${COMMON}` },
  { id: "low-lev-roi", title: "Best ROI under 5x leverage", kind: "roi", rule: `Highest return on collateral (PnL / collateral) of one closed trade whose leverage (size / collateral) was below 5x. ${roiNote} ${COMMON}` },
];

// ---- time zone and days ----
export function parseTz(v: string | undefined): string {
  const tz = v === undefined || v.trim() === "" ? "Australia/Perth" : v.trim();
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { throw new Error(`PAPER_CHALLENGE_TZ must be an IANA time zone such as Australia/Perth (got "${tz.slice(0, 40)}")`); }
  return tz;
}
const parts = (tz: string, sec: number) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(sec * 1000)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute), s: Number(p.second) };
};
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
/** The local calendar date (YYYY-MM-DD) at a unix time. */
export function localDate(tz: string, sec: number): string { const p = parts(tz, sec); return `${pad(p.y, 4)}-${pad(p.mo)}-${pad(p.d)}`; }
export function validDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
/** Unix seconds of local midnight at the start of `date` in `tz`. */
export function dayStart(tz: string, date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d) / 1000;
  const off = (t: number) => { const p = parts(tz, t); return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) / 1000 - t; };
  const t1 = guess - off(guess);
  return guess - off(t1);
}
export interface DayWindow { date: string; startsAt: number; endsAt: number }
export function dayWindow(tz: string, date: string): DayWindow { return { date, startsAt: dayStart(tz, date), endsAt: dayStart(tz, addDays(date, 1)) }; }
/** The challenge of a local date: rotates through CHALLENGES by the date's day number. */
export function challengeFor(date: string): ChallengeDef {
  const [y, m, d] = date.split("-").map(Number);
  const n = Math.floor(Date.UTC(y, m - 1, d) / (DAY_SEC * 1000));
  return CHALLENGES[((n % CHALLENGES.length) + CHALLENGES.length) % CHALLENGES.length];
}

// ---- names ----
export const shortWallet = (w: string) => (w.length > 10 ? `${w.slice(0, 4)}..${w.slice(-4)}` : w);
/** A display name that is safe to paste into a post: no control or bidi characters, links, @mentions or #tags; at most 20 characters; the short wallet when nothing is left. */
export function postName(displayName: string, wallet: string): string {
  const s = displayName
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/[@＠#＃]\S*/g, " ")
    .replace(/(?:https?:\/\/|www\.)\S*/gi, " ")
    .replace(/\S+\.(?:com|net|org|io|xyz|app|gg|me|co|sol|fun|ly|to|tv|dev|ai|eth)\b\S*/gi, " ")
    .replace(/\s+/g, " ").trim();
  const cut = [...s].slice(0, 20).join("").trim();
  return cut || shortWallet(wallet);
}

// ---- ranking ----
export interface Entry { wallet: string; displayName: string; isPublic: boolean; /** bps for roi challenges, micro-USDC for usd ones */ raw: number; tradeId?: number; closedTs: number; trades?: number }
export const roiBps = (pnl: number, basis: number) => Math.floor((pnl * 10_000) / basis);
const money = (micro: number) => `$${(micro / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export function valueText(kind: ChallengeKind, raw: number): string {
  return kind === "roi" ? `+${(raw / 100).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}% ROI` : `+${money(raw)} PnL`;
}

export interface PublicEntry { rank: number; displayName: string; shortWallet: string; value: number; valueText: string; tradeId?: number; closedAt: number }
export interface ChallengeView {
  paper: true; id: string; date: string; title: string; rule: string; metric: "roiBps" | "pnlUsd"; startsAt: number; endsAt: number; secondsLeft: number;
  leaders: PublicEntry[]; me?: { rank: number | null; value?: number; valueText?: string; tradeId?: number };
  note: string;
}

export class Challenges {
  private cache = new Map<string, { at: number; list: Entry[] }>();
  private tradesTable = false;
  constructor(private db: DatabaseSync, private o: { tz: string; now?: () => number; cacheMs?: number; minTraderTrades?: number }) {}
  private now = () => (this.o.now ?? Date.now)();
  get tz() { return this.o.tz; }
  today(): string { return localDate(this.o.tz, Math.floor(this.now() / 1000)); }

  private hasTrades() {
    if (!this.tradesTable) this.tradesTable = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'paper_trades'").get();
    return this.tradesTable;
  }

  /** Every ranked wallet for a day (private ones included, flagged), best first. Cached for 30 s. */
  ranked(date: string): Entry[] {
    const def = challengeFor(date), key = `${date}|${def.id}`, t = this.now();
    const hit = this.cache.get(key);
    if (hit && t - hit.at < (this.o.cacheMs ?? CACHE_MS)) return hit.list;
    const list = this.compute(def, dayWindow(this.o.tz, date));
    this.cache.set(key, { at: t, list });
    if (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value as string);
    return list;
  }

  private compute(def: ChallengeDef, w: DayWindow): Entry[] {
    if (!this.hasTrades()) return [];
    const base = `FROM paper_trades t LEFT JOIN profiles p ON p.wallet = t.wallet WHERE t.kind IN (${CLOSING}) AND t.ts >= ? AND t.ts < ? AND t.pnl > 0`;
    const sel = "t.id AS id, t.ts AS ts, t.wallet AS wallet, t.pnl AS pnl, t.basis AS basis, COALESCE(p.display_name, '') AS dn, COALESCE(p.public, 0) AS pub";
    const args: (string | number)[] = [w.startsAt, w.endsAt];
    if (def.id === "top-trader") {
      const rows = this.db.prepare(`SELECT t.wallet AS wallet, SUM(t.pnl) AS total, COUNT(*) AS n, MAX(t.ts) AS ts, MAX(t.id) AS id, COALESCE(p.display_name, '') AS dn, COALESCE(p.public, 0) AS pub
        FROM paper_trades t LEFT JOIN profiles p ON p.wallet = t.wallet WHERE t.kind IN (${CLOSING}) AND t.ts >= ? AND t.ts < ?
        GROUP BY t.wallet HAVING COUNT(*) >= ? AND SUM(t.pnl) > 0 ORDER BY total DESC, ts ASC, id ASC, t.wallet ASC LIMIT ${MAX_ROWS}`).all(...args, this.o.minTraderTrades ?? MIN_TRADES_TOP_TRADER) as Record<string, unknown>[];
      return rows.map((r) => ({ wallet: String(r.wallet), displayName: String(r.dn), isPublic: Number(r.pub) === 1, raw: Number(r.total), closedTs: Number(r.ts), trades: Number(r.n) }));
    }
    let where = "", order = "t.pnl DESC";
    if (def.id === "majors-roi") { where = ` AND t.mint IN (${MAJORS.map(() => "?").join(",")})`; args.push(...MAJORS); }
    else if (def.id === "meme-win") {
      where = ` AND t.mint NOT IN (${MAJORS.map(() => "?").join(",")}) AND (t.mint NOT LIKE 'hl:%' OR UPPER(SUBSTR(t.mint, 4)) IN (${HL_MEMECOINS.map(() => "?").join(",")}))`;
      args.push(...MAJORS, ...HL_MEMECOINS);
    } else if (def.id === "short-roi") where = " AND t.side = 1";
    else if (def.id === "low-lev-roi") where = " AND t.collateral > 0 AND t.size < 5 * t.collateral";
    if (def.kind === "roi") { where += ` AND t.basis >= ${MIN_ROI_BASIS}`; order = "(t.pnl * 1.0 / t.basis) DESC"; }
    const rows = this.db.prepare(`SELECT ${sel} ${base}${where} ORDER BY ${order}, t.ts ASC, t.id ASC LIMIT ${MAX_ROWS}`).all(...args) as Record<string, unknown>[];
    const seen = new Set<string>(), out: Entry[] = [];
    for (const r of rows) { // one entry per wallet: its best trade (rows are already best first)
      const wallet = String(r.wallet);
      if (seen.has(wallet)) continue;
      seen.add(wallet);
      out.push({ wallet, displayName: String(r.dn), isPublic: Number(r.pub) === 1, raw: def.kind === "roi" ? roiBps(Number(r.pnl), Number(r.basis)) : Number(r.pnl), tradeId: Number(r.id), closedTs: Number(r.ts) });
    }
    return out;
  }

  private pub(e: Entry, rank: number, def: ChallengeDef): PublicEntry {
    return { rank, displayName: e.displayName, shortWallet: shortWallet(e.wallet), value: def.kind === "roi" ? e.raw : e.raw / 1e6, valueText: valueText(def.kind, e.raw), ...(e.tradeId !== undefined ? { tradeId: e.tradeId } : {}), closedAt: e.closedTs };
  }
  leaders(date: string, limit = 10): PublicEntry[] {
    const def = challengeFor(date);
    return this.ranked(date).filter((e) => e.isPublic).slice(0, limit).map((e, i) => this.pub(e, i + 1, def));
  }
  /** `me`'s place as if on the public board (a private wallet is ranked among the public ones but never listed). */
  rankOf(date: string, wallet: string): PublicEntry | null {
    const def = challengeFor(date), list = this.ranked(date);
    const i = list.findIndex((e) => e.wallet === wallet);
    if (i < 0) return null;
    return this.pub(list[i], 1 + list.slice(0, i).filter((e) => e.isPublic).length, def);
  }

  view(date: string, me?: string): ChallengeView {
    const def = challengeFor(date), w = dayWindow(this.o.tz, date), nowSec = Math.floor(this.now() / 1000);
    const v: ChallengeView = {
      paper: true, id: def.id, date, title: def.title, rule: def.rule, metric: def.kind === "roi" ? "roiBps" : "pnlUsd", startsAt: w.startsAt, endsAt: w.endsAt,
      secondsLeft: Math.max(0, w.endsAt - nowSec), leaders: this.leaders(date),
      note: `Day window in ${this.o.tz}. Realised results of closed paper trades; nothing here is real money.`,
    };
    if (me) { const r = this.rankOf(date, me); v.me = r ? { rank: r.rank, value: r.value, valueText: r.valueText, ...(r.tradeId !== undefined ? { tradeId: r.tradeId } : {}) } : { rank: null }; }
    return v;
  }
  /** Winners of the `days` local days before today, most recent first. */
  history(days: number) {
    const today = this.today(), out = [];
    for (let i = 1; i <= days; i++) {
      const date = addDays(today, -i), def = challengeFor(date), w = dayWindow(this.o.tz, date);
      out.push({ date, id: def.id, title: def.title, startsAt: w.startsAt, endsAt: w.endsAt, winner: this.leaders(date, 1)[0] ?? null });
    }
    return { paper: true as const, days, history: out };
  }
  /** The ready-to-post X text for a finished day's winner, or null when nobody won. Always under 280 characters and marked paper. */
  post(date: string, domain: string): { text: string; winner: PublicEntry } | null {
    const def = challengeFor(date), next = challengeFor(addDays(date, 1));
    const top = this.ranked(date).find((e) => e.isPublic);
    if (!top) return null;
    const winner = this.pub(top, 1, def);
    const name = postName(top.displayName, top.wallet);
    const build = (n: string, tags: boolean) => `🏆 Ringside daily challenge — ${def.title}\nWinner: ${n} with ${winner.valueText} (paper)\nTomorrow: ${next.title}\nPlay free: https://${domain}${tags ? "\n#Solana #memecoins" : ""}`;
    let n = name, text = build(n, true);
    if (text.length > 280) text = build(n, false);
    while (text.length > 280 && [...n].length > 4) { n = [...n].slice(0, -1).join("").trim() || shortWallet(top.wallet); text = build(n, false); }
    return { text, winner };
  }
}
