"""
Build opening_batch.py's input from GeckoTerminal's public API: the trades of
fresh pump.fun launches in their first minutes. Standard library only; run it
on your own machine (it needs internet).

How it works. GeckoTerminal's free API has no "trades since creation" call:
/networks/solana/pools/{pool}/trades returns at most the newest 300 trades of
the last 24 hours. So the script watches /networks/solana/new_pools for
pump.fun pools (dex id "pump-fun", --dex to change) created in the last --max-age seconds,
tracks up to --concurrent of them at a time, polls each one's trades over and
over until --minutes after its creation, and merges the polls. A launch is
marked complete only if its trades can be shown to join up: the first poll
returned fewer than 300 trades (so it reached back to the first trade) and
every later poll that returned 300 overlapped the trades already seen.
Incomplete launches are written with "complete": false, and opening_batch.py
leaves them out unless told otherwise. Busy launches poll more often (the
least recently polled launch goes next), but a launch with more than 300
trades between two polls of it is lost; lower --concurrent if that happens a
lot. The output file is rewritten after every finished launch, so it can be
stopped at any time.

Limits to keep in mind when reading the results:
  - Rate: the free API allows about 30 calls a minute; one call every
    --interval seconds (default 2.2). With 4 launches tracked, each is polled
    about every 10 s.
  - Slots: GeckoTerminal gives a block_timestamp (whole seconds) and a
    block_number. Whether block_number is the Solana slot is not documented,
    so by default it is kept as "block" and the trades carry no slot;
    opening_batch.py then measures snipes and bundles by time (a snipe = same
    second as the start; a bundle = 3+ wallets in the same second, about 2.5
    slots, so an upper bound). With --rpc, the script reads the mint's
    creation transaction from a Solana RPC, and if the first trade's
    block_number equals that slot (within 2) it uses block numbers as slots.
    --trust-block-number uses them without that check.
  - Creator: GeckoTerminal does not say who created the token. Without --rpc
    the creator is unknown, the dev buy is not flagged, and it counts as a
    snipe (flags.ts only excludes a known creator). With --rpc, the fee payer
    of the mint's oldest transaction is taken as the creator; a launch sent
    through a relayer or bot would name the relayer instead.
  - Wallet: the trade's tx_from_address (the transaction's signer).
  - Amounts: from_token_amount / to_token_amount as GeckoTerminal reports
    them; whether pump.fun's fee is inside the SOL amount is not documented
    (about 1% either way). opening_batch.py's trades_on_curve_share checks the
    amounts against the curve.
  - Coverage: only pools that GeckoTerminal lists as new while the script
    runs, which may skip launches it indexes late or never; a launch that
    graduates inside the horizon moves to a PumpSwap pool that is not
    followed (its curve trades up to the sell-out are still there).

Usage:
  python3 fetch_pumpfun_trades.py --launches 100 --out pumpfun-launches.json
  python3 fetch_pumpfun_trades.py --launches 100 --rpc https://api.mainnet-beta.solana.com
  python3 opening_batch.py pumpfun-launches.json results-opening-batch.json
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

API = "https://api.geckoterminal.com/api/v2"
WSOL = "So11111111111111111111111111111111111111112"
PAGE_MAX = 300
HEADERS = {"Accept": "application/json;version=20230302", "User-Agent": "ringside-sim/0.1"}


class Api:
    def __init__(self, interval):
        self.interval = interval
        self.last = 0.0

    def get(self, path):
        for attempt in range(4):
            wait = self.last + self.interval - time.time()
            if wait > 0:
                time.sleep(wait)
            self.last = time.time()
            req = urllib.request.Request(API + path, headers=HEADERS)
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    return json.load(r)
            except urllib.error.HTTPError as e:
                if e.code == 429:
                    print("rate limited, pausing 60 s", file=sys.stderr)
                    time.sleep(60)
                    continue
                if e.code == 404:
                    return None
                print(f"HTTP {e.code} on {path}", file=sys.stderr)
            except (urllib.error.URLError, TimeoutError) as e:
                print(f"network error on {path}: {e}", file=sys.stderr)
            time.sleep(5 * (attempt + 1))
        return None


def rpc_call(url, method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json",
                                                          "User-Agent": HEADERS["User-Agent"]})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                d = json.load(r)
            if "error" in d:
                raise RuntimeError(d["error"])
            return d["result"]
        except Exception as e:  # public RPCs rate-limit freely; back off and retry
            print(f"rpc {method}: {e}", file=sys.stderr)
            time.sleep(2 * (attempt + 1))
    return None


def creation_from_rpc(url, mint):
    """(creation_slot, creation_time, creator) from the mint's oldest transaction, or Nones."""
    before, oldest = None, None
    for _ in range(20):                                   # at most 20k signatures
        opts = {"limit": 1000}
        if before:
            opts["before"] = before
        sigs = rpc_call(url, "getSignaturesForAddress", [mint, opts])
        if not sigs:
            break
        oldest = sigs[-1]
        if len(sigs) < 1000:
            break
        before = oldest["signature"]
    if not oldest:
        return None, None, None
    tx = rpc_call(url, "getTransaction", [oldest["signature"],
                                          {"encoding": "jsonParsed", "maxSupportedTransactionVersion": 0}])
    creator = None
    if tx:
        keys = tx["transaction"]["message"]["accountKeys"]
        k0 = keys[0]
        creator = k0["pubkey"] if isinstance(k0, dict) else k0
    return oldest["slot"], oldest.get("blockTime"), creator


def ts(iso):
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()


def parse_trade(t, mint):
    a = t["attributes"]
    frm, to = a.get("from_token_address"), a.get("to_token_address")
    if frm == WSOL and to == mint:
        side, sol, tok = "buy", float(a["from_token_amount"]), float(a["to_token_amount"])
    elif frm == mint and to == WSOL:
        side, sol, tok = "sell", float(a["to_token_amount"]), float(a["from_token_amount"])
    else:
        return None
    block = a.get("block_number")
    return dict(time=ts(a["block_timestamp"]), block=int(block) if block is not None else None, slot=None,
                wallet=a.get("tx_from_address"), side=side, sol=sol, tokens=tok, tx=a.get("tx_hash"))


class Launch:
    def __init__(self, pool, mint, name, created):
        self.pool, self.mint, self.name, self.created = pool, mint, name, created
        self.trades = {}
        self.polls = 0
        self.complete = True
        self.last_poll = 0.0
        self.order = 0

    def merge(self, data):
        rows = [r for r in (parse_trade(t, self.mint) for t in data) if r]
        keys = [(r["tx"], r["side"], r["sol"], r["tokens"]) for r in rows]
        overlap = any(k in self.trades for k in keys)
        if len(data) >= PAGE_MAX and (self.polls == 0 or not overlap):
            self.complete = False                         # the page may not reach back to what we have
        for k, r in zip(reversed(keys), reversed(rows)):  # the API lists newest first
            if k not in self.trades:
                r["_seq"] = self.order
                self.order += 1
                self.trades[k] = r
        self.polls += 1
        self.last_poll = time.time()


def finish(launch, args, api_rpc):
    trades = sorted(launch.trades.values(), key=lambda r: (r["time"], r["_seq"]))
    horizon_end = launch.created + 60 * args.minutes
    trades = [t for t in trades if t["time"] < horizon_end]
    out = dict(mint=launch.mint, pool=launch.pool, name=launch.name, creation_time=launch.created,
               creation_slot=None, creator=None, complete=launch.complete, polls=launch.polls,
               slot_source=None)
    if api_rpc:
        slot, btime, creator = creation_from_rpc(api_rpc, launch.mint)
        out.update(creation_slot=slot, creator=creator)
        if btime:
            out["creation_time"] = float(btime)
        blocks = [t["block"] for t in trades if t["block"] is not None]
        if slot and blocks and abs(min(blocks) - slot) <= 2 and len(blocks) == len(trades):
            out["slot_source"] = "geckoterminal block_number, checked against the RPC creation slot"
    if args.trust_block_number and all(t["block"] is not None for t in trades):
        out["slot_source"] = out["slot_source"] or "geckoterminal block_number, unchecked"
    for t in trades:
        if out["slot_source"]:
            t["slot"] = t["block"]
        if out["creator"]:
            t["is_creator"] = t["wallet"] == out["creator"]
        t.pop("_seq", None)
    if not out["slot_source"]:
        out["rpc_creation_slot"] = out["creation_slot"]
        out["creation_slot"] = None                       # time mode: offsets from creation_time
    out["trades"] = trades
    return out


def save(path, done, args):
    meta = dict(source="GeckoTerminal public API v2: new_pools + pools/{pool}/trades, polled live",
                fetched_at=datetime.now(timezone.utc).isoformat(), dex=args.dex, minutes=args.minutes,
                rpc_used=bool(args.rpc), launches=done)
    with open(path, "w") as f:
        json.dump(meta, f)


def one_shot(api, args):
    """--pools: fetch existing pools once (complete only if under 300 trades and younger than 24 h)."""
    done = []
    for pool in args.pools.split(","):
        p = api.get(f"/networks/solana/pools/{pool}")
        if not p:
            continue
        a = p["data"]["attributes"]
        mint = p["data"]["relationships"]["base_token"]["data"]["id"].split("_", 1)[1]
        launch = Launch(pool, mint, a.get("name"), ts(a["pool_created_at"]))
        tr = api.get(f"/networks/solana/pools/{pool}/trades")
        launch.merge(tr["data"] if tr else [])
        if time.time() - launch.created > 86_000:
            launch.complete = False
        done.append(finish(launch, args, args.rpc))
        save(args.out, done, args)
    return done


def main():
    ap = argparse.ArgumentParser(description="Fetch the first minutes of trades of fresh pump.fun launches.")
    ap.add_argument("--out", default="pumpfun-launches.json")
    ap.add_argument("--launches", type=int, default=50, help="stop after this many finished launches")
    ap.add_argument("--minutes", type=float, default=6.0, help="horizon after creation (opening_batch.py uses 5)")
    ap.add_argument("--concurrent", type=int, default=4)
    ap.add_argument("--max-age", type=float, default=120.0,
                    help="only start tracking pools younger than this (s); completeness is checked either way")
    ap.add_argument("--interval", type=float, default=2.2, help="seconds between API calls")
    ap.add_argument("--discover-every", type=float, default=30.0)
    ap.add_argument("--dex", default="pump-fun")
    ap.add_argument("--rpc", help="Solana RPC URL, to find the creator and creation slot")
    ap.add_argument("--trust-block-number", action="store_true")
    ap.add_argument("--pools", help="comma-separated pool addresses to fetch once instead of watching")
    ap.add_argument("--max-hours", type=float, default=6.0)
    args = ap.parse_args()
    api = Api(args.interval)
    if args.pools:
        one_shot(api, args)
        return
    tracked, seen, done = {}, set(), []
    last_discover = 0.0
    stop_at = time.time() + 3600 * args.max_hours
    while len(done) < args.launches and time.time() < stop_at:
        now = time.time()
        if now - last_discover >= args.discover_every and len(tracked) < args.concurrent:
            last_discover = now
            d = api.get("/networks/solana/new_pools?page=1&include=base_token,dex")
            for p in (d or {}).get("data", []):
                rel = p.get("relationships", {})
                dex = rel.get("dex", {}).get("data", {}).get("id")
                if dex != args.dex or p["id"] in seen:
                    continue
                seen.add(p["id"])
                a = p["attributes"]
                created = ts(a["pool_created_at"])
                if now - created > args.max_age or len(tracked) >= args.concurrent:
                    continue
                mint = rel["base_token"]["data"]["id"].split("_", 1)[1]
                tracked[p["id"]] = Launch(a["address"], mint, a.get("name"), created)
                print(f"tracking {a.get('name')} {a['address']} age {now - created:.0f}s", file=sys.stderr)
        if not tracked:
            time.sleep(1)
            continue
        launch = min(tracked.values(), key=lambda l: l.last_poll)
        tr = api.get(f"/networks/solana/pools/{launch.pool}/trades")
        if tr is not None:
            launch.merge(tr.get("data", []))
        if time.time() > launch.created + 60 * args.minutes + 5 and launch.polls > 0:
            del tracked[next(k for k, v in tracked.items() if v is launch)]
            done.append(finish(launch, args, args.rpc))
            save(args.out, done, args)
            print(f"done {len(done)}/{args.launches}: {launch.name} trades={len(launch.trades)} "
                  f"complete={launch.complete}", file=sys.stderr)
    save(args.out, done, args)


if __name__ == "__main__":
    main()
