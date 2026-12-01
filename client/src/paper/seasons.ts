/**
 * PAPER seasons: fixed-length time windows that only scope the leaderboard. They are computed from two settings, never stored, and accounts are
 * never reset. Season `i` covers [start + i * days, start + (i + 1) * days) in unix seconds: the start is included, the end is not, so a trade
 * closed exactly at the end belongs to the next season. Before `start` there is no current season (season 0 is upcoming).
 */
export const SEASON_DAY_SEC = 86_400;
/** Season 0 starts here when PAPER_SEASON_START is unset (a Monday, so two-week seasons begin on Mondays). */
export const DEFAULT_SEASON_START = "2026-01-05T00:00:00Z";
export const DEFAULT_SEASON_DAYS = 14;

export interface SeasonConfig { /** unix seconds of season 0's first second */ startSec: number; days: number }
export interface SeasonWindow { index: number; startTs: number; /** exclusive */ endTs: number }

/** Parses PAPER_SEASON_START (an ISO date "2026-01-05" or date-time; a bare date is UTC). Throws on anything else. */
export function parseSeasonStart(v: string | undefined): number {
  const s = (v === undefined || v === "" ? DEFAULT_SEASON_START : v).trim();
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(s)) throw new Error("PAPER_SEASON_START must be an ISO date such as 2026-01-05 or 2026-01-05T00:00:00Z");
  const iso = s.replace(" ", "T");
  const ms = Date.parse(!iso.includes("T") ? `${iso}T00:00:00Z` : /(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`); // no zone = UTC
  if (!Number.isFinite(ms)) throw new Error("PAPER_SEASON_START is not a valid date");
  return Math.floor(ms / 1000);
}
/** PAPER_SEASON_DAYS: an integer from 1 to 365 (default 14). */
export function parseSeasonDays(v: string | undefined): number {
  if (v === undefined || v === "") return DEFAULT_SEASON_DAYS;
  if (!/^\d{1,3}$/.test(v) || Number(v) < 1 || Number(v) > 365) throw new Error("PAPER_SEASON_DAYS must be an integer from 1 to 365");
  return Number(v);
}

export const defaultSeasonConfig = (): SeasonConfig => ({ startSec: parseSeasonStart(undefined), days: DEFAULT_SEASON_DAYS });

/** The window of season `index` (>= 0). */
export function seasonWindow(cfg: SeasonConfig, index: number): SeasonWindow {
  const len = cfg.days * SEASON_DAY_SEC;
  return { index, startTs: cfg.startSec + index * len, endTs: cfg.startSec + (index + 1) * len };
}
/** The season that contains `nowSec`, or -1 before the first one starts. */
export function seasonIndexAt(cfg: SeasonConfig, nowSec: number): number {
  if (nowSec < cfg.startSec) return -1;
  return Math.floor((nowSec - cfg.startSec) / (cfg.days * SEASON_DAY_SEC));
}
export interface SeasonList {
  /** null before the first season starts */ current: (SeasonWindow & { secondsLeft: number }) | null;
  /** The next season to start when none is running yet (season 0), else null. */ upcoming: SeasonWindow | null;
  /** Finished seasons, most recent first (at most `limit`). */ past: SeasonWindow[]; pastTotal: number;
}
export function listSeasons(cfg: SeasonConfig, nowSec: number, limit = 50): SeasonList {
  const i = seasonIndexAt(cfg, nowSec);
  if (i < 0) return { current: null, upcoming: seasonWindow(cfg, 0), past: [], pastTotal: 0 };
  const w = seasonWindow(cfg, i);
  const past: SeasonWindow[] = [];
  for (let k = i - 1; k >= 0 && past.length < limit; k--) past.push(seasonWindow(cfg, k));
  return { current: { ...w, secondsLeft: Math.max(0, w.endTs - nowSec) }, upcoming: null, past, pastTotal: i };
}
/** What a leaderboard's `season` parameter means: null = all time, a window, or "upcoming" (no season yet), or undefined when it is not valid (including a future index). */
export function resolveSeason(cfg: SeasonConfig, nowSec: number, param: string): SeasonWindow | null | "upcoming" | undefined {
  if (param === "all") return null;
  const cur = seasonIndexAt(cfg, nowSec);
  if (param === "current") return cur < 0 ? "upcoming" : seasonWindow(cfg, cur);
  if (!/^\d{1,6}$/.test(param)) return undefined;
  const i = Number(param);
  return i > cur ? undefined : seasonWindow(cfg, i);
}
