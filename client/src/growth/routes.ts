/**
 * Growth routes, mounted by the social server through ONE hook (SocialOptions.growth). Routes:
 *
 *   GET  /social/invite                      sign-in required -> {code, url, invited, active, minTrades}
 *   POST /social/invite/claim {code}         sign-in required; always {ok: true} (it never says whether the code was valid or used)
 *   GET  /paper/leaderboard?metric=invites&season=current|<index>|all&limit    sign-in required, like the other leaderboards on this branch
 *   GET  /paper/challenge                    PUBLIC (sign-in optional, adds `me`): today's challenge and its top 10
 *   GET  /paper/challenge/history?days=7     PUBLIC: winners of the previous days (1 to 30)
 *   GET  /paper/challenge/post?date=YYYY-MM-DD   sign-in AND a wallet in PAPER_ADMIN_WALLETS: the X post text for a finished day's winner
 *   GET  /paper/admin/stats                  sign-in AND a wallet in PAPER_ADMIN_WALLETS: aggregate counts from our own database (see adminstats.ts); cached 60 s
 * A `ref` field on POST /auth/verify is claimed through the same rules as /social/invite/claim (see referrals.ts). All of it is paper.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SocialStore } from "../social/store.js";
import { isWallet } from "../social/siws.js";
import { resolveSeason, seasonWindow, defaultSeasonConfig, type SeasonConfig } from "../paper/seasons.js";
import { usd } from "../paper/service.js";
import { Referrals, type ReferralOptions } from "./referrals.js";
import { AdminStats } from "./adminstats.js";
import { Challenges, addDays, parseTz, validDate } from "./challenge.js";

export interface GrowthContext {
  req: IncomingMessage; res: ServerResponse; /** the signed-in wallet, or null */ me: string | null; path: string; method: string; url: URL;
  readJson: () => Promise<Record<string, unknown>>; send: (status: number, body: unknown) => void;
  /** Seconds to wait when the caller is over the write limit, else 0. */ limitWrite: () => number;
}
export interface Growth {
  /** True for the paths this module serves (the social server then calls `handle` instead of requiring sign-in itself). */
  owns(path: string, url: URL): boolean;
  /** Serves a request `owns` accepted. Always answers (errors included). */
  handle(c: GrowthContext): Promise<void>;
  /** Called after a successful sign-in; never throws. `ref` is the optional invite code from the sign-in request. */
  signedIn(e: { wallet: string; ip: string; nowMs: number; ref?: unknown }): void;
}
export interface GrowthOptions {
  store: SocialStore; secret: string; domain: string; now?: () => number;
  /** PAPER_CHALLENGE_TZ (default Australia/Perth) */ tz?: string;
  /** PAPER_ADMIN_WALLETS */ adminWallets?: string[];
  /** The paper leaderboard's minimum closed trades (default 3) */ minTrades?: number;
  /** How long /paper/admin/stats is reused (default 60 s) */ adminCacheMs?: number;
  season?: SeasonConfig; claimWindowSec?: number; dailyCap?: number; cacheMs?: number;
}

/** PAPER_ADMIN_WALLETS and PAPER_CHALLENGE_TZ from the environment; throws on a malformed value so a typo is not silently ignored. */
export function growthEnv(env: Record<string, string | undefined>): { tz: string; adminWallets: string[] } {
  const adminWallets = (env.PAPER_ADMIN_WALLETS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const w of adminWallets) if (!isWallet(w)) throw new Error("PAPER_ADMIN_WALLETS must be a comma-separated list of wallet addresses");
  return { tz: parseTz(env.PAPER_CHALLENGE_TZ), adminWallets };
}

class GrowthError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }
const bad = (code: string, message: string) => new GrowthError(400, code, message);
const intParam = (v: string | null, def: number, min: number, max: number, name: string) => {
  if (v === null || v === "") return def;
  if (!/^\d{1,9}$/.test(v) || Number(v) < min) throw bad("invalid_param", `${name} must be an integer from ${min}.`);
  return Math.min(Number(v), max);
};

export function createGrowth(o: GrowthOptions): Growth {
  const now = o.now ?? Date.now;
  const minTrades = o.minTrades ?? 3;
  const refOpts: ReferralOptions = { secret: o.secret, now, minTrades, claimWindowSec: o.claimWindowSec, dailyCap: o.dailyCap };
  const referrals = new Referrals(o.store, refOpts);
  const challenges = new Challenges(o.store.database, { tz: parseTz(o.tz), now, cacheMs: o.cacheMs });
  const admins = new Set(o.adminWallets ?? []);
  const adminStats = new AdminStats(o.store.database, { tz: parseTz(o.tz), now, minTrades, cacheMs: o.adminCacheMs });
  const season = o.season ?? defaultSeasonConfig();
  const inviteUrl = (code: string) => `https://${o.domain}/?ref=${code}`;

  function invitesBoard(me: string, url: URL) {
    const sp = url.searchParams.get("season") ?? "current", limit = intParam(url.searchParams.get("limit"), 25, 1, 100, "limit");
    if (!/^(current|all|\d{1,6})$/.test(sp)) throw bad("invalid_param", "season must be current, all, or a season index.");
    const nowSec = Math.floor(now() / 1000), w = resolveSeason(season, nowSec, sp);
    if (w === undefined) throw bad("invalid_param", "season must be current, all, or the index of a season that has started.");
    let since = 0, until = Number.MAX_SAFE_INTEGER, scope: Record<string, unknown>, upcoming = false;
    if (w === "upcoming") { upcoming = true; const s0 = seasonWindow(season, 0); since = until = s0.startTs; scope = { season: "current", upcoming: s0 }; }
    else if (w === null) scope = { season: "all" };
    else { since = w.startTs; until = w.endTs; scope = { season: w.index, startTs: w.startTs, endTs: w.endTs, current: nowSec < w.endTs, secondsLeft: Math.max(0, w.endTs - nowSec) }; }
    const row = (wallet: string, displayName: string, c: { active: number; invited: number }, rank?: number) => {
      const s = referrals.tradeStats(wallet, since, until);
      return { paper: true as const, rank, wallet, displayName, activeInvites: c.active, invited: c.invited, pnl: usd(BigInt(s.pnl)), roiBps: s.basis > 0 ? Math.floor((s.pnl * 10_000) / s.basis) : 0,
        winRate: s.trades ? s.wins / s.trades : 0, trades: s.trades, wins: s.wins, volumeBasis: usd(BigInt(s.basis)) };
    };
    const rows = upcoming ? [] : referrals.leaderboard(since, until, limit);
    return {
      paper: true as const, metric: "invites", ...scope, minTrades,
      note: `Referrals made in this season: wallets that signed up through your invite link and have closed at least ${minTrades} paper trades. Best-effort anti-abuse only; paper trading has no prizes.`,
      leaders: rows.map((r, i) => row(r.wallet, r.displayName, { active: r.active, invited: r.invited }, i + 1)),
      me: row(me, o.store.getProfile(me).displayName, upcoming ? { active: 0, invited: 0 } : referrals.walletCounts(me, since, until)),
    };
  }

  const handle = async (c: GrowthContext) => {
    const { path, method, me, url } = c;
    const paperPath = path.startsWith("/paper/");
    const need = (m: string) => { if (method !== m) throw new GrowthError(405, "method_not_allowed", "Method not allowed."); };
    const signedIn = (): string => { if (!me) throw new GrowthError(401, "unauthorized", "Sign in required."); return me; };
    try {
      if (path === "/social/invite") {
        need("GET");
        const i = referrals.info(signedIn());
        return c.send(200, { code: i.code, url: inviteUrl(i.code), invited: i.invited, active: i.active, minTrades });
      }
      if (path === "/social/invite/claim") {
        need("POST");
        const who = signedIn();
        if (c.limitWrite()) throw new GrowthError(429, "rate_limited", "Too many requests.");
        const b = await c.readJson();
        for (const k of Object.keys(b)) if (k !== "code") throw bad("unknown_field", `Unknown field: ${k.slice(0, 40)}`);
        referrals.claim(who, b.code); // the outcome is deliberately not reported: no oracle for valid codes
        return c.send(200, { ok: true });
      }
      if (path === "/paper/leaderboard") { need("GET"); return c.send(200, invitesBoard(signedIn(), url)); }
      if (path === "/paper/challenge") { need("GET"); return c.send(200, challenges.view(challenges.today(), me ?? undefined)); }
      if (path === "/paper/challenge/history") { need("GET"); return c.send(200, challenges.history(intParam(url.searchParams.get("days"), 7, 1, 30, "days"))); }
      if (path === "/paper/admin/stats") {
        need("GET");
        const who = signedIn();
        if (!admins.has(who)) throw new GrowthError(403, "forbidden", "Forbidden.");
        return c.send(200, adminStats.view());
      }
      if (path === "/paper/challenge/post") {
        need("GET");
        const who = signedIn();
        if (!admins.has(who)) throw new GrowthError(403, "forbidden", "Forbidden.");
        const date = url.searchParams.get("date");
        if (!validDate(date)) throw bad("invalid_param", "date must be YYYY-MM-DD.");
        if (addDays(date, 1) > challenges.today()) throw new GrowthError(409, "day_not_finished", "That day has not finished yet.");
        const p = challenges.post(date, o.domain);
        if (!p) throw new GrowthError(404, "no_winner", "Nobody won that day.");
        return c.send(200, { paper: true, date, text: p.text, length: p.text.length, winner: p.winner });
      }
      throw new GrowthError(404, "not_found", "Not found.");
    } catch (e) {
      if (!(e instanceof GrowthError)) throw e;
      c.send(e.status, paperPath ? { paper: true, error: { code: e.code, message: e.message } } : { error: { code: e.code, message: e.message } });
    }
  };

  return {
    owns: (path, url) => path === "/social/invite" || path === "/social/invite/claim" || path === "/paper/admin/stats" || path === "/paper/challenge" || path.startsWith("/paper/challenge/")
      || (path === "/paper/leaderboard" && url.searchParams.get("metric") === "invites"),
    handle,
    signedIn(e) {
      try {
        referrals.recordSignIn(e.wallet, e.ip, e.nowMs);
        if (e.ref !== undefined) referrals.claim(e.wallet, e.ref, e.nowMs);
      } catch (err) { console.error(`[growth] sign-in hook: ${(err as Error).message}`); }
    },
  };
}
