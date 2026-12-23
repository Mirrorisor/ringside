"""
Ringside private portfolio margin: risk simulation (margin PR 1, docs/margin.md).

Random portfolios of two or three legs on SOL, BTC and ETH open at random hours and are held for one
range lifetime (24 h, no refresh). Three ways to collateralise the same legs:

  separate  each leg is its own single-position account (today): the smallest tier among 100, 1,000
            and 10,000 USDC whose collateral (tier minus the 1 USDC open fee) passes today's open
            check for that leg; one open fee per leg.
  additive  one portfolio account under docs/margin.md: the sum of each leg's need at its own worst
            corner, then rounded up to the 1,000 or 10,000 USDC portfolio tier; one open fee.
  scenario  one portfolio account that only has to stay healthy over joint moves seen before: every
            24 h joint return of the three markets in the trailing 90 days, each clipped to its leg's
            range, at the worst band end. Not in the spec; measured here to see if it is worth it.

Both portfolio rules also run as *_exact, with collateral equal to the need instead of rounded up to
a tier, because the coarse portfolio tiers otherwise hide what a rule costs the LPs.

For each rule it reports collateral needed (exact and tier-rounded), and what the LPs lose: bad debt
(account equity below zero when it is forfeited or closed) and hours where an account was below
maintenance while every leg was still inside its range, so nothing could forfeit it.

Price paths: correlated synthetic hourly closes (multivariate Student-t(3) with a shared scale, so
crashes are joint; correlations BTC-ETH 0.80, BTC-SOL 0.70, ETH-SOL 0.75; trending regimes per
market), or `--candles FILE` as in sim/private_book.py. Funding is left out of P&L; the margin
check keeps its Fmax headroom.

Usage: python3 sim/portfolio_margin.py [--candles FILE] [--days 365] [--seeds 4] [--per-hour 2]
       [--out sim/results-portfolio-margin.json]
"""
from __future__ import annotations

import argparse
import json
import math
import sys

import numpy as np

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from private_book import BAND, FMAX, MAINT, MAX_LEV, OPEN_FEE, VOLS, WIDTHS  # noqa: E402

MARKETS = ("SOL", "BTC", "ETH")
CORR = np.array([[1.00, 0.70, 0.75], [0.70, 1.00, 0.80], [0.75, 0.80, 1.00]])
SINGLE_TIERS = (100.0, 1_000.0, 10_000.0)
PORTFOLIO_TIERS = (1_000.0, 10_000.0)
HOLD_H = 24
LOOKBACK_H = 24 * 90
GRACE_H = 1
RULES = ("separate", "additive", "scenario", "additive_exact", "scenario_exact")
NOTIONAL_LO, NOTIONAL_HI = 300.0, 8_000.0  # per leg, in USDC


# --- needs (docs/margin.md section 3, float form) ---------------------------------------------------

def need(side: int, N: float, E: float, m, fund: float = FMAX):
    """Collateral one leg needs at (E, m): N * demand / E with demand / F written as fractions."""
    return N * (fund * E - side * (m - E) + m * MAINT) / E


def worst(side: int, E0: float, lo: float, hi: float) -> tuple[float, float]:
    blo, bhi = E0 * (1 - BAND), E0 * (1 + BAND)
    return (bhi, lo) if side > 0 else (blo, hi)


def single_tier(side: int, N: float, E0: float, lo: float, hi: float) -> float | None:
    E, m = worst(side, E0, lo, hi)
    c = need(side, N, E, m)
    for t in SINGLE_TIERS:
        if t - OPEN_FEE >= c and N <= (t - OPEN_FEE) * MAX_LEV:
            return t
    return None


def round_up(c: float, tiers) -> float | None:
    for t in tiers:
        if t - OPEN_FEE >= c:
            return t
    return None


# --- paths ----------------------------------------------------------------------------------------

def joined_candles(path: str, hours: int) -> np.ndarray:
    """The last `hours` hours that all markets have, joined on timestamp: one row per hour, one column per market."""
    with open(path) as f:
        data = json.load(f)
    series = [{int(row[0]): float(row[-1]) for row in data[m]} for m in MARKETS]
    ts = sorted(set.intersection(*(set(s) for s in series)))[-hours:]
    return np.array([[s[t] for s in series] for t in ts])


def correlated_paths(rng: np.random.Generator, hours: int) -> np.ndarray:
    L = np.linalg.cholesky(CORR)
    z = rng.standard_normal((hours, 3)) @ L.T
    w = np.sqrt(rng.chisquare(3, size=(hours, 1)) / 3.0)          # shared scale: joint fat tails
    t = z / w / math.sqrt(3.0)                                     # unit variance
    out = np.empty((hours, 3))
    for j, sym in enumerate(MARKETS):
        h_vol = VOLS[sym] / math.sqrt(24 * 365)
        drift = np.zeros(hours)
        i = 0
        while i < hours:
            span = int(rng.integers(24, 24 * 10))
            if rng.random() < 0.35:
                drift[i:i + span] = rng.choice([-1, 1]) * rng.uniform(1.0, 4.0) * h_vol * math.sqrt(span) / span
            i += span
        out[:, j] = 100.0 * np.exp(np.cumsum(drift + h_vol * t[:, j]))
    return out


# --- one run ----------------------------------------------------------------------------------------

def run(paths: np.ndarray, rng: np.random.Generator, per_hour: float) -> dict:
    hours = paths.shape[0]
    rets24 = paths[HOLD_H:] / paths[:-HOLD_H]                       # (hours - 24, 3) joint 24 h returns
    acc = {r: {"need": 0.0, "posted": 0.0, "fees": 0.0, "bad_debt": 0.0, "bad_n": 0, "hidden_h": 0, "n": 0}
           for r in RULES}
    hedged = {"n": 0, "add": 0.0, "sep": 0.0, "scn": 0.0}
    skipped = 0
    for t0 in range(LOOKBACK_H, hours - HOLD_H - GRACE_H - 1):
        for _ in range(rng.poisson(per_hour)):
            k = int(rng.integers(2, 4))                       # two or three legs: three markets here
            mk = rng.choice(3, size=k, replace=False)
            legs = []
            for j in mk:
                side = int(rng.choice([-1, 1]))
                w = float(rng.choice(WIDTHS))
                E0 = float(paths[t0, j])
                legs.append(dict(j=int(j), side=side, N=float(rng.uniform(NOTIONAL_LO, NOTIONAL_HI)), E0=E0,
                                 lo=E0 * (1 - w), hi=E0 * (1 + w)))
            # separate accounts
            tiers = [single_tier(l["side"], l["N"], l["E0"], l["lo"], l["hi"]) for l in legs]
            if any(t is None for t in tiers):
                skipped += 1
                continue
            sep_need = sum(need(l["side"], l["N"], *worst(l["side"], l["E0"], l["lo"], l["hi"])) for l in legs)
            add_need = sep_need                                    # at open every worst corner is a loss
            # scenario rule: trailing joint 24 h moves, clipped into each leg's range, worst band end
            sc = rets24[t0 - LOOKBACK_H:t0 - HOLD_H]
            tot = np.zeros(len(sc))
            for l in legs:
                m = np.clip(l["E0"] * sc[:, l["j"]], l["lo"], l["hi"])
                Ew = worst(l["side"], l["E0"], l["lo"], l["hi"])[0]
                tot += need(l["side"], l["N"], Ew, m)
            scn_need = max(float(tot.max()), 0.0)
            posted = {"separate": sum(tiers), "additive": round_up(add_need, PORTFOLIO_TIERS),
                      "scenario": round_up(scn_need, PORTFOLIO_TIERS)}
            if posted["additive"] is None or posted["scenario"] is None:
                skipped += 1
                continue
            posted["additive_exact"] = add_need + OPEN_FEE       # as if collateral could be any amount
            posted["scenario_exact"] = scn_need + OPEN_FEE
            needs = {"separate": sep_need, "additive": add_need, "scenario": scn_need,
                     "additive_exact": add_need, "scenario_exact": scn_need}
            fees = {r: (OPEN_FEE * len(legs) if r == "separate" else OPEN_FEE) for r in RULES}
            if len({l["side"] for l in legs}) > 1:
                hedged["n"] += 1
                hedged["sep"] += sum(tiers)
                hedged["add"] += posted["additive"]
                hedged["scn"] += posted["scenario"]
            # forward: the same price path for every rule
            P = paths[t0:t0 + HOLD_H + GRACE_H + 1]
            for r in acc:
                a = acc[r]
                a["n"] += 1
                a["need"] += needs[r]
                a["posted"] += posted[r]
                a["fees"] += fees[r]
                if r == "separate":
                    groups = [([l], tiers[i] - OPEN_FEE) for i, l in enumerate(legs)]
                else:
                    groups = [(legs, posted[r] - OPEN_FEE)]
                for gl, C in groups:
                    end = HOLD_H
                    for h in range(1, HOLD_H + 1):
                        out = any(not (l["lo"] <= P[h, l["j"]] <= l["hi"]) for l in gl)
                        if out:
                            end = h + GRACE_H                  # forfeited after the grace hour
                            break
                        mt = sum(need(l["side"], l["N"], l["E0"], P[h, l["j"]], fund=0.0) for l in gl)
                        if mt > C:
                            a["hidden_h"] += 1
                    eq = C + sum(l["side"] * l["N"] * (P[end, l["j"]] - l["E0"]) / l["E0"] for l in gl)
                    if eq < 0:
                        a["bad_debt"] += -eq
                        a["bad_n"] += 1
    return {"acc": acc, "hedged": hedged, "skipped": skipped}


def summarize(runs: list[dict]) -> dict:
    out = {}
    for r in RULES:
        n = sum(x["acc"][r]["n"] for x in runs)
        s = lambda key: sum(x["acc"][r][key] for x in runs)  # noqa: E731
        out[r] = {
            "portfolios": n,
            "mean_need": s("need") / n, "mean_posted": s("posted") / n, "mean_fees": s("fees") / n,
            "bad_debt_per_1000_posted": 1000.0 * s("bad_debt") / s("posted"),
            "accounts_with_bad_debt": s("bad_n"), "hidden_unhealthy_hours": s("hidden_h"),
        }
    sep = out["separate"]["mean_posted"]
    for r in out:
        out[r]["posted_vs_separate"] = out[r]["mean_posted"] / sep
    hn = sum(x["hedged"]["n"] for x in runs)
    if hn:
        hs = lambda key: sum(x["hedged"][key] for x in runs) / hn  # noqa: E731
        out["hedged_only"] = {"portfolios": hn, "separate": hs("sep"), "additive": hs("add"), "scenario": hs("scn")}
    out["skipped_over_caps"] = sum(x["skipped"] for x in runs)
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--candles")
    ap.add_argument("--days", type=int, default=365)
    ap.add_argument("--seeds", type=int, default=4)
    ap.add_argument("--per-hour", type=float, default=2.0)
    ap.add_argument("--out", default="sim/results-portfolio-margin.json")
    a = ap.parse_args(argv)
    runs = []
    source = "synthetic (correlated, labelled)"
    for s in range(a.seeds):
        rng = np.random.default_rng(1000 + s)
        if a.candles:
            paths = joined_candles(a.candles, a.days * 24 + LOOKBACK_H)
            source = f"candles {a.candles}"
        else:
            paths = correlated_paths(rng, a.days * 24 + LOOKBACK_H)
        runs.append(run(paths, rng, a.per_hour))
        if a.candles:
            break
    res = {"source": source, "days": a.days, "seeds": len(runs), "summary": summarize(runs)}
    json.dump(res, open(a.out, "w"), indent=2)
    print(json.dumps(res["summary"], indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
