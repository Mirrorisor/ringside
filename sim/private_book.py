"""
Ringside private book: risk simulation for the keyless risk total (risk total plan, R PR2).

Four reserve rules run on the same price paths and the same stream of traders:

  today    every position reserves tier x 10 (max_payout_mult), as ringside_zk_perps does now.
  range    every position reserves its live bound (docs/risk-total.md section 3, zk/spec/riskbound.mjs):
           Nmax for each side from the public band and range, then the most it could be paid while the
           mark stays inside its range plus margin g, capped at tier x 10.
  netting  the range rule, but the market total nets longs against shorts with a live, exact
           aggregate of side x size (what the parked committee route of plan phase 3 would give):
           the largest total payout over one common price move, capped at the range total.
  perfect  the actual worst total payout over one common price move, knowing every side and size.
           A floor nobody can reach; it shows how much room the other rules leave.

Each rule admits its own book: an open goes in only when the rule's total plus the new position's
reserve fits within LP capital. LP capital moves with what the vault pays and receives at settle.

Reports, per market and rule: capacity (average open collateral per LP dollar), refused opens,
hours in stress mode (rule total above LP capital, the range rule's trade-off), positions paid
more than their bound (moves past range + g before the forfeit), and shortfalls (a settle the
vault could not pay in full, which the claims queue would carry).

Gate A (decision 2) is "the range rule ships only if stress mode stays rare". The plan gives no
number; this script reports against a proposed line of under 1% of hours in stress and no
shortfall, which the owner should confirm or change.

Price paths: hourly closes. `--candles FILE` replays real candles, JSON {"SOL": [[ts, close], ...],
...}; `sim/fetch_pyth_candles.py` writes that file from Pyth Benchmarks. Without it the script uses
synthetic paths (fat-tailed returns with trending regimes, annual vols SOL 85%, BTC 50%, ETH 65%),
clearly labelled in the output. Launch (TWAP) markets are left out: none can be created on the
private program today, and the spec keeps them at tier x 10 (spec section 7).

All amounts are in USDC. Floats are fine here; the integer reference is zk/spec/riskbound.mjs and
`self_check` holds this file to the spec's worked numbers.

Usage: python3 sim/private_book.py [--candles FILE] [--days 365] [--seeds 4] [--out sim/results-private-book.json]
"""
from __future__ import annotations

import argparse
import json
import math
import sys

import numpy as np

# Pilot parameters (zk/spec/test-params.json).
BAND = 0.01
MAINT = 0.10
FMAX = 2.4e9 / 1e12          # 24 h of funding headroom, as a fraction of notional
MAX_LEV = 5.0
MAX_NOTIONAL = 50_000.0
MAX_PAYOUT_MULT = 10.0
OPEN_FEE = 1.0
WIDTHS = (0.15, 0.25, 0.40)
TIERS = (1_000.0, 10_000.0)
TIER_P = (0.8, 0.2)
G_PYTH = 0.05

# Trader flow: assumptions, chosen to be harsh (trend followers with high leverage, a slice of
# owners who never refresh), not fitted to data.
LP0 = 1_000_000.0
ARRIVALS_PER_HOUR = 20.0     # enough to fill the range rule's room, so capacity is what binds
HOLD_MEAN_H = 72.0
FOLLOW_TREND = 0.65          # chance a trader takes the side of the last 24 h move
SIZE_LO, SIZE_HI = 0.5, 1.0  # notional as a share of the side's Nmax
LAZY = 0.10                  # owners who never refresh (forfeited when the price leaves the range)
REFRESH_UPTIME = 0.95        # chance an active owner's device or refresher acts in a given hour
REFRESH_AT = 0.5             # refresh once the price has moved this share of the half-width from centre
RANGE_LIFE_H = 24
GRACE_H = 1                  # out of range for this long (one hourly step) and the position is forfeited
PRICE_GRID = np.linspace(-0.60, 0.60, 61)  # common moves tried by the netting and perfect rules

RULES = ("today", "range", "netting", "perfect")
VOLS = {"SOL": 0.85, "BTC": 0.50, "ETH": 0.65}


# --- the spec's maths (docs/risk-total.md sections 2 and 3) ---------------------------------------

def nmax_side(side: int, C: float, band_lo: float, band_hi: float, lo: float, hi: float) -> float:
    """Largest notional the open check accepts for one side (side +1 long, -1 short)."""
    n = min(C * MAX_LEV, MAX_NOTIONAL)
    for E in (band_lo, band_hi):
        for m in (lo, hi):
            D = FMAX * E - side * (m - E) + m * MAINT
            if D > 0:
                n = min(n, C * E / D)
    return n if n >= 1e-6 else 0.0


def side_bound(side: int, n: float, C: float, E: float, lo: float, hi: float, g: float) -> float:
    if n <= 0:
        return 0.0
    far = hi - E if side > 0 else E - lo
    return C + n * (max(far, 0.0) + g * E) / E


def live_bound(nl: float, ns: float, C: float, tier: float, E: float, lo: float, hi: float, g: float) -> float:
    return min(max(side_bound(1, nl, C, E, lo, hi, g), side_bound(-1, ns, C, E, lo, hi, g)), tier * MAX_PAYOUT_MULT)


def healthy(side: int, N: float, C: float, E: float, m: float, fund: float) -> bool:
    return (C - N * fund) * E + side * N * (m - E) >= N * m * MAINT


def self_check() -> None:
    """The spec's worked numbers (section 5): Nmax and bounds as multiples of collateral."""
    C, tier, P = 999.0, 1_000.0, 1.0
    want = {0.15: (4.08, 3.56, 1.81), 0.25: (2.99, 2.55, 1.89), 0.40: (2.13, 1.79, 1.96)}
    for w, (nl_x, ns_x, fill_x) in want.items():
        lo, hi = P * (1 - w), P * (1 + w)
        nl = nmax_side(1, C, P * (1 - BAND), P * (1 + BAND), lo, hi)
        ns = nmax_side(-1, C, P * (1 - BAND), P * (1 + BAND), lo, hi)
        b = live_bound(nl, ns, C, tier, P, lo, hi, G_PYTH)
        got = (nl / C, ns / C, b / C)
        for g_, w_ in zip(got, (nl_x, ns_x, fill_x)):
            assert abs(g_ - w_) < 0.011, f"width {w}: got {got}, spec {(nl_x, ns_x, fill_x)}"


# --- price paths -----------------------------------------------------------------------------------

def synthetic_path(rng: np.random.Generator, hours: int, vol: float) -> np.ndarray:
    """Hourly closes: Student-t(3) returns at the given annual vol, with trending regimes of a few days."""
    h_vol = vol / math.sqrt(24 * 365)
    t = rng.standard_t(3, size=hours) / math.sqrt(3.0)   # unit variance
    drift = np.zeros(hours)
    i = 0
    while i < hours:
        span = int(rng.integers(24, 24 * 10))
        if rng.random() < 0.35:   # a trend: 1 to 4 vol-units over the span
            drift[i:i + span] = rng.choice([-1, 1]) * rng.uniform(1.0, 4.0) * h_vol * math.sqrt(span) / span
        i += span
    r = drift + h_vol * t
    return 100.0 * np.exp(np.cumsum(r))


def load_candles(path: str) -> dict[str, np.ndarray]:
    d = json.load(open(path))
    out = {}
    for sym, rows in d.items():
        arr = np.array(rows, dtype=float)
        arr = arr[np.argsort(arr[:, 0])]
        out[sym] = arr[:, -1]
    return out


# --- one run -----------------------------------------------------------------------------------------

def traders(rng: np.random.Generator, hours: int) -> list[list[tuple]]:
    """The same stream of would-be openers for every rule: per hour, (tier, width, size share, hold, lazy, follow)."""
    out = []
    for _ in range(hours):
        k = rng.poisson(ARRIVALS_PER_HOUR)
        out.append([(
            float(rng.choice(TIERS, p=TIER_P)), float(rng.choice(WIDTHS)), float(rng.uniform(SIZE_LO, SIZE_HI)),
            int(max(1, rng.exponential(HOLD_MEAN_H))), bool(rng.random() < LAZY), bool(rng.random() < FOLLOW_TREND),
            float(rng.random()),
        ) for _ in range(k)])
    return out


def payout(side: int, N: float, C: float, E: float, M: float, cap: float) -> float:
    return min(max(C + side * N * (M - E) / E, 0.0), cap)


def common_move_total(pos: list[dict], P: float, g_of) -> float:
    """Worst total payout over one common move of the price, each position's price held to its range + g
    (it is forfeited at the edge). The perfect-knowledge rule."""
    if not pos:
        return 0.0
    side = np.array([p["side"] for p in pos], float)
    N = np.array([p["N"] for p in pos])
    C = np.array([p["C"] for p in pos])
    E = np.array([p["E"] for p in pos])
    lo = np.array([p["lo"] for p in pos]) * (1 - g_of)
    hi = np.array([p["hi"] for p in pos]) * (1 + g_of)
    cap = np.array([p["tier"] for p in pos]) * MAX_PAYOUT_MULT
    Ms = P * (1 + PRICE_GRID)[:, None]
    M = np.clip(Ms, lo[None, :], hi[None, :])
    pay = np.clip(C + side * N * (M - E) / E, 0.0, cap)
    return float(pay.sum(axis=1).max())


def netting_total(pos: list[dict], P: float, g: float, range_total: float) -> float:
    """Exact live aggregate of side x size (no per-position sides): sum of collateral plus the worst linear
    move of the aggregate exposure over the widest range plus g, capped at the range total."""
    if not pos:
        return 0.0
    a = sum(p["side"] * p["N"] / p["E"] for p in pos)
    b = sum(p["side"] * p["N"] for p in pos)
    c = sum(p["C"] for p in pos)
    span = max(WIDTHS) + g
    worst = max(a * P * (1 + span) - b, a * P * (1 - span) - b, 0.0)
    return min(c + worst, range_total)


def run(path: np.ndarray, stream: list[list[tuple]], rule: str, g: float, rng: np.random.Generator,
        fill: float = 1.0, funding: float = 0.0, day: int = 24) -> dict:
    """One rule on one path. The optional arguments are for sim/private_book_real.py; the defaults are the plain test.
    fill: new opens stop once this share of LP capital is reserved. funding: share of notional each side pays the vault per
    step. day: steps in 24 hours."""
    hours = len(path)
    lp = LP0
    pos: list[dict] = []
    stats = dict(offered=0, opened=0, refused=0, stress_h=0, over_bound=0, shortfall=0, shortfall_usd=0.0,
                 forfeits=0, settled=0, lp_pnl=0.0, coll_hours=0.0, total_hours=0.0, max_total_over_lp=0.0)

    def reserve_of(p):
        return p["tier"] * MAX_PAYOUT_MULT if rule == "today" else p["bound"]

    def total_now(P):
        if rule == "today":
            return sum(p["tier"] * MAX_PAYOUT_MULT for p in pos)
        rt = sum(p["bound"] for p in pos)
        if rule == "range":
            return rt
        if rule == "netting":
            return netting_total(pos, P, g, rt)
        return common_move_total(pos, P, g)

    def settle(p, M, forfeit):
        nonlocal lp
        cap = p["tier"] * MAX_PAYOUT_MULT
        pay = payout(p["side"], p["N"], p["C"], p["E"], M, cap)
        if funding:
            pay = max(0.0, min(cap, p["C"] + p["side"] * p["N"] * (M - p["E"]) / p["E"] - p["N"] * funding * (t - p["opened"])))
        if pay > p["bound"] + 1e-6:
            stats["over_bound"] += 1
        owed = pay - p["C"]            # LP pays the gain beyond the collateral it already holds
        if owed > lp:
            stats["shortfall"] += 1
            stats["shortfall_usd"] += owed - lp
            owed = lp
        lp -= owed
        stats["lp_pnl"] -= owed
        stats["settled"] += 1
        stats["forfeits"] += int(forfeit)

    for t in range(hours):
        P = float(path[t])
        trend = 1 if t >= day and path[t] >= path[t - day] else -1
        # existing positions: out of range, refresh, close
        keep = []
        for p in pos:
            out = P < p["lo"] or P > p["hi"] or t - p["refreshed"] >= RANGE_LIFE_H
            if out:
                p["oor"] += 1
                if p["oor"] > GRACE_H:
                    settle(p, P, True)
                    continue
            else:
                p["oor"] = 0
            if t >= p["close_at"]:
                settle(p, P, False)
                continue
            centre = 0.5 * (p["lo"] + p["hi"])
            half = 0.5 * (p["hi"] - p["lo"]) / centre
            want = abs(P / centre - 1) > REFRESH_AT * half or t - p["refreshed"] >= RANGE_LIFE_H - 1 or p["oor"] > 0
            if want and not p["lazy"] and rng.random() < REFRESH_UPTIME:
                for w in sorted(WIDTHS, key=lambda w: abs(w - p["w"])):
                    lo, hi = P * (1 - w), P * (1 + w)
                    if healthy(p["side"], p["N"], p["C"], p["E"], lo, FMAX) and healthy(p["side"], p["N"], p["C"], p["E"], hi, FMAX):
                        p.update(lo=lo, hi=hi, w=w, refreshed=t, oor=0)
                        p["bound"] = live_bound(p["nl"], p["ns"], p["C"], p["tier"], p["E"], lo, hi, g)
                        break
            keep.append(p)
        pos = keep

        total = total_now(P)
        if rule != "today" and total > lp:
            stats["stress_h"] += 1
        stats["max_total_over_lp"] = max(stats["max_total_over_lp"], total / lp if lp > 0 else math.inf)

        # new opens (none in stress mode: the reserve check refuses them)
        for (tier, w, share, hold, lazy, follow, u) in stream[t]:
            stats["offered"] += 1
            C = tier - OPEN_FEE
            side = trend if follow else -trend
            bl, bh = P * (1 - BAND), P * (1 + BAND)
            lo, hi = P * (1 - w), P * (1 + w)
            nl, ns = nmax_side(1, C, bl, bh, lo, hi), nmax_side(-1, C, bl, bh, lo, hi)
            N = share * (nl if side > 0 else ns)
            E = P * (1 + BAND * (2 * u - 1))      # fill somewhere in the band
            bound_req = max(live_bound(nl, ns, C, tier, bl, lo, hi, g), live_bound(nl, ns, C, tier, bh, lo, hi, g))
            p = dict(side=side, N=N, C=C, E=E, lo=lo, hi=hi, w=w, tier=tier, nl=nl, ns=ns, lazy=lazy,
                     refreshed=t, opened=t, oor=0, close_at=t + hold, bound=live_bound(nl, ns, C, tier, E, lo, hi, g))
            add = tier * MAX_PAYOUT_MULT if rule == "today" else bound_req
            # every rule checks at request; netting and perfect against their own total plus the new bound
            if total + add > fill * lp:
                stats["refused"] += 1
                continue
            pos.append(p)
            total += reserve_of(p)   # after the fill: the bound at the actual entry (no higher than at request)
            stats["opened"] += 1
        stats["coll_hours"] += sum(p["C"] for p in pos)
        stats["total_hours"] += max(lp, 1e-9)

    stats["capacity"] = stats["coll_hours"] / stats["total_hours"]   # average open collateral per LP dollar
    stats["stress_share"] = stats["stress_h"] / hours
    stats["final_lp"] = lp
    for k in ("coll_hours", "total_hours"):
        del stats[k]
    return stats


def summarize(rows: list[dict]) -> dict:
    keys = ("capacity", "stress_share", "max_total_over_lp", "refused", "opened", "over_bound", "forfeits",
            "shortfall", "shortfall_usd", "lp_pnl")
    out = {k: float(np.mean([r[k] for r in rows])) for k in keys}
    return out | {"lp_loss_share": -out["lp_pnl"] / LP0, "worst_stress_share": max(r["stress_share"] for r in rows),
                  "seeds_over_line": sum(r["stress_share"] >= 0.01 for r in rows), "any_shortfall": any(r["shortfall"] for r in rows)}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--candles")
    ap.add_argument("--days", type=int, default=365)
    ap.add_argument("--seeds", type=int, default=4)
    ap.add_argument("--first-seed", type=int, default=0)
    ap.add_argument("--g", type=float, default=G_PYTH)
    ap.add_argument("--out", default="sim/results-private-book.json")
    a = ap.parse_args(argv)
    self_check()

    hours = a.days * 24
    real = load_candles(a.candles) if a.candles else None
    out = {"source": "candles:" + a.candles if real else "synthetic", "days": a.days, "seeds": a.seeds, "first_seed": a.first_seed, "g": a.g,
           "gate_a_line": {"stress_share_below": 0.01, "shortfall": False}, "markets": {}}
    for sym in (real or VOLS):
        per_rule = {r: [] for r in RULES}
        for seed in range(a.first_seed, a.first_seed + a.seeds):
            rng = np.random.default_rng(1000 + seed)
            path = real[sym][-hours:] if real else synthetic_path(rng, hours, VOLS[sym])
            stream = traders(np.random.default_rng(2000 + seed), len(path))
            for r in RULES:
                per_rule[r].append(run(path, stream, r, a.g, np.random.default_rng(3000 + seed)))
        out["markets"][sym] = {r: summarize(v) for r, v in per_rule.items()}
        rr = out["markets"][sym]["range"]
        out["markets"][sym]["gate_a"] = bool(rr["worst_stress_share"] < 0.01 and not rr["any_shortfall"])
    json.dump(out, open(a.out, "w"), indent=1)

    print(f"source: {out['source']}, {a.days} days, {a.seeds} seeds, g = {a.g:.0%}")
    print(f"{'market':6} {'rule':8} {'capacity':>9} {'refused':>8} {'stress':>8} {'worst':>7} {'>bound':>7} {'shortfall':>9} {'LP P&L':>10} {'LP loss':>8} {'over 1%':>7}")
    for sym, m in out["markets"].items():
        for r in RULES:
            s = m[r]
            print(f"{sym:6} {r:8} {s['capacity']:9.3f} {s['refused']:8.0f} {s['stress_share']:8.2%} {s['worst_stress_share']:7.2%} "
                  f"{s['over_bound']:7.1f} {s['shortfall']:9.1f} {s['lp_pnl']:10.0f} {s['lp_loss_share']:8.0%} {s['seeds_over_line']:7}")
        print(f"{sym:6} gate A (range rule, under 1% of hours stressed and no shortfall): {'pass' if m['gate_a'] else 'FAIL'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
