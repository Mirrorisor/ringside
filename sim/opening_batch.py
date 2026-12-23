"""
Ringside opening batch, phase 0: measure what snipers and bundles take at a
launch today, and what the same buy flow would have cleared at in an opening
batch (plan PR 2).

Two parts, run on trade-level data of pump.fun launches (same curve as the
Ringside mainnet build: 30 virtual SOL, 1.073B virtual tokens, 800M tokens for
sale, sells out at 87.9 SOL raised):

1. Measure, at horizons of 1, 2 and 5 minutes after the start: the share of
   buy volume (SOL and tokens) taken by snipers, bundle wallets, the creator
   and everyone else; their average price against the launch price; how much
   of what they bought they had already sold; and their profit at the
   horizon (sells received + tokens still held x curve spot - SOL paid). The
   held tokens are valued two ways: at the curve spot (mark-to-market) and by
   selling them all at once back into the curve after 1% fees (exit value).

2. Replay the same buys into an opening batch for windows of 1, 2 and 5
   minutes and batch caps of 25% and 40% of the curve supply. Everyone who
   bought inside the window deposits the SOL they paid; the cross runs the
   whole deposit total through the curve as the plan says (constant product,
   1% fee taken on SOL in, quote_buy's rounding; if the tokens out would
   exceed the cap it buys exactly the cap and spends only the gross that
   needs); each depositor gets deposit x tokens_out / gross tokens and a
   refund of deposit - deposit x spent / gross lamports, both floored. The
   cross is done in integer lamports and token base units (6 decimals), as
   the program would. For each launch it reports the batch average price and
   the post-cross spot against the launch price, whether the cap bound, the
   refund share, and per group what they would have got (tokens, refund,
   profit at the post-cross spot) next to what they actually got in the
   same window (profit at the real curve spot at the window's end).

Definitions reused exactly from client/src/indexer/flags.ts:
  - snipe: a buy at most SNIPER_MAX_SLOTS = 2 slots after the start slot
    (the launch slot if known, else the first trade's slot); the creator is
    excluded.
  - bundle: a slot in which at least BUNDLE_MIN_WALLETS = 3 distinct wallets
    bought; every wallet buying in such a slot is a bundle wallet (flags.ts
    does not exclude the creator here). Bundles are looked for among buys
    within the longest horizon (5 minutes), not the token's whole history.
Groups: snipers, bundlers, creator, early (snipers or bundlers, creator
removed) and others (everyone not early and not the creator). Groups overlap:
a wallet can be both a sniper and a bundler.

Assumptions (each one is a reason the batch numbers are an estimate):
  - Static demand: the batch gets exactly the SOL that was really spent on
    buys inside the window. In a batch, snipers might not show up, others
    might deposit more (refunds above the cap make over-depositing cheap),
    and nobody would see a price move to chase. The measurement says what
    happened; the replay says what that flow would have cleared at.
  - Sells inside the window are dropped, since trading is closed until the
    cross; the SOL that sells took out is reported as sells_dropped_sol. A
    wallet that bought, sold and bought again deposits all its buys.
  - Buys below the 0.01 SOL deposit minimum are dropped (each buy is its own
    deposit_open call) and counted.
  - The dev buy joins the batch as an ordinary deposit. The plan caps the
    creator's tokens at 5% of supply with the rest refunded; the replay does
    not alter the cross for that, it only counts how often the creator's
    pro-rata share exceeds 5% (dev_over_5pct).
  - The SOL amount of a trade is taken as what the buyer paid (or the seller
    received). If a source reports the amount before pump.fun's fee, deposits
    are about 1% low.
  - Without slots (time-only sources such as GeckoTerminal without block
    numbers), a snipe is a buy within SNIPER_MAX_SLOTS x 0.4 s of the start
    time, and a bundle is 3+ wallets buying in the same timestamp. With
    one-second timestamps that is about 2.5 slots, so time-mode bundle counts
    are an upper bound and snipe counts a rough one.
  - Spot at a horizon is reconstructed from the net tokens bought on the
    pump.fun curve (exact when the trade list is complete). If the curve
    sold out inside the horizon, the last trade's price is used instead.
    trades_on_curve_share checks the data against the curve: the share of
    trades whose average price lies within a few percent of the spot range
    the reconstruction gives for that trade.

Input (JSON):
{
  "source": "free text", "fetched_at": "ISO time",            (optional)
  "launches": [
    {
      "mint": "token mint",
      "kind": "label, optional (the synthetic set uses it)",
      "creator": "creator wallet, optional",
      "creation_slot": 312345678,          (optional; null if unknown)
      "creation_time": 1765600000.0,       (unix seconds; optional if
                                            trades carry times)
      "complete": true,                    (optional; false = the source
                                            may have missed trades)
      "trades": [                          (any order; sorted by slot/time,
                                            then by list order)
        {"slot": 312345678,                (optional; null if unknown)
         "time": 1765600000.0,             (unix seconds)
         "wallet": "buyer or seller",
         "side": "buy" | "sell",
         "sol": 1.25,                      (SOL paid on a buy, received on
                                            a sell)
         "tokens": 41000000.0,             (whole tokens, not base units)
         "is_creator": false}              (optional)
      ]
    }
  ]
}
A launch is measured in slots if every trade has a slot, otherwise by time.
The start is the earlier of creation_slot (creation_time in time mode) and
the first trade, so with no creation slot it is the first trade, as in
flags.ts. Launches marked complete: false are left out unless
--include-incomplete is given.

Output (JSON): the cap table; then under "all" (and "by_kind" when launches
carry a kind) the distribution across launches (n, p10, p25, median, p75,
p90, mean) of each number. Per horizon ("actual" -> "1m"/"2m"/"5m"), per
group: sol_share and token_share of the horizon's buy volume (pooled_sol_share
weighs launches by their volume), avg_price_vs_launch, sold_share,
pnl_mtm_pct / pnl_exit_pct / pnl_realised_sol, and the edge a batch removes:
price_edge_vs_others (how much cheaper per token than everyone else who
bought in the same horizon: others' average / the group's average - 1) and
pnl_pct_minus_others (profit per SOL above everyone else's). Per batch
("batch" -> "w2m_cap40" etc.): cap_binds_share, gross_sol, cap_used,
refund_share (all launches and those where the cap bound),
avg_price_vs_launch (including the 1% fee), post_spot_vs_launch next to
actual_spot_end_vs_launch, avg_anchor_would_clamp_share (post-cross spot more
than 15% above the batch average, so a perp anchored at the average would
start clamped), sells_dropped_sol, dev_over_5pct_share; and per group
token_share_actual vs token_share_batch, avg_price_actual_over_batch (below 1:
they really paid less than the batch would have charged), pnl_actual_pct (at
the real spot at the window's end) vs pnl_batch_pct (at the post-cross spot;
every depositor makes the same paper gain there, so this is not an edge).
--per-launch adds every launch's own numbers.

Usage:
  python3 opening_batch.py launches.json [results.json] [--include-incomplete] [--per-launch]
  python3 opening_batch.py --self-check      (curve math and cap table only)
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sys
from collections import defaultdict

import numpy as np

# Curve (programs/ringside_launch/src/lib.rs, mainnet build; pump.fun uses the same shape).
LAMPORTS = 1_000_000_000
ONE_TOKEN = 1_000_000                              # 6 decimals
TOTAL_SUPPLY = 1_000_000_000 * ONE_TOKEN
CURVE_SUPPLY = 800_000_000 * ONE_TOKEN
X0 = 30 * LAMPORTS                                 # virtual SOL at launch (devnet build: 0.5 SOL)
Y0 = 1_073_000_000 * ONE_TOKEN                     # virtual tokens at launch
FEE_BPS = 100                                      # protocol + creator + insurance, taken on SOL in
BPS = 10_000
SLOT_SECONDS = 0.4
SLOTS_PER_MIN = 150                                # 2 minutes = 300 slots, as the plan

# client/src/indexer/flags.ts
SNIPER_MAX_SLOTS = 2
BUNDLE_MIN_WALLETS = 3

MIN_DEPOSIT_LAMPORTS = 10_000_000                  # 0.01 SOL suggested deposit minimum
DEV_MAX_TOKENS = TOTAL_SUPPLY * 5 // 100           # dev buy at most 5% of supply
HORIZONS_MIN = (1, 2, 5)
WINDOWS_MIN = (1, 2, 5)
CAPS_PCT = (25, 40)
GROUPS = ("snipers", "bundlers", "creator", "early", "others")
PERP_BAND = 0.15                                   # spot / average above 1 + band: an average anchor would clamp

# The plan's table (cap share -> gross SOL, average vs launch, spot vs launch, share of sell-out raise).
PLAN_CAP_TABLE = {10: (2.4, 1.08, 1.17, 2.7), 25: (6.9, 1.23, 1.51, 7.8), 40: (12.9, 1.43, 2.03, 14.5)}


def ceil_div(a: int, b: int) -> int:
    return -(-a // b)


K = X0 * Y0
P0 = X0 / Y0 * ONE_TOKEN / LAMPORTS                # launch price, SOL per whole token
SELLOUT_NET_LAMPORTS = ceil_div(K, Y0 - CURVE_SUPPLY) - X0


# ---------------------------------------------------------------------------
# The cross, in integers, mirroring Curve::quote_buy
# ---------------------------------------------------------------------------

def quote_buy(x: int, y: int, real_tokens: int, sol_in: int, fee_bps: int = FEE_BPS):
    """(tokens_out, gross, net) for a buy of sol_in lamports, as Curve::quote_buy."""
    assert sol_in > 0
    k = x * y
    gross = sol_in
    net = gross - gross * fee_bps // BPS
    out = y - ceil_div(k, x + net)
    if out > real_tokens:
        out = real_tokens
        needed_net = ceil_div(k, y - out) - x
        net = needed_net
        gross = min(ceil_div(needed_net * BPS, BPS - fee_bps), sol_in)
    return out, gross, net


def cross(deposits: dict, cap_tokens: int, x: int = X0, y: int = Y0, real_tokens: int = CURVE_SUPPLY,
          fee_bps: int = FEE_BPS):
    """Cross a batch of deposits {wallet: lamports}. Returns the batch totals and each wallet's fill."""
    gross_total = sum(deposits.values())
    res = dict(gross=gross_total, spent=0, net=0, tokens_out=0, cap_binds=False, x1=x, y1=y, fills={})
    if gross_total == 0:
        return res
    k = x * y
    out, gross, net = quote_buy(x, y, real_tokens, gross_total, fee_bps)
    if out > cap_tokens:
        # buy exactly the cap and spend only the gross that needs
        out = cap_tokens
        net = ceil_div(k, y - out) - x
        gross = min(ceil_div(net * BPS, BPS - fee_bps), gross_total)
        res["cap_binds"] = True
    res.update(spent=gross, net=net, tokens_out=out, x1=x + net, y1=y - out)
    fills = {}
    for w, d in deposits.items():
        tok = d * out // gross_total
        spent = d * gross // gross_total
        fills[w] = (tok, spent, d - spent)
    res["fills"] = fills
    return res


def check_cross(res: dict, deposits: dict, cap_tokens: int):
    """Invariants the program's unit tests must also hold."""
    tok_sum = spent_sum = 0
    for w, d in deposits.items():
        tok, spent, refund = res["fills"][w]
        assert spent + refund == d, ("spent + refund != deposit", w)
        assert 0 <= refund <= d
        tok_sum += tok
        spent_sum += spent
    assert tok_sum <= res["tokens_out"] <= cap_tokens, "tokens paid out exceed the cap"
    assert spent_sum <= res["spent"] <= res["gross"]
    assert res["tokens_out"] - tok_sum <= len(deposits), "token dust above one base unit per depositor"
    assert res["spent"] - spent_sum <= len(deposits), "lamport dust above one per depositor"
    if not res["cap_binds"]:
        assert res["spent"] == res["gross"]


def cap_table(caps_pct=(10, 25, 40)):
    """Gross SOL to buy each share of the curve supply in one batch, and where it leaves the price."""
    rows = []
    for c in caps_pct:
        cap = CURVE_SUPPLY * c // 100
        dep = {"all": 1_000 * LAMPORTS}                     # far more than any cap needs
        r = cross(dep, cap)
        check_cross(r, dep, cap)
        assert r["cap_binds"] and r["tokens_out"] == cap
        p1 = r["x1"] / r["y1"] * ONE_TOKEN / LAMPORTS
        avg_net = r["net"] / r["tokens_out"] * ONE_TOKEN / LAMPORTS
        avg_gross = r["spent"] / r["tokens_out"] * ONE_TOKEN / LAMPORTS
        rows.append(dict(
            cap_pct=c, cap_tokens_m=cap / ONE_TOKEN / 1e6,
            gross_sol=round(r["spent"] / LAMPORTS, 3), net_sol=round(r["net"] / LAMPORTS, 3),
            avg_vs_launch=round(avg_net / P0, 4), avg_incl_fee_vs_launch=round(avg_gross / P0, 4),
            spot_vs_launch=round(p1 / P0, 4),
            geometric_mean_check=round(avg_net / math.sqrt(P0 * p1), 6),
            share_of_raise_pct=round(100 * r["net"] / SELLOUT_NET_LAMPORTS, 3),
            gross_share_of_raise_pct=round(100 * r["spent"] / SELLOUT_NET_LAMPORTS, 3),
            devnet_gross_sol=round(r["spent"] / LAMPORTS / 60, 4),
        ))
    return rows


def self_check():
    """Curve math, cap table against the plan, and the per-depositor invariants on random batches."""
    assert abs(SELLOUT_NET_LAMPORTS / LAMPORTS - 87.9) < 0.05
    table = cap_table()
    for row in table:
        sol, avg, spot, share = PLAN_CAP_TABLE[row["cap_pct"]]
        assert abs(row["gross_sol"] - sol) < 0.05, row
        assert abs(row["avg_vs_launch"] - avg) < 0.005, row
        assert abs(row["spot_vs_launch"] - spot) < 0.005, row
        assert abs(row["share_of_raise_pct"] - share) < 0.05, row
        assert abs(row["geometric_mean_check"] - 1) < 1e-6, row
    rng = np.random.default_rng(7)
    for _ in range(300):
        n = int(rng.integers(1, 60))
        dep = {f"w{i}": int(rng.lognormal(np.log(0.3), 1.5) * LAMPORTS) + MIN_DEPOSIT_LAMPORTS for i in range(n)}
        cap = CURVE_SUPPLY * int(rng.choice([10, 25, 40])) // 100
        check_cross(cross(dep, cap), dep, cap)
    # a single buy below the cap must equal an ordinary quote_buy of the same size
    dep = {"a": 3 * LAMPORTS}
    r = cross(dep, CURVE_SUPPLY * 40 // 100)
    assert (r["tokens_out"], r["spent"], r["net"]) == quote_buy(X0, Y0, CURVE_SUPPLY, 3 * LAMPORTS)
    return table


# ---------------------------------------------------------------------------
# Measurement on the real flow
# ---------------------------------------------------------------------------

class Curve:
    """Float curve for reconstructing spot from net tokens bought (pump.fun shape)."""

    def __init__(self):
        self.y = Y0 / ONE_TOKEN          # virtual tokens, whole
        self.k = (X0 / LAMPORTS) * self.y

    def spot(self):
        return self.k / self.y ** 2

    @property
    def sold(self):
        return Y0 / ONE_TOKEN - self.y

    def graduated(self):
        return self.sold >= CURVE_SUPPLY / ONE_TOKEN * 0.9999

    def exit_value(self, tokens):
        """SOL received selling `tokens` at once into the curve, after fees."""
        if tokens <= 0:
            return 0.0
        x = self.k / self.y
        return (x - self.k / (self.y + tokens)) * (1 - FEE_BPS / BPS)


def prepare(launch):
    """Sort trades, pick slot or time mode, find the start, and tag each trade with its offset."""
    trades = [dict(t, _i=i) for i, t in enumerate(launch.get("trades") or [])]
    if not trades:
        return None
    creation_slot = launch.get("creation_slot")
    use_slots = all(t.get("slot") is not None for t in trades)
    if use_slots:
        trades.sort(key=lambda t: (t["slot"], t["_i"]))
        start = min(t["slot"] for t in trades)
        if creation_slot is not None:
            start = min(start, creation_slot)
        for t in trades:
            t["_off_slots"] = t["slot"] - start
            t["_off_min"] = t["_off_slots"] / SLOTS_PER_MIN
            t["_bucket"] = t["slot"]
    else:
        trades.sort(key=lambda t: (t["time"], t["_i"]))
        t0 = trades[0]["time"]
        if launch.get("creation_time") is not None:
            t0 = min(t0, launch["creation_time"])
        for t in trades:
            dt = t["time"] - t0
            t["_off_slots"] = dt / SLOT_SECONDS
            t["_off_min"] = dt / 60
            t["_bucket"] = t["time"]
    creator = launch.get("creator")
    for t in trades:
        t["_creator"] = bool(t.get("is_creator")) or (creator is not None and t["wallet"] == creator)
        t["_buy"] = t["side"] == "buy"
    if creator is None:
        cs = {t["wallet"] for t in trades if t["_creator"]}
        creator = next(iter(cs)) if len(cs) == 1 else None
    return dict(trades=trades, use_slots=use_slots, creator=creator)


def classify(prep):
    """Snipers and bundles exactly as client/src/indexer/flags.ts."""
    trades = prep["trades"]
    horizon = [t for t in trades if t["_buy"] and 0 <= t["_off_min"] < max(HORIZONS_MIN)]
    snipers = set()
    for t in horizon:
        if t["_off_slots"] <= SNIPER_MAX_SLOTS and not t["_creator"]:
            snipers.add(t["wallet"])
    by_bucket = defaultdict(set)
    for t in horizon:
        by_bucket[t["_bucket"]].add(t["wallet"])
    bundle_buckets = sorted(b for b, w in by_bucket.items() if len(w) >= BUNDLE_MIN_WALLETS)
    bundlers = set()
    for b in bundle_buckets:
        bundlers |= by_bucket[b]
    creator_wallets = {t["wallet"] for t in trades if t["_creator"]}
    early = (snipers | bundlers) - creator_wallets
    first = horizon[0]["_bucket"] if horizon else None
    return dict(snipers=snipers, bundlers=bundlers, creator=creator_wallets, early=early,
                bundle_slots=len(bundle_buckets),
                bundle_in_first_slot=bool(bundle_buckets) and bundle_buckets[0] == first)


def groups_of(wallet, cls):
    out = [g for g in ("snipers", "bundlers", "creator", "early") if wallet in cls[g]]
    if wallet not in cls["early"] and wallet not in cls["creator"]:
        out.append("others")
    return out


def measure(prep, cls, horizon_min):
    """What each group bought, sold and made by `horizon_min` minutes after the start."""
    cv = Curve()
    acc = {g: dict(buy_sol=0.0, buy_tokens=0.0, sell_sol=0.0, sell_tokens=0.0) for g in GROUPS}
    tot_buy_sol = tot_buy_tok = tot_sell_sol = 0.0
    on_curve = checked = 0
    last_px = P0
    wallet_tokens = defaultdict(float)
    for t in prep["trades"]:
        if t["_off_min"] >= horizon_min:
            break
        sol, tok = float(t["sol"]), float(t["tokens"])
        if tok <= 0 or sol <= 0:
            continue
        before = cv.spot()
        if not cv.graduated():
            if t["_buy"]:
                cv.y = max(cv.y - tok, Y0 / ONE_TOKEN - CURVE_SUPPLY / ONE_TOKEN)
            else:
                cv.y += tok
        after = cv.spot()
        px = sol / tok
        lo, hi = min(before, after), max(before, after)
        checked += 1
        on_curve += lo * 0.97 <= px <= hi * 1.05
        last_px = px
        if t["_buy"]:
            tot_buy_sol += sol
            tot_buy_tok += tok
            wallet_tokens[t["wallet"]] += tok
        else:
            tot_sell_sol += sol
            wallet_tokens[t["wallet"]] -= tok
        for g in groups_of(t["wallet"], cls):
            a = acc[g]
            if t["_buy"]:
                a["buy_sol"] += sol
                a["buy_tokens"] += tok
            else:
                a["sell_sol"] += sol
                a["sell_tokens"] += tok
    grad = cv.graduated()
    spot = last_px if grad else cv.spot()
    out = dict(horizon_min=horizon_min, buy_sol=tot_buy_sol, buy_tokens=tot_buy_tok, sell_sol=tot_sell_sol,
               spot_vs_launch=spot / P0, graduated=grad,
               trades_on_curve_share=on_curve / checked if checked else None, groups={})
    for g, a in acc.items():
        n_wallets = len({w for w in wallet_tokens if g in groups_of(w, cls)})
        if a["buy_sol"] <= 0:
            out["groups"][g] = dict(wallets=n_wallets, buy_sol=0.0)
            continue
        # tokens still held by the group (a wallet can sell tokens it bought before the horizon only)
        held = max(0.0, a["buy_tokens"] - a["sell_tokens"])
        mtm = a["sell_sol"] + held * spot - a["buy_sol"]
        exit_ = a["sell_sol"] + (cv.exit_value(held) if not grad else held * spot) - a["buy_sol"]
        avg_cost = a["buy_sol"] / a["buy_tokens"]
        realised = a["sell_sol"] - min(a["sell_tokens"], a["buy_tokens"]) * avg_cost
        out["groups"][g] = dict(
            wallets=n_wallets,
            buy_sol=a["buy_sol"], buy_tokens=a["buy_tokens"],
            sol_share=a["buy_sol"] / tot_buy_sol, token_share=a["buy_tokens"] / tot_buy_tok,
            avg_price_vs_launch=avg_cost / P0,
            sold_share=min(1.0, a["sell_tokens"] / a["buy_tokens"]),
            pnl_mtm_sol=mtm, pnl_exit_sol=exit_, pnl_realised_sol=realised,
            pnl_mtm_pct=100 * mtm / a["buy_sol"], pnl_exit_pct=100 * exit_ / a["buy_sol"],
        )
    # The edge a batch removes: how much cheaper a group bought than everyone else in the same
    # horizon, and how much more profit per SOL it made. In a batch both are 0 by construction.
    oth = out["groups"]["others"]
    for g in ("snipers", "bundlers", "creator", "early"):
        x = out["groups"][g]
        if x.get("buy_sol") and oth.get("buy_sol"):
            x["price_edge_vs_others"] = oth["avg_price_vs_launch"] / x["avg_price_vs_launch"] - 1
            x["pnl_pct_minus_others"] = x["pnl_mtm_pct"] - oth["pnl_mtm_pct"]
    return out


def batch(prep, cls, window_min, cap_pct, actual):
    """Replay the window's buys into an opening batch and compare with what really happened."""
    cap = CURVE_SUPPLY * cap_pct // 100
    deposits = defaultdict(int)
    dropped_min = sells_dropped = 0.0
    for t in prep["trades"]:
        if not (0 <= t["_off_min"] < window_min):
            continue
        if not t["_buy"]:
            sells_dropped += float(t["sol"])
            continue
        lam = int(round(float(t["sol"]) * LAMPORTS))
        if lam < MIN_DEPOSIT_LAMPORTS:
            dropped_min += float(t["sol"])
            continue
        deposits[t["wallet"]] += lam
    deposits = dict(deposits)
    r = cross(deposits, cap)
    check_cross(r, deposits, cap)
    p1 = r["x1"] / r["y1"] * ONE_TOKEN / LAMPORTS
    out = dict(window_min=window_min, cap_pct=cap_pct, depositors=len(deposits),
               gross_sol=r["gross"] / LAMPORTS, spent_sol=r["spent"] / LAMPORTS,
               refund_sol=(r["gross"] - r["spent"]) / LAMPORTS,
               refund_share=(r["gross"] - r["spent"]) / r["gross"] if r["gross"] else 0.0,
               tokens_out_m=r["tokens_out"] / ONE_TOKEN / 1e6,
               cap_used=r["tokens_out"] / cap, cap_binds=r["cap_binds"],
               dropped_below_min_sol=dropped_min, sells_dropped_sol=sells_dropped,
               post_spot_vs_launch=p1 / P0, actual_spot_end_vs_launch=actual["spot_vs_launch"],
               groups={})
    if r["tokens_out"]:
        avg_gross = r["spent"] / r["tokens_out"] * ONE_TOKEN / LAMPORTS
        avg_net = r["net"] / r["tokens_out"] * ONE_TOKEN / LAMPORTS
        out.update(avg_price_vs_launch=avg_gross / P0, avg_net_vs_launch=avg_net / P0,
                   spot_over_avg=p1 / avg_net, avg_anchor_would_clamp=p1 / avg_net > 1 + PERP_BAND)
    creator_tokens = sum(r["fills"][w][0] for w in deposits if w in cls["creator"])
    out["dev_over_5pct"] = creator_tokens > DEV_MAX_TOKENS
    for g in GROUPS:
        ws = [w for w in deposits if g in groups_of(w, cls)]
        if not ws:
            continue
        dep = sum(deposits[w] for w in ws)
        tok = sum(r["fills"][w][0] for w in ws)
        spent = sum(r["fills"][w][1] for w in ws)
        a = actual["groups"].get(g, {})
        pnl_batch = tok / ONE_TOKEN * p1 - spent / LAMPORTS
        row = dict(deposit_sol=dep / LAMPORTS, tokens_m=tok / ONE_TOKEN / 1e6,
                   refund_sol=(dep - spent) / LAMPORTS,
                   token_share_batch=tok / r["tokens_out"] if r["tokens_out"] else 0.0,
                   pnl_batch_sol=pnl_batch, pnl_batch_pct=100 * pnl_batch / (dep / LAMPORTS))
        if a.get("buy_sol"):
            row.update(token_share_actual=a["token_share"], pnl_actual_sol=a["pnl_mtm_sol"],
                       pnl_actual_pct=a["pnl_mtm_pct"],
                       avg_price_actual_over_batch=(a["buy_sol"] / a["buy_tokens"]) /
                       (spent / LAMPORTS / (tok / ONE_TOKEN)) if tok else None)
        out["groups"][g] = row
    return out


def analyse(launch):
    prep = prepare(launch)
    if prep is None:
        return None
    cls = classify(prep)
    actual = {h: measure(prep, cls, h) for h in sorted(set(HORIZONS_MIN) | set(WINDOWS_MIN))}
    batches = {}
    for w in WINDOWS_MIN:
        for c in CAPS_PCT:
            batches[f"w{w}m_cap{c}"] = batch(prep, cls, w, c, actual[w])
    return dict(
        mint=launch.get("mint"), kind=launch.get("kind"),
        mode="slots" if prep["use_slots"] else "time",
        complete=launch.get("complete", True), trades=len(prep["trades"]),
        snipers=len(cls["snipers"]), bundle_slots=cls["bundle_slots"], bundlers=len(cls["bundlers"]),
        bundle_in_first_slot=cls["bundle_in_first_slot"], creator_known=bool(cls["creator"]),
        actual={f"{h}m": v for h, v in actual.items()}, batch=batches,
    )


# ---------------------------------------------------------------------------
# Aggregation
# ---------------------------------------------------------------------------

def dist(values):
    v = np.array([x for x in values if x is not None and not (isinstance(x, float) and math.isnan(x))], float)
    if len(v) == 0:
        return dict(n=0)
    q = np.percentile(v, [10, 25, 50, 75, 90])
    return dict(n=int(len(v)), p10=r4(q[0]), p25=r4(q[1]), median=r4(q[2]), p75=r4(q[3]), p90=r4(q[4]),
                mean=r4(v.mean()))


def r4(x):
    return round(float(x), 4)


def aggregate(rows):
    out = dict(launches=len(rows),
               with_snipers_share=r4(np.mean([r["snipers"] > 0 for r in rows])),
               with_bundle_share=r4(np.mean([r["bundle_slots"] > 0 for r in rows])),
               bundle_in_first_slot_share=r4(np.mean([r["bundle_in_first_slot"] for r in rows])),
               actual={}, batch={})
    for h in HORIZONS_MIN:
        key = f"{h}m"
        a = [r["actual"][key] for r in rows]
        res = dict(buy_sol=dist([x["buy_sol"] for x in a]), spot_vs_launch=dist([x["spot_vs_launch"] for x in a]),
                   graduated_share=r4(np.mean([x["graduated"] for x in a])),
                   trades_on_curve_share=dist([x["trades_on_curve_share"] for x in a]), groups={})
        for g in GROUPS:
            gs = [x["groups"][g] for x in a if x["groups"][g].get("buy_sol")]
            if not gs:
                continue
            # pooled: the group's SOL over all launches' buy SOL (big launches weigh more)
            pooled_sol = sum(x["buy_sol"] for x in gs) / sum(x["buy_sol"] for x in a)
            res["groups"][g] = dict(
                launches_present=len(gs),
                sol_share=dist([x["sol_share"] for x in gs]),
                token_share=dist([x["token_share"] for x in gs]),
                pooled_sol_share=r4(pooled_sol),
                avg_price_vs_launch=dist([x["avg_price_vs_launch"] for x in gs]),
                sold_share=dist([x["sold_share"] for x in gs]),
                pnl_mtm_sol=dist([x["pnl_mtm_sol"] for x in gs]),
                pnl_mtm_pct=dist([x["pnl_mtm_pct"] for x in gs]),
                pnl_exit_pct=dist([x["pnl_exit_pct"] for x in gs]),
                pnl_realised_sol=dist([x["pnl_realised_sol"] for x in gs]),
                price_edge_vs_others=dist([x.get("price_edge_vs_others") for x in gs]),
                pnl_pct_minus_others=dist([x.get("pnl_pct_minus_others") for x in gs]),
            )
        out["actual"][key] = res
    # when do snipers make their profit: share of the 5-minute mark-to-market profit already there at 1 and 2 min
    for h in (1, 2):
        fr = []
        for r in rows:
            s5 = r["actual"]["5m"]["groups"]["snipers"].get("pnl_mtm_sol")
            sh = r["actual"][f"{h}m"]["groups"]["snipers"].get("pnl_mtm_sol")
            if s5 and s5 > 0 and sh is not None:
                fr.append(sh / s5)
        out[f"sniper_profit_at_{h}m_over_5m"] = dist(fr)
    # how much of the snipers' 5-minute profit edge over other buyers is already there at 1 and 2 minutes
    for h in (1, 2):
        fr = []
        for r in rows:
            e5 = r["actual"]["5m"]["groups"]["snipers"].get("pnl_pct_minus_others")
            eh = r["actual"][f"{h}m"]["groups"]["snipers"].get("pnl_pct_minus_others")
            if e5 and e5 > 0 and eh is not None:
                fr.append(eh / e5)
        out[f"sniper_edge_at_{h}m_over_5m"] = dist(fr)
    for key in rows[0]["batch"]:
        b = [r["batch"][key] for r in rows]
        nonempty = [x for x in b if x["depositors"]]
        bound = [x for x in nonempty if x["cap_binds"]]
        res = dict(
            cap_binds_share=r4(np.mean([x["cap_binds"] for x in b])),
            gross_sol=dist([x["gross_sol"] for x in b]),
            cap_used=dist([x["cap_used"] for x in b]),
            refund_share_all=dist([x["refund_share"] for x in nonempty]),
            refund_share_when_bound=dist([x["refund_share"] for x in bound]),
            avg_price_vs_launch=dist([x.get("avg_price_vs_launch") for x in nonempty]),
            post_spot_vs_launch=dist([x["post_spot_vs_launch"] for x in b]),
            actual_spot_end_vs_launch=dist([x["actual_spot_end_vs_launch"] for x in b]),
            avg_anchor_would_clamp_share=r4(np.mean([bool(x.get("avg_anchor_would_clamp")) for x in nonempty]))
            if nonempty else None,
            sells_dropped_sol=dist([x["sells_dropped_sol"] for x in b]),
            dev_over_5pct_share=r4(np.mean([x["dev_over_5pct"] for x in b])),
            groups={},
        )
        for g in GROUPS:
            gs = [x["groups"][g] for x in b if g in x["groups"]]
            if not gs:
                continue
            res["groups"][g] = dict(
                launches_present=len(gs),
                token_share_actual=dist([x.get("token_share_actual") for x in gs]),
                token_share_batch=dist([x["token_share_batch"] for x in gs]),
                avg_price_actual_over_batch=dist([x.get("avg_price_actual_over_batch") for x in gs]),
                pnl_actual_pct=dist([x.get("pnl_actual_pct") for x in gs]),
                pnl_batch_pct=dist([x["pnl_batch_pct"] for x in gs]),
                pnl_actual_sol_sum=r4(sum(x.get("pnl_actual_sol") or 0 for x in gs)),
                pnl_batch_sol_sum=r4(sum(x["pnl_batch_sol"] for x in gs)),
            )
        out["batch"][key] = res
    return out


def rounded(o):
    if isinstance(o, float):
        return round(o, 6)
    if isinstance(o, dict):
        return {k: rounded(v) for k, v in o.items()}
    if isinstance(o, list):
        return [rounded(v) for v in o]
    return o


def dump(o):
    """Indented JSON with every innermost object (the percentile rows) on one line."""
    text = json.dumps(o, indent=1)
    return re.sub(r"\{[^{}\[\]]*\}", lambda m: re.sub(r"\s*\n\s*", " ", m.group(0)), text) + "\n"


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("input", nargs="?")
    ap.add_argument("output", nargs="?", default="results-opening-batch.json")
    ap.add_argument("--include-incomplete", action="store_true")
    ap.add_argument("--self-check", action="store_true")
    ap.add_argument("--per-launch", action="store_true", help="include every launch's numbers in the output")
    args = ap.parse_args()
    table = self_check()
    if args.self_check or not args.input:
        print(json.dumps(table, indent=1))
        print("self-check passed", file=sys.stderr)
        return
    d = json.load(open(args.input))
    launches = d["launches"]
    skipped = [l.get("mint") for l in launches if not l.get("complete", True) and not args.include_incomplete]
    rows = [r for r in (analyse(l) for l in launches if args.include_incomplete or l.get("complete", True)) if r]
    if not rows:
        sys.exit("no launches to analyse")
    out = dict(source=d.get("source"), fetched_at=d.get("fetched_at"), synthetic=bool(d.get("synthetic")),
               curve=dict(virtual_sol=X0 / LAMPORTS, virtual_tokens=Y0 / ONE_TOKEN, curve_supply=CURVE_SUPPLY / ONE_TOKEN,
                          fee_bps=FEE_BPS, sellout_raise_sol=round(SELLOUT_NET_LAMPORTS / LAMPORTS, 3)),
               cap_table=table, skipped_incomplete=skipped,
               modes={m: sum(r["mode"] == m for r in rows) for m in ("slots", "time")},
               all=aggregate(rows))
    kinds = sorted({r["kind"] for r in rows if r["kind"]})
    if kinds:
        out["by_kind"] = {k: aggregate([r for r in rows if r["kind"] == k]) for k in kinds}
    if args.per_launch:
        out["launches"] = rows
    out = rounded(out)
    with open(args.output, "w") as f:
        f.write(dump(out))
    a = out["all"]
    print(json.dumps(dict(launches=a["launches"], with_snipers_share=a["with_snipers_share"],
                          with_bundle_share=a["with_bundle_share"],
                          cap_binds={k: v["cap_binds_share"] for k, v in a["batch"].items()}), indent=1))


if __name__ == "__main__":
    main()
