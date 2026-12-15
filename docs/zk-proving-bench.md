# ZK proving bench

How long a private-position proof takes on a real device. This is phase 0 of the phone proving plan: measure before tuning anything.

The bench proves the three circuits (open, refresh, settle) with the committed DEV fixtures in `tests/fixtures/zk/`, never a real position, so a report holds nothing secret and nothing is sent anywhere. Every proof is checked against the proving key's own verifying key, and the bench stops if one fails.

## What it measures

For each circuit:

- **Cold:** the first proof after the prover threads are stopped. It includes starting the threads and compiling the curve code, which a trader pays on the first proof of a visit.
- **Warm:** the median of the next runs (3, 5 or 10), split into witness, prove and verify. Each snarkjs proof still parses the whole proving key, so a warm proof includes that.
- **Download (page only):** fetching the circuit's `.wasm` and `_final.zkey` with the HTTP cache bypassed.
- **Device:** user agent, core count, prover threads, memory where the browser reports it (Chrome on Android), and whether the page is cross-origin isolated.
- **Ladder (optional):** many refresh proofs back to back on one warm prover, as the watchtower builds them (160 to 280 in phase 1). It records the total, the median, and the first and last ten proofs, so a phone that slows down as it heats up shows it. Each rung reuses the refresh fixture: a real ladder varies the price range per rung, which changes no constraint. Each rung is also verified, which a real ladder skips (about 0.01 s a proof).
- **Peak memory:** Node's resident set, or in the page the JS heap where the browser reports it (Chrome only). The page figure leaves out the prover's wasm memory, so it understates the real peak.

"One prover thread" runs snarkjs single-threaded, which is what a wallet's in-app browser may limit a page to.

## Run it on a phone

The bench page is `client/app/bench.html`. Only the dev server serves it; no production build includes it.

1. Have the circuit files in `zk/build/`. If you already have them (from a devnet setup), use those and do **not** rebuild: `npm run build:circuits` makes new keys and rewrites `zk/spec/vkeys/`. On a fresh checkout: `cd zk && npm ci && npm run build:circuits`.
2. Copy them where the dev server serves them, and start it on your network:

   ```
   cd client && npm ci && npm run zk:artifacts && npx vite --host
   ```

3. On the phone, on the same Wi-Fi, open `http://<computer's LAN address>:5173/bench.html`. Type the phone model and browser in the label box, pick 5 warm runs, the phone's class, and a 280-proof ladder, then tap **Run the bench**. Keep the tab in front, plugged in, until it says Done (a few minutes with the full ladder).
4. Tap **Copy table** and paste it under the phone's heading in Results below. **Copy report (JSON)** gives every single run. Run it again with **One prover thread** ticked for the single-thread figures.

`?runs=5&ladder=280&class=budget&threads=1&label=Pixel%207` in the address presets the form.

## Run it in Node

```
cd client && npm run zk:bench                       # 3 warm runs, table on stdout
npm run zk:bench -- --runs 10 --single-thread --json out.json --label "my laptop"
npm run zk:bench -- --ladder 280 --class budget  # adds a full ladder and checks the budget-phone targets
```

`--build <dir>` points at circuit files somewhere other than `zk/build`. The command exits 1 if any proof fails to verify.

CI runs both (the `zk-bench` workflow): the Node bench on every core and on one thread, then the bench page in headless Chromium. Its times are the runner's, written to the job summary; nothing fails on speed.

## Targets

These are the bar from the phone proving plan (decision 1, decided 13 Dec 2026). A Seeker-class Android and an iPhone 13-class phone must meet the mid targets; a 4 GB budget Android must meet the budget ones. They were set on BN254 before any phone was timed, so the first phone runs test them as much as the phones. `client/src/zk/bench-targets.ts` holds them, and the bench page and `npm run zk:bench` check every run against them.

| what | mid phones | budget Android |
|---|---|---|
| open, warm | under 0.3 s | under 1.5 s |
| refresh, warm | under 0.2 s | under 1 s |
| settle, warm | under 0.2 s | under 1 s |
| watchtower ladder, 280 refresh proofs | under 40 s | under 4 min |

A ladder shorter than 280 is projected to 280 from the slower of its median and its last ten proofs. The plan's other targets (the first proof of a return visit on 4G, the payouts circuit, the phase 2 ladder) need parts that don't exist yet: cached files (plan PR 3), the payouts circuit and the watchtower's phase 2 ladder.

Ringside is moving its proofs to BLS12-381 before the setup ceremony. These targets and runs are on BN254, and every run here gets repeated on BLS12-381.

## Results

### Reference phones

Each phone gets the pasted table from the bench page, every core and one thread, with a 280-proof ladder.

| phone | class | run on | status |
|---|---|---|---|
| Seeker-class Android (Dimensity 7300, 8 GB) | mid | | waiting for a run |
| iPhone 13-class, Safari | mid | | waiting for a run |
| Budget Android, 4 GB | budget | | waiting for a run |

### Other phones

**Samsung Galaxy S25 Ultra** (flagship, above the mid class), 15 Dec 2026, every core. Run in the Claude Android app's web view (Chrome 158 engine), not in Chrome itself: 8 cores, 8 prover threads, 8 GB, not cross-origin isolated. The page was the bench served from a claude.ai link, with the zkeys shipped as base64 text, so the download column includes decoding. 5 warm runs, 280-proof ladder.

| circuit | cold total s | warm witness s | warm prove s | warm verify s | warm total s | wasm + zkey MB | download s |
|---|---|---|---|---|---|---|---|
| open | 0.39 | 0.03 | 0.24 | 0.01 | 0.29 | 2.1 + 3.2 | 1.65 |
| refresh | 0.30 | 0.03 | 0.15 | 0.01 | 0.19 | 2.0 + 1.9 | 0.84 |
| settle | 0.25 | 0.03 | 0.14 | 0.01 | 0.17 | 2.0 + 1.4 | 0.80 |

- Ladder: 280 refresh proofs in 66.4 s, median 0.23 s each (first ten 0.20 s, last ten 0.23 s).
- Peak memory: 23 MB of JS heap (proving memory outside the heap is not counted).
- Against the mid targets: open, refresh and settle each just meet them; the 280-proof ladder misses (66 s against under 40 s).

A flagship only just meeting the single-proof mid targets, and missing the ladder by 65%, suggests mid phones will miss them all: the ladder is the target to work on (batched or parallel ladder proofs, plan PR 4, and the slimmer circuits). One thread, same phone and web view, 15 Dec 2026, 5 warm runs, 280-proof ladder:

| circuit | cold total s | warm witness s | warm prove s | warm verify s | warm total s | wasm + zkey MB | download s |
|---|---|---|---|---|---|---|---|
| open | 0.82 | 0.02 | 0.69 | 0.01 | 0.72 | 2.1 + 3.2 | 2.84 |
| refresh | 0.59 | 0.01 | 0.45 | 0.02 | 0.47 | 2.0 + 1.9 | 0.79 |
| settle | 0.58 | 0.01 | 0.43 | 0.01 | 0.46 | 2.0 + 1.4 | 0.87 |

- Ladder: 280 refresh proofs in 159.5 s, median 0.57 s each (first ten 0.60 s, last ten 0.55 s).
- Peak memory: 23 MB of JS heap.
- It misses all four mid targets, and meets all four budget ones (the ladder at 160 s against under 4 min). Every core is 2.4 to 2.7 times faster than one thread, so the prover's threads do help on this phone.

Every core in Chrome itself (not the Claude app), same phone, 15 Dec 2026, 5 warm runs, 280-proof ladder:

| circuit | cold total s | warm witness s | warm prove s | warm verify s | warm total s | wasm + zkey MB | download s |
|---|---|---|---|---|---|---|---|
| open | 0.49 | 0.02 | 0.32 | 0.01 | 0.37 | 2.1 + 3.2 | 1.62 |
| refresh | 0.43 | 0.02 | 0.24 | 0.01 | 0.28 | 2.0 + 1.9 | 0.90 |
| settle | 0.35 | 0.01 | 0.28 | 0.01 | 0.31 | 2.0 + 1.4 | 1.70 |

- Ladder: 280 refresh proofs in 77.7 s, median 0.27 s each (first ten 0.33 s, last ten 0.27 s).
- Peak memory: 3 MB of JS heap.
- It misses all four mid targets. Chrome was 15 to 80% slower than the Claude app's web view on the same phone minutes later (ladder 78 s against 66 s), so single runs on one phone vary that much: compare phones on repeated runs, and read one run as a range, not a point.

The only phone figures so far are the client plan's: open 0.4 s, refresh 0.3 s, settle 0.2 s on "the founder's Android phone" (10 Dec 2026), with no model recorded and no breakdown.

### Cloud build machine (not a phone)

Measured 14 Dec 2026 with `npm run zk:bench`: Node 22.23, a 4-core Intel Xeon at 2.3 GHz, freshly built dev keys (same circuits as main, open 6,071, refresh 3,801, settle 2,652 constraints). It is here as a fixed point to compare phones with, not as a phone result.

| run | open warm s | refresh warm s | settle warm s | open cold s | ladder | peak memory |
|---|---|---|---|---|---|---|
| every core (4 prover threads), 5 warm runs | 0.33 | 0.22 | 0.21 | 0.61 | 280 proofs in 63.5 s (first ten 0.24 s, last ten 0.24 s each) | 356 MB |
| one thread, 3 warm runs | 0.79 | 0.66 | 0.75 | 1.20 | 30 proofs in 18.6 s, about 164 s projected to 280 | 260 MB |

Against the targets, this machine on every core misses all four mid targets, by 5 to 60%, and on one thread meets all four budget ones. If phones land near it, the slimmer circuits (plan phase 2) are what bring open under 0.3 s.
