"""
Writes SOL, BTC and ETH closes against USDT (Binance spot) in the shape sim/private_book.py --candles reads:
{"SOL": [[close time, close], ...], ...}, hourly and at 15 minutes.

The candles come from a local clone of https://github.com/finom/static-klines, a community copy of Binance's public API
that is refreshed daily. It states no licence, so the prices are not committed here: rebuild them. sim/results-private-book-real.json
was made from commit 3a7fee8aeaf2265a7a6a448b0c4d633c3cf61a19 (hourly from 1 Jan 2022, 15 minutes from 30 Dec 2024, both to
23 Dec 2026).

A missing candle repeats the last close, and every one is printed.

  git clone --filter=blob:none https://github.com/finom/static-klines /tmp/static-klines
  git -C /tmp/static-klines checkout 3a7fee8aeaf2265a7a6a448b0c4d633c3cf61a19
  python3 sim/binance_candles.py /tmp/static-klines
"""
from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os

SYMBOLS = ("SOL", "BTC", "ETH")
STEPS = {"1h": 3600, "15m": 900}


def fill_gaps(closes: dict[int, float], start: int, end: int, step: int) -> tuple[list[list[float]], list[int]]:
    """Closes by open time (seconds) to rows of [close time, close] with no gaps, plus the open times that were filled."""
    rows, filled, last = [], [], closes[start]
    for t in range(start, end + 1, step):
        if t in closes:
            last = closes[t]
        else:
            filled.append(t)
        rows.append([t + step, last])
    return rows, filled


def read(repo: str, symbol: str, interval: str) -> dict[int, float]:
    out = {}
    for path in sorted(glob.glob(os.path.join(repo, ".klines-cache", f"{symbol}USDT", interval, "*.json"))):
        with open(path) as f:
            for c in json.load(f):
                out[int(c[0]) // 1000] = float(c[4])
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("repo", help="a clone of static-klines")
    ap.add_argument("--out", default="sim/data")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    for interval, step in STEPS.items():
        raw = {s: read(a.repo, s, interval) for s in SYMBOLS}
        start, end = max(min(d) for d in raw.values()), min(max(d) for d in raw.values())
        data = {}
        for s, d in raw.items():
            data[s], filled = fill_gaps(d, start, end, step)
            print(interval, s, len(data[s]), "rows, filled:", [dt.datetime.fromtimestamp(t, dt.timezone.utc).isoformat() for t in filled])
        with open(os.path.join(a.out, f"binance-{interval}.json"), "w") as f:
            json.dump(data, f)


if __name__ == "__main__":
    main()
