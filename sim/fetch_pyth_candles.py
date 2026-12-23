"""
Writes hourly closes for SOL, BTC and ETH from Pyth Benchmarks (the TradingView history shim) in the
shape sim/private_book.py --candles reads: {"SOL": [[ts, close], ...], ...}.

Not run in the session that wrote it (the host was not reachable there): check the first rows before
trusting a result built on them.

Usage: python3 sim/fetch_pyth_candles.py [--days 365] [--out sim/data/pyth-hourly.json]
"""
from __future__ import annotations

import argparse
import json
import os
import time
import urllib.parse
import urllib.request

URL = "https://benchmarks.pyth.network/v1/shims/tradingview/history"
SYMBOLS = {"SOL": "Crypto.SOL/USD", "BTC": "Crypto.BTC/USD", "ETH": "Crypto.ETH/USD"}
CHUNK = 30 * 24 * 3600


def fetch(symbol: str, start: int, end: int) -> list[list[float]]:
    rows: dict[int, float] = {}
    t = start
    while t < end:
        q = urllib.parse.urlencode({"symbol": symbol, "resolution": "60", "from": t, "to": min(t + CHUNK, end)})
        with urllib.request.urlopen(f"{URL}?{q}", timeout=30) as r:
            d = json.load(r)
        if d.get("s") == "ok":
            for ts, c in zip(d["t"], d["c"]):
                if c and c > 0:
                    rows[int(ts)] = float(c)
        t += CHUNK
        time.sleep(0.3)
    return [[ts, rows[ts]] for ts in sorted(rows)]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=365)
    ap.add_argument("--out", default="sim/data/pyth-hourly.json")
    a = ap.parse_args()
    end = int(time.time()) // 3600 * 3600
    start = end - a.days * 24 * 3600
    out = {k: fetch(v, start, end) for k, v in SYMBOLS.items()}
    os.makedirs(os.path.dirname(a.out) or ".", exist_ok=True)
    json.dump(out, open(a.out, "w"))
    for k, v in out.items():
        print(k, len(v), "hours", v[0] if v else None, v[-1] if v else None)


if __name__ == "__main__":
    main()
