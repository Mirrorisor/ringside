"""
Writes minute candles for SOL, BTC and ETH against USDT (Binance spot) in the shape sim/private_book_minute.py reads:
sim/data/binance-1m-SOL.npz and so on, each holding `t0` (the first minute, in minutes since 1970) and `ohlc`.

The candles come from local clones of three community copies of Binance's public data. They state no licence, so the prices are not
committed here: rebuild them. sim/results-private-book-minute.json was made from these commits:

  https://github.com/parshant231234-eng/SOLUSDT-Historical-Data  b3131fa46613771bdd0a7abb14e1b583e9f1df95
  https://github.com/parshant231234-eng/BTCUSDT-Historical-Data  e9fcf639a0215f41b476b19ff54d9e2c09455520
  https://github.com/parshant231234-eng/ETHUSDT-Historical-Data  e649cb7d26fcb5eeb39f36e80c8069bcd65fbacb

  cd /tmp && git clone --filter=blob:none <each of the three>, and check out the commit above in each
  python3 sim/minute_prices.py /tmp

A missing minute repeats the last close, and the count is printed. With sim/data/binance-1h.json there (sim/binance_candles.py), the
hourly closes of both sources are compared as well.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import glob
import json
import os

import numpy as np

SYMBOLS = ("SOL", "BTC", "ETH")
FIRST = {"SOL": "2021-01-01", "BTC": "2020-03-01", "ETH": "2020-03-01"}   # SOL was not listed in March 2020
END = "2026-12-20"


def minute(day: str) -> int:
    return int(dt.datetime.fromisoformat(day).replace(tzinfo=dt.timezone.utc).timestamp()) // 60


def fill_gaps(rows: dict[int, tuple], start: int, end: int) -> tuple[np.ndarray, int]:
    """Candles by minute to one row per minute in [start, end), a missing one flat at the last close, plus how many were missing."""
    out, last, missing = np.empty((end - start, 4)), rows[min(rows)][0], 0
    for i in range(end - start):
        c = rows.get(start + i)
        if c is None:
            missing += 1
            out[i] = last
        else:
            out[i] = c
            last = c[3]
    return out, missing


def read(clones: str, symbol: str, first: str) -> dict[int, tuple]:
    out = {}
    for path in sorted(glob.glob(os.path.join(clones, f"{symbol}USDT-Historical-Data", "1m", "*", "*", "*.csv"))):
        if path[-11:-4] < first[:7]:        # file names end in YYYY-MM.csv
            continue
        with open(path, newline="") as f:
            for r in csv.DictReader(f):
                t = int(r["timestamp"])
                t = t // 1000 if t > 10**14 else t      # some months are stamped in microseconds
                out[t // 60_000] = tuple(float(r[k]) for k in ("open", "high", "low", "close"))
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("clones", help="the folder that holds the three clones")
    ap.add_argument("--out", default="sim/data")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    hourly = os.path.join(a.out, "binance-1h.json")
    known = json.load(open(hourly)) if os.path.exists(hourly) else {}
    for s in SYMBOLS:
        start, end = minute(FIRST[s]), minute(END)
        ohlc, missing = fill_gaps(read(a.clones, s, FIRST[s]), start, end)
        np.savez(os.path.join(a.out, f"binance-1m-{s}.npz"), t0=start, ohlc=ohlc)
        line = f"{s}: {len(ohlc)} minutes from {FIRST[s]} to {END}, {missing} filled"
        if s in known:
            i, c = np.array([(int(t) // 60 - 1 - start, c) for t, c in known[s]]).T
            ok = (i >= 0) & (i < len(ohlc))
            line += f"; largest gap to the hourly source {np.abs(ohlc[i[ok].astype(int), 3] / c[ok] - 1).max():.4%} over {ok.sum()} hours"
        print(line)


if __name__ == "__main__":
    main()
