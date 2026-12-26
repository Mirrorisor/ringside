"""
The range rule on real minute prices: how full the vault may get, and what each choice costs in room for traders.

A compiled port of run() in sim/private_book.py (rules `today` and `range`), so that a year of minutes takes seconds. At hourly steps
it gives the same figures as the original (sim/test_sims.py checks that). At minute steps a position is forfeited after `grace`
minutes out of range, near the pilot's 300 slots, instead of an hour. It adds what the question needs:

  fill          new opens stop once this share of LP capital is reserved
  leave         LPs want out: the share of the vault they pull each hour, as long as `leave_to` lets them
  leave_to      withdrawals stop once this share of LP capital is reserved (1.0 is what the program allows)
  margin, edge  the margin past the range, and whether it is a share of the range edge instead of the entry
  net           leave the collateral out of the bound (open question 2 of docs/risk-total.md)
  crowd         +1 or -1: `follow` is then the share of traders on that side, and not the share that follows the last day's move
  worst_price   a winner is forfeited at the best price of its minute for the trader
  prompt        winners refresh within about a minute, not 95% within an hour
  funding       yearly, as a share of notional, paid by both sides to the vault

Sets (`--set`, or all of them; about 6 minutes on 4 cores):

  years         full years 2021 to 2026, with ordinary traders and in a harsher test (90% trend followers, 5 minutes of grace, worst
                price), each with slow and with prompt refreshes
  crowded       five crashes and two rallies with 80% or 100% of traders on the winning side
  leaving       the same events at the recommended stops, with LPs leaving at 5% of the vault an hour
  income        what funding does for the vault over full years

Prices come from sim/minute_prices.py. Traders and positions are simulated, so a seed changes the traders and never the prices.
Needs numba.

Usage: python3 sim/private_book_minute.py [--set years] [--jobs 4] [--out sim/results-private-book-minute.json]
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from multiprocessing import Pool

import numpy as np
from numba import njit

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import private_book as pb  # noqa: E402
from minute_prices import minute  # noqa: E402

BAND, MAINT, FMAX, MAX_LEV, MAX_NOTIONAL = pb.BAND, pb.MAINT, pb.FMAX, pb.MAX_LEV, pb.MAX_NOTIONAL
MULT, OPEN_FEE, LP0, REFRESH_AT, RANGE_LIFE_H = pb.MAX_PAYOUT_MULT, pb.OPEN_FEE, pb.LP0, pb.REFRESH_AT, pb.RANGE_LIFE_H
WIDTHS = np.array(pb.WIDTHS)
MAX_POSITIONS = 20_000
HOUR = 60

# --- the model: the spec's maths as in private_book.py, compiled --------------------------------------


@njit(cache=True)
def nmax_side(side, C, band_lo, band_hi, lo, hi):
    n = min(C * MAX_LEV, MAX_NOTIONAL)
    for E in (band_lo, band_hi):
        for m in (lo, hi):
            D = FMAX * E - side * (m - E) + m * MAINT
            if D > 0:
                n = min(n, C * E / D)
    return n if n >= 1e-6 else 0.0


@njit(cache=True)
def side_bound(side, n, C, E, lo, hi, g, edge, net):
    if n <= 0:
        return 0.0
    far = hi - E if side > 0 else E - lo
    base = E
    if edge:
        base = max(hi, E) if side > 0 else lo
    return (0.0 if net else C) + n * (max(far, 0.0) + g * base) / E


@njit(cache=True)
def live_bound(nl, ns, C, tier, E, lo, hi, g, edge, net):
    return min(max(side_bound(1, nl, C, E, lo, hi, g, edge, net), side_bound(-1, ns, C, E, lo, hi, g, edge, net)), tier * MULT)


@njit(cache=True)
def healthy(side, N, C, E, m):
    return (C - N * FMAX) * E + side * N * (m - E) >= N * m * MAINT


@njit(cache=True)
def nearest_widths(w):
    if w == WIDTHS[0]:
        return (0, 1, 2)
    return (1, 0, 2) if w == WIDTHS[1] else (2, 1, 0)


@njit(cache=True)
def core(close, high, low, start, tier_, width_, share_, hold_, lazy_, follow_, fill_at_, rng, per_hour, grace, uptime,
         today, g, edge, net, fill, crowd, worst_price, funding, leave, leave_to, leave_from):
    """Returns the reserved share and the vault's worth (its money less what open positions are up) at every step, then the totals."""
    steps, day, life = len(close), 24 * per_hour, RANGE_LIFE_H * per_hour
    F = np.zeros((MAX_POSITIONS, 11))               # side, N, C, E, lo, hi, width, tier, nmax long, nmax short, bound
    K = np.zeros((MAX_POSITIONS, 5), np.int64)      # lazy, refreshed, opened, steps out of range, close at
    reserved, worth = np.zeros(steps), np.zeros(steps)
    n, lp, left = 0, LP0, 0.0
    opened = refused = over = shortfalls = forfeits = settled = 0
    short_usd = over_usd = collateral = capital = 0.0
    for t in range(steps):
        P = close[t]
        trend = 1 if t >= day and close[t] >= close[t - day] else -1
        kept = 0
        for i in range(n):
            side, N, C, E, lo, hi, w, tier, nl, ns, bound = F[i]
            due = 0
            if P < lo or P > hi or t - K[i, 1] >= life:
                K[i, 3] += 1
                if K[i, 3] > grace:
                    due = 2
            else:
                K[i, 3] = 0
            if due == 0 and t >= K[i, 4]:
                due = 1
            if due:
                M = P
                if worst_price and due == 2:
                    if side > 0 and P > hi:
                        M = high[t]
                    elif side < 0 and P < lo:
                        M = low[t]
                pay = min(max(C + side * N * (M - E) / E - N * funding * (t - K[i, 2]), 0.0), tier * MULT)
                reserve = bound + (C if net else 0.0)
                if pay > reserve + 1e-6:
                    over += 1
                    over_usd += pay - reserve
                owed = pay - C
                if owed > lp:
                    shortfalls += 1
                    short_usd += owed - lp
                    owed = lp
                lp -= owed
                settled += 1
                forfeits += due == 2
                continue
            centre = 0.5 * (lo + hi)
            half = 0.5 * (hi - lo) / centre
            wants = abs(P / centre - 1) > REFRESH_AT * half or t - K[i, 1] >= life - per_hour or K[i, 3] > 0
            if wants and not K[i, 0] and rng.random() < uptime:
                for j in nearest_widths(w):
                    lo2, hi2 = P * (1 - WIDTHS[j]), P * (1 + WIDTHS[j])
                    if healthy(side, N, C, E, lo2) and healthy(side, N, C, E, hi2):
                        F[i, 4], F[i, 5], F[i, 6] = lo2, hi2, WIDTHS[j]
                        F[i, 10] = live_bound(nl, ns, C, tier, E, lo2, hi2, g, edge, net)
                        K[i, 1], K[i, 3] = t, 0
                        break
            if kept != i:
                F[kept] = F[i]
                K[kept] = K[i]
            kept += 1
        n = kept

        total = gains = 0.0
        for i in range(n):
            total += F[i, 7] * MULT if today else F[i, 10]
            gains += min(max(F[i, 2] + F[i, 0] * F[i, 1] * (P - F[i, 3]) / F[i, 3], 0.0), F[i, 7] * MULT) - F[i, 2]
        if leave > 0 and t >= leave_from and t % per_hour == 0:
            out = min(leave * lp, lp - total / leave_to)
            if out > 0:
                lp -= out
                left += out
        reserved[t] = total / lp if lp > 0 else np.inf
        worth[t] = (lp - gains + left) / LP0        # money that LPs took out still counts as theirs

        for q in range(start[t], start[t + 1]):
            tier, w = tier_[q], width_[q]
            C = tier - OPEN_FEE
            towards = trend if crowd == 0 else crowd
            side = towards if follow_[q] else -towards
            band_lo, band_hi, lo, hi = P * (1 - BAND), P * (1 + BAND), P * (1 - w), P * (1 + w)
            nl, ns = nmax_side(1, C, band_lo, band_hi, lo, hi), nmax_side(-1, C, band_lo, band_hi, lo, hi)
            N = share_[q] * (nl if side > 0 else ns)
            E = P * (1 + BAND * (2 * fill_at_[q] - 1))
            at_request = max(live_bound(nl, ns, C, tier, band_lo, lo, hi, g, edge, net), live_bound(nl, ns, C, tier, band_hi, lo, hi, g, edge, net))
            if total + (tier * MULT if today else at_request) > fill * lp or n >= MAX_POSITIONS:
                refused += 1
                continue
            bound = live_bound(nl, ns, C, tier, E, lo, hi, g, edge, net)
            F[n] = np.array([side, N, C, E, lo, hi, w, tier, nl, ns, bound])
            K[n] = np.array([lazy_[q], t, t, 0, t + hold_[q]])
            n += 1
            total += tier * MULT if today else bound
            opened += 1
        for i in range(n):
            collateral += F[i, 2]
        capital += max(lp, 1e-9)
    return reserved, worth, (opened, refused, over, shortfalls, forfeits, settled), (short_usd, over_usd, collateral / capital, lp, left)


# --- one run --------------------------------------------------------------------------------------------


def traders(rng: np.random.Generator, steps: int, per_hour: int, follow: float) -> tuple:
    """The stream of would-be openers of private_book.traders, drawn in one go."""
    counts = rng.poisson(pb.ARRIVALS_PER_HOUR / per_hour, steps)
    start = np.concatenate([[0], np.cumsum(counts)]).astype(np.int64)
    n = int(start[-1])
    return (start, rng.choice(pb.TIERS, n, p=pb.TIER_P), rng.choice(WIDTHS, n), rng.uniform(pb.SIZE_LO, pb.SIZE_HI, n),
            np.maximum(1, rng.exponential(pb.HOLD_MEAN_H * per_hour, n)).astype(np.int64), (rng.random(n) < pb.LAZY).astype(np.int64),
            (rng.random(n) < follow).astype(np.int64), rng.random(n))


def longest(flags: np.ndarray) -> int:
    edges = np.diff(np.concatenate([[0], flags.astype(np.int8), [0]]))
    ends, starts = np.flatnonzero(edges == -1), np.flatnonzero(edges == 1)
    return int((ends - starts).max()) if len(ends) else 0


def run(close, high, low, stream, rng, *, per_hour=HOUR, grace=2, prompt=False, uptime=None, rule="range", margin=pb.G_PYTH, edge=False,
        net=False, fill=1.0, crowd=0, worst_price=False, funding=0.0, leave=0.0, leave_to=1.0, leave_from=0, window=None) -> dict:
    """One rule on one path. `window` (first and last step) limits the stress and vault figures to an event after a warm-up."""
    if uptime is None:
        uptime = pb.REFRESH_UPTIME if prompt else 1 - (1 - pb.REFRESH_UPTIME) ** (1 / per_hour)
    reserved, worth, counts, sums = core(close, high, low, *stream, rng, per_hour, grace, uptime, rule == "today", margin, edge, net, fill,
                                         crowd, worst_price, funding / (365 * 24 * per_hour), leave, leave_to, leave_from)
    a, b = window or (0, len(close))
    stressed, base = reserved[a:b] > 1 + 1e-9, worth[a] if window else 1.0
    out = dict(zip(("opened", "refused", "over_bound", "shortfall", "forfeits", "settled"), map(int, counts)))
    out |= dict(zip(("shortfall_usd", "over_bound_usd", "capacity", "final_lp", "left"), map(float, sums)))
    return out | dict(stress_share=float(stressed.mean()), stress_hours=float(stressed.sum() / per_hour), longest_stress_hours=longest(stressed) / per_hour,
                      peak=float(reserved[a:b].max()), vault_change=float(worth[b - 1] / base - 1), vault_low=float(worth[a:b].min() / base - 1))


# --- the sets --------------------------------------------------------------------------------------------

MARKETS = ("SOL", "BTC", "ETH")
YEARS = {str(y): (f"{y}-01-01", f"{y + 1}-01-01") for y in range(2021, 2026)} | {"2026": ("2026-01-01", "2026-12-20")}
RECOMMENDED = {"SOL": 0.85, "BTC": 0.90, "ETH": 0.90}
MARGINS = {"lower": {"SOL": 0.12, "BTC": 0.08, "ETH": 0.10}, "higher": {"SOL": 0.15, "BTC": 0.10, "ETH": 0.12}}   # proposed in review
# name: (warm-up starts, event starts, event ends, runs end, winning side, markets)
EVENTS = {
    "Mar 2020 crash": ("2020-03-01", "2020-03-11", "2020-03-16", "2020-03-20", -1, MARKETS[1:]),
    "May 2021 crash": ("2021-05-08", "2021-05-17", "2021-05-25", "2021-05-26", -1, MARKETS),
    "Nov 2022 crash": ("2022-10-28", "2022-11-06", "2022-11-15", "2022-11-16", -1, MARKETS),
    "Aug 2024 crash": ("2024-07-25", "2024-08-01", "2024-08-11", "2024-08-12", -1, MARKETS),
    "Oct 2025 crash": ("2025-10-01", "2025-10-10", "2025-10-13", "2025-10-15", -1, MARKETS),
    "Aug 2021 rally": ("2021-08-08", "2021-08-15", "2021-09-10", "2021-09-12", 1, MARKETS[:1]),
    "Jan 2023 rally": ("2022-12-30", "2023-01-07", "2023-01-17", "2023-01-20", 1, MARKETS),
}
PRICES: dict[str, tuple[int, np.ndarray]] = {}


def with_margin(name: str):
    return lambda s: dict(fill=0.85, margin=MARGINS[name][s], edge=True)


OPTIONS = {
    "today": lambda s: dict(rule="today"), "range as written": lambda s: {}, "95% stop": lambda s: dict(fill=0.95),
    "90% stop": lambda s: dict(fill=0.90), "85% stop": lambda s: dict(fill=0.85),
    "85% stop, lower margins": with_margin("lower"), "85% stop, higher margins": with_margin("higher"),
}
HARSHER = dict(follow=0.9, grace=5, worst_price=True)


def cases() -> list[tuple]:
    """(set, market, period, label, test, options, seeds)"""
    out = []
    for label, option in OPTIONS.items():
        for test, extra in (("ordinary", {}), ("harsher", HARSHER)):
            for prompt in (False, True):
                out += [("years", s, y, label, test, option(s) | extra | dict(prompt=prompt), 2) for s in MARKETS for y in YEARS]
    event = dict(prompt=True, worst_price=True)
    for name, (*_, side, markets) in EVENTS.items():
        for s in markets:
            for share in (0.8, 1.0):
                crowd = event | dict(crowd=side, follow=share)
                for label, option in OPTIONS.items():
                    if label != "range as written":
                        out += [("crowded", s, name, label, f"{share:.0%}, {g} min grace", option(s) | crowd | dict(grace=g), 4) for g in (2, 10)]
                stop = RECOMMENDED[s]
                for label, o in (("nobody leaves", {}), ("leave to 100%", dict(leave=0.05)), ("leave to the stop", dict(leave=0.05, leave_to=stop)),
                                 ("collateral left out", dict(net=True))):
                    out.append(("leaving", s, name, label, f"{share:.0%}, 5 min grace", crowd | dict(fill=stop, grace=5) | o, 4))
    for follow in (0.5, 0.65):
        for funding in ((0.0,) if follow == 0.5 else (0.0, 0.15, 0.30, 0.45)):
            out += [("income", s, y, "90% stop", f"{funding:.0%} funding, {follow:.0%} follow", dict(fill=0.90, funding=funding, follow=follow), 2)
                    for s in MARKETS for y in YEARS]
    return out


def one(job: tuple) -> dict:
    market, period, options, seed = job
    options = dict(options)
    follow = options.pop("follow", pb.FOLLOW_TREND)
    t0, ohlc = PRICES[market]
    if period in YEARS:
        a, b = map(minute, YEARS[period])
    else:
        a, on, off, b = map(minute, EVENTS[period][:4])
        options |= dict(window=(on - a, off - a), leave_from=on - a)
    _, high, low, close = ohlc[a - t0:b - t0].T.copy()
    stream = traders(np.random.default_rng(2000 + seed), len(close), HOUR, follow)
    return run(close, high, low, stream, np.random.default_rng(3000 + seed), **options)


def summarize(rows: list[dict]) -> dict:
    """The mean over the seeds, and the worst seed where the worst is what counts."""
    mean, worst = lambda k: float(np.mean([r[k] for r in rows])), lambda k: max(r[k] for r in rows)
    out = {k: mean(k) for k in ("capacity", "stress_share", "stress_hours", "over_bound", "left", "vault_change", "vault_low")}
    out |= {"worst_" + k: worst(k) for k in ("stress_share", "stress_hours", "longest_stress_hours", "peak", "over_bound_usd", "shortfall", "shortfall_usd")}
    out["worst_over_bound_share"] = max(r["over_bound"] / max(r["settled"], 1) for r in rows)
    out["worst_vault_low"] = min(r["vault_low"] for r in rows)
    # an emptied vault has no finite peak
    return {k: v if isinstance(v, int) else round(v, 6) if np.isfinite(v) else None for k, v in out.items()}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--set", choices=("years", "crowded", "leaving", "income"), action="append")
    ap.add_argument("--data", default="sim/data")
    ap.add_argument("--jobs", type=int, default=os.cpu_count())
    ap.add_argument("--out", default="sim/results-private-book-minute.json")
    a = ap.parse_args(argv)
    pb.self_check()
    for s in MARKETS:
        with np.load(os.path.join(a.data, f"binance-1m-{s}.npz")) as f:
            PRICES[s] = int(f["t0"]), f["ohlc"]
    todo = [c for c in cases() if not a.set or c[0] in a.set]
    with Pool(a.jobs) as pool:          # forked, so each worker sees PRICES
        done = iter(pool.map(one, [(s, period, o, seed) for _, s, period, _, _, o, seeds in todo for seed in range(seeds)], chunksize=1))
    rows = [dict(set=name, market=s, period=period, option=label, test=test, settings=o, seeds=seeds, **summarize([next(done) for _ in range(seeds)]))
            for name, s, period, label, test, o, seeds in todo]
    with open(a.out, "w") as f:
        f.write("[\n" + ",\n".join(json.dumps(r) for r in rows) + "\n]\n")
    print(f"{len(rows)} rows, {sum(r['seeds'] for r in rows)} runs in {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
