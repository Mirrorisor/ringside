"""
The private book simulation (sim/private_book.py) on real prices: SOL, BTC and ETH, one period at a time.

Prices come from sim/binance_candles.py. Traders and positions are still simulated, so a seed changes the traders and
never the price path. Each run starts with a fresh vault per market.

Sets (`--set`, or all of them):

  main       the plain test: four rules, hourly closes.
  fill       the range rule, with new opens stopped once 95%, 90%, 85% or 80% of LP capital is reserved.
  behaviour  today and range with no trend following, with 90% trend following, and with funding at the program's
             ceiling (0.01% of notional an hour, both sides). Two seeds.
  15m        today and range on 15-minute closes, for the periods that have them.
  15m-fill   the range rule on 15-minute closes with opens stopped at 95% and 90%.

Only `main` is the spec's gate A test. A full run takes about 40 minutes on 4 cores.

Usage: python3 sim/private_book_real.py [--set main] [--jobs 4] [--out sim/results-private-book-real.json]
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
from multiprocessing import Pool

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import private_book as pb  # noqa: E402

MARKETS = ("SOL", "BTC", "ETH")
PERIODS = ("2022", "2023", "2024", "2025", "last365")
STEPS_PER_HOUR = {"1h": 1, "15m": 4}
FUNDING_CEILING = 1e-4   # maxRatePerHour in zk/spec/test-params.json, as a share of notional
SETS = {
    # name: (rules, periods, seeds, options)
    "main": (pb.RULES, PERIODS, 4, [{}]),
    "fill": (("range",), PERIODS, 4, [{"fill": f} for f in (0.95, 0.90, 0.85, 0.80)]),
    "behaviour": (("today", "range"), PERIODS, 2, [{"follow": 0.5}, {"follow": 0.9}, {"funding": FUNDING_CEILING}]),
    "15m": (("today", "range"), PERIODS[3:], 4, [{"interval": "15m"}]),
    "15m-fill": (("range",), PERIODS[3:], 4, [{"interval": "15m", "fill": f} for f in (0.95, 0.90)]),
}
PRICES: dict[str, dict[str, np.ndarray]] = {}


def load(data_dir: str) -> None:
    for interval in STEPS_PER_HOUR:
        with open(os.path.join(data_dir, f"binance-{interval}.json")) as f:
            PRICES[interval] = {s: np.array(rows, dtype=float) for s, rows in json.load(f).items()}


def closes(rows: np.ndarray, period: str, per_hour: int) -> np.ndarray:
    """The closes of one calendar year (UTC), or of the last 365 days."""
    if period == "last365":
        return rows[-365 * 24 * per_hour:, 1]
    year = int(period)
    a, b = (dt.datetime(y, 1, 1, tzinfo=dt.timezone.utc).timestamp() for y in (year, year + 1))
    return rows[(rows[:, 0] > a) & (rows[:, 0] <= b), 1]


def one(job: tuple) -> dict:
    market, period, rule, options, seed = job
    interval = options.get("interval", "1h")
    k = STEPS_PER_HOUR[interval]
    # the module's constants count hourly steps
    pb.ARRIVALS_PER_HOUR, pb.HOLD_MEAN_H, pb.RANGE_LIFE_H = 20.0 / k, 72.0 * k, 24 * k
    pb.FOLLOW_TREND = options.get("follow", 0.65)
    path = closes(PRICES[interval][market], period, k)
    stream = pb.traders(np.random.default_rng(2000 + seed), len(path))
    return pb.run(path, stream, rule, pb.G_PYTH, np.random.default_rng(3000 + seed),
                  fill=options.get("fill", 1.0), funding=options.get("funding", 0.0) / k, day=24 * k)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--set", choices=SETS, action="append")
    ap.add_argument("--data", default="sim/data")
    ap.add_argument("--jobs", type=int, default=os.cpu_count())
    ap.add_argument("--out", default="sim/results-private-book-real.json")
    a = ap.parse_args(argv)
    pb.self_check()
    load(a.data)

    cases = [(name, market, period, rule, o, seeds)
             for name in (a.set or SETS) for rules, periods, seeds, opts in [SETS[name]]
             for o in opts for period in periods for market in MARKETS for rule in rules]
    jobs = [(market, period, rule, o, seed) for _, market, period, rule, o, seeds in cases for seed in range(seeds)]
    with Pool(a.jobs) as pool:          # forked, so each worker sees PRICES
        done = iter(pool.map(one, jobs, chunksize=1))
    rows = [dict(set=name, market=market, period=period, rule=rule, options=o, seeds=seeds,
                 **pb.summarize([next(done) for _ in range(seeds)])) for name, market, period, rule, o, seeds in cases]
    with open(a.out, "w") as f:
        f.write("[\n" + ",\n".join(json.dumps(r) for r in rows) + "\n]\n")
    for r in rows:
        print(f"{r['set']:10}{r['market']:4}{r['period']:8}{r['rule']:8}{json.dumps(r['options']):34}"
              f" stress {r['stress_share']:6.2%} worst {r['worst_stress_share']:6.2%} capacity {r['capacity']:.3f}"
              f" LP {-r['lp_loss_share']:+5.0%} shortfall {r['any_shortfall']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
