"""
Deterministic SYNTHETIC launches for opening_batch.py: a test set, not data.

Writes launches in opening_batch.py's input format, with trades executed on
the pump.fun / Ringside mainnet curve (30 virtual SOL, 1.073B virtual tokens,
1% fee on SOL in and out), so the analysis can be exercised end to end on
this machine where real trade data cannot be fetched. The numbers it
produces say how the code behaves on these four shapes of launch; they are
not evidence about real pump.fun launches.

Four kinds, VARIANTS of each, every one from a fixed seed:
  quiet    dev buy, about ten small buys over five minutes, a couple of sells
  organic  dev buy, about ninety buys arriving through the five minutes,
           a quarter of buyers sell part after a minute or so, now and then
           one early buyer in slot 2
  sniped   dev buy and a five-wallet bundle in slot 0, six snipers in slots
           1-2, snipers and bundlers dump most of their tokens after
           30-150 s, ordinary flow after that
  huge     dev buy, four-wallet bundle in slot 0, ten snipers, then heavy
           front-loaded demand (roughly 25-35 SOL of buys in the first two
           minutes) so the 40% cap binds; buys stop if the curve sells out

Usage: python3 opening_batch_synthetic.py [opening-batch-synthetic.json] [--seed 20261213]
"""
from __future__ import annotations

import argparse
import json

import numpy as np

X0, Y0 = 30.0, 1_073_000_000.0
CURVE_SUPPLY = 800_000_000.0
FEE = 0.01
SLOT_SECONDS = 0.4
HORIZON_SLOTS = 750 + 150          # five minutes plus a margin
VARIANTS = 3
KINDS = ("quiet", "organic", "sniped", "huge")


def lognormal(rng, median, sigma, lo=0.01, hi=20.0):
    return float(np.clip(rng.lognormal(np.log(median), sigma), lo, hi))


def plan_flow(kind, rng, tag):
    """List of (slot_offset, wallet, side, amount, is_creator); amount is SOL for a buy, a share of holdings for a sell."""
    ev = []
    creator = f"{tag}-creator"

    def buy(slot, w, sol, dev=False):
        ev.append((int(slot), w, "buy", round(sol, 4), dev))

    def sell(slot, w, frac):
        ev.append((int(slot), w, "sell", frac, False))

    if kind == "quiet":
        buy(0, creator, rng.uniform(0.3, 0.8), True)
        n = rng.poisson(10)
        for i in range(n):
            buy(rng.integers(10, 750), f"{tag}-b{i}", lognormal(rng, 0.15, 0.8))
        for i in rng.choice(max(n, 1), size=min(2, n), replace=False):
            sell(rng.integers(300, 850), f"{tag}-b{i}", rng.uniform(0.5, 1.0))
    elif kind == "organic":
        buy(0, creator, rng.uniform(0.5, 1.5), True)
        if rng.random() < 0.5:
            buy(2, f"{tag}-early", lognormal(rng, 0.4, 0.5))
        n = rng.poisson(90)
        for i in range(n):
            s = int(rng.integers(5, 750))
            buy(s, f"{tag}-b{i}", lognormal(rng, 0.1, 1.0))
            if rng.random() < 0.25:
                sell(s + 25 + rng.exponential(150), f"{tag}-b{i}", rng.uniform(0.5, 1.0))
    elif kind == "sniped":
        buy(0, creator, rng.uniform(1.0, 2.0), True)
        for i in range(5):
            buy(0, f"{tag}-bundle{i}", rng.uniform(0.5, 1.5))
            sell(rng.integers(75, 375), f"{tag}-bundle{i}", rng.uniform(0.7, 1.0))
        for i in range(6):
            buy(rng.integers(1, 3), f"{tag}-sniper{i}", rng.uniform(0.3, 1.2))
            sell(rng.integers(75, 375), f"{tag}-sniper{i}", rng.uniform(0.7, 1.0))
        n = rng.poisson(60)
        for i in range(n):
            s = int(rng.integers(10, 750))
            buy(s, f"{tag}-b{i}", lognormal(rng, 0.1, 1.0))
            if rng.random() < 0.3:
                sell(s + 25 + rng.exponential(150), f"{tag}-b{i}", rng.uniform(0.5, 1.0))
    elif kind == "huge":
        buy(0, creator, rng.uniform(0.8, 1.5), True)
        for i in range(4):
            buy(0, f"{tag}-bundle{i}", rng.uniform(1.0, 3.0))
            sell(rng.integers(100, 500), f"{tag}-bundle{i}", rng.uniform(0.3, 0.8))
        for i in range(10):
            buy(rng.integers(1, 3), f"{tag}-sniper{i}", rng.uniform(0.5, 3.0))
            sell(rng.integers(60, 450), f"{tag}-sniper{i}", rng.uniform(0.4, 1.0))
        n = rng.poisson(120)
        for i in range(n):
            s = int(min(rng.exponential(250), 749)) + 3     # front-loaded arrivals
            buy(s, f"{tag}-b{i}", lognormal(rng, 0.2, 0.8))
            if rng.random() < 0.2:
                sell(s + 30 + rng.exponential(200), f"{tag}-b{i}", rng.uniform(0.3, 1.0))
    return creator, ev


def execute(ev):
    """Run the flow through the curve in slot order; returns trades in opening_batch.py's units."""
    x, y = X0, Y0
    k = x * y
    held = {}
    trades = []
    ev = sorted(enumerate(ev), key=lambda e: (e[1][0], e[0]))
    for _, (slot, w, side, amt, dev) in ev:
        if slot >= HORIZON_SLOTS:
            continue
        sold = Y0 - y
        if side == "buy":
            if sold >= CURVE_SUPPLY - 1:
                continue                                    # sold out: trading moves off the curve
            net = amt * (1 - FEE)
            tok = y - k / (x + net)
            if sold + tok > CURVE_SUPPLY:                   # last buy: only what is left, charged what it needs
                tok = CURVE_SUPPLY - sold
                net = k / (y - tok) - x
                amt = net / (1 - FEE)
            x, y = x + net, y - tok
            held[w] = held.get(w, 0.0) + tok
            trades.append(dict(slot=slot, wallet=w, side="buy", sol=round(amt, 9), tokens=round(tok, 6),
                               is_creator=dev))
        else:
            tok = held.get(w, 0.0) * amt
            if tok <= 0 or sold >= CURVE_SUPPLY - 1:
                continue
            out = (x - k / (y + tok)) * (1 - FEE)
            x, y = k / (y + tok), y + tok
            held[w] -= tok
            trades.append(dict(slot=slot, wallet=w, side="sell", sol=round(out, 9), tokens=round(tok, 6)))
    return trades


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("output", nargs="?", default="opening-batch-synthetic.json")
    ap.add_argument("--seed", type=int, default=20261213)
    args = ap.parse_args()
    launches = []
    for ki, kind in enumerate(KINDS):
        for v in range(VARIANTS):
            idx = ki * VARIANTS + v
            rng = np.random.default_rng([args.seed, idx])
            tag = f"{kind}{v + 1}"
            creator, ev = plan_flow(kind, rng, tag)
            creation_slot = 300_000_000 + 10_000 * idx
            creation_time = 1_765_600_000 + 10_000 * idx
            trades = execute(ev)
            for t in trades:
                t["time"] = round(creation_time + t["slot"] * SLOT_SECONDS, 1)
                t["slot"] += creation_slot
            launches.append(dict(mint=f"SYNTHETIC-{tag}", kind=kind, creator=creator, creation_slot=creation_slot,
                                 creation_time=creation_time, complete=True, trades=trades))
    out = dict(source=f"SYNTHETIC: opening_batch_synthetic.py --seed {args.seed} (not real launches)",
               synthetic=True, fetched_at=None, launches=launches)
    json.dump(out, open(args.output, "w"), separators=(",", ":"))
    for l in launches:
        b = sum(t["sol"] for t in l["trades"] if t["side"] == "buy" and t["slot"] - l["creation_slot"] < 300)
        print(f'{l["mint"]:22s} trades={len(l["trades"]):4d} buy SOL in 2 min={b:7.2f}')


if __name__ == "__main__":
    main()
