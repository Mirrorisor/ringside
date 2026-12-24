# ZK proving bench

How long a private-position proof takes on a real device. This is phase 0 of the phone proving plan: measure before tuning anything.

The bench proves the three circuits (open, refresh, settle) from the committed DEV fixtures in `tests/fixtures/zk/`, never a real position, so a report holds nothing secret. It uses no wallet and stores nothing. Proofs are made by the pilot page's own prover (`client/src/zk/page/proving.ts`): the same Web Worker, the same file loader with its hash check and the same time limits. Every proof is checked against the verifying key in `zk/spec/vkeys/`, the one the program holds, and the bench stops if one fails.

## What it measures

For each circuit:

- **Cold:** the first proof after the worker and the prover threads are stopped. It includes starting them, handing the worker the circuit files and building the curve code. It does not include the download.
- **Warm:** the median of the next runs (3, 5 or 10). The worker makes a proof in one call, so witness and proving are not timed apart.
- **Ladder (optional):** many refresh proofs back to back on one warm prover, as a watchtower ladder is built (`ladder-builder.ts`; up to 10 refreshes of 48 ranges, so 480 proofs, today). It records the total proving time, the median, and the first and last ten proofs, so a phone that slows down as it heats up shows it. Each rung reuses the refresh fixture: a real ladder varies the price range per rung, which changes no constraint. A ladder that runs out of memory stops with the page's own message.
- **Peak memory (Node only):** the resident set. The page reports none: proofs are made in a worker, whose memory a page cannot read. To see it on a phone, use the browser's remote debugging from a computer.
- **Verify:** the median time to check a proof on the device. The page does not do this when trading.
- **Load (page only):** the page's loader fetching and hash-checking the circuit's `.wasm` and `_final.zkey`. It can be served by the browser's HTTP cache, so read it from a first visit.
- **Device:** user agent, core count, memory where the browser reports it (Chrome), and whether proofs were made in the worker or, where that fails, on the page's thread.

`client/scripts/measure-prover.mjs` is the shorter Node measurement behind `docs/measurements/` (warm proofs only).

## Run it on a phone

The bench page is `client/app/bench.html`. It is built only with `VITE_ZK_BENCH=1`, that build holds the bench and nothing else (`client/dist-bench/`), and no app or pilot build includes it.

1. Have the proving files that match the program in `zk/build/` (`docs/zk-devnet.md` step 3). Do **not** run `setup:dev`: new keys do not match the program.
2. Copy them, build the page and serve it on your network:

   ```sh
   cd client && npm ci && npm run zk:artifacts
   VITE_ZK_BENCH=1 npx vite build && VITE_ZK_BENCH=1 npx vite preview --host --port 4173
   ```

   Keep `VITE_ZK_BENCH=1` on the preview too. With it the preview serves only the built bench; without it the preview would serve the app's build folder and forward the app's local-service routes to anyone on the network. Stop it (Ctrl+C) when you are done.

3. On the phone, on the same Wi-Fi, open `http://<computer's LAN address>:4173/bench.html`. Type the phone model and browser in the label box, pick 5 warm runs, and pick the phone's class and a 280-proof ladder, then tap **Run the bench**. Keep the tab in front, plugged in, until it says Done (several minutes with the full ladder).
4. Tap **Copy table** (or select the table below the buttons) and paste it under the phone's heading in Results below. **Copy report (JSON)** gives every single run.

`?runs=5&ladder=280&class=budget&label=Pixel%207` in the address presets the form. A plain `http://` address is enough to run the bench, but the browser then blocks the Copy buttons and the screen wake lock: select the table by hand, and keep the screen on yourself.

## Run it in Node

```sh
cd client && npm run zk:bench                       # 3 warm runs, table on stdout
npm run zk:bench -- --runs 10 --single-thread --json out.json --label "my laptop"
npm run zk:bench -- --ladder 280 --class budget     # adds a full ladder and checks the budget-phone targets
```

Node has no Web Worker, so the worker's message handler runs in-process: the same code, without the thread boundary. `--single-thread` holds the prover to one thread, as a browser that limits a page to one might; the page has no such switch, because the pilot page has none. `--build <dir>` points at circuit files somewhere other than `zk/build`. The command exits 1 if any proof fails to verify.

## Targets

These are the bar from the phone proving plan (decision 1, decided 13 Dec 2026). A Seeker-class Android and an iPhone 13-class phone must meet the mid targets; a 4 GB budget Android must meet the budget ones. They were set on BN254 before the move to BLS12-381 and have not been changed since, so the first phone runs on BLS12-381 test them as much as the phones. `client/src/zk/bench-targets.ts` holds them, and the bench page and `npm run zk:bench` check every run against them.

| what | mid phones | budget Android |
|---|---|---|
| open, warm | under 0.3 s | under 1.5 s |
| refresh, warm | under 0.2 s | under 1 s |
| settle, warm | under 0.2 s | under 1 s |
| watchtower ladder, 280 refresh proofs | under 40 s | under 4 min |

A ladder shorter than 280 is projected to 280 from the slower of its median and its last ten proofs; a longer one is scaled down from its total.

## Results

### Reference phones (BLS12-381)

| phone | class | status |
|---|---|---|
| Seeker-class Android (Dimensity 7300, 8 GB) | mid | waiting for a run |
| iPhone 13-class, Safari | mid | waiting for a run |
| Budget Android, 4 GB | budget | waiting for a run |

### Cloud build machine (not a phone)

Measured 24 Dec 2026 with `npm run zk:bench`: Node 22.23, 2 cores of an Intel Xeon at 2.3 GHz, the development proving files that match `vk.rs`. A fixed point to compare phones with, not a phone result.

| run | open cold / warm s | refresh cold / warm s | settle cold / warm s | ladder | peak memory |
|---|---|---|---|---|---|
| every core, 5 warm runs | 0.74 / 0.49 | 0.55 / 0.33 | 0.55 / 0.33 | 280 proofs in 93.1 s | 268 MB |
| one thread, 3 warm runs | 0.81 / 0.80 | 0.53 / 0.51 | 0.51 / 0.52 | 30 proofs in 15.7 s, 148 s projected to 280 | 203 MB |

### Earlier runs on BN254 (not comparable)

Before the move to BLS12-381, with other circuits and another bench that proved on the page's own thread. Kept as history only.

- Samsung Galaxy S25 Ultra (flagship), Chrome, 15 Dec 2026, every core, 5 warm runs: open 0.37 s, refresh 0.28 s, settle 0.31 s warm; 280-proof ladder 77.7 s.
- An Android phone of no recorded model, 10 Dec 2026: open 0.4 s, refresh 0.3 s, settle 0.2 s.
