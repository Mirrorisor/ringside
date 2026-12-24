# ZK proving bench

How long a private-position proof takes on a real device. This is phase 0 of the phone proving plan: measure before tuning anything.

The bench proves the three circuits (open, refresh, settle) from the committed DEV fixtures in `tests/fixtures/zk/`, never a real position, so a report holds nothing secret. It uses no wallet and stores nothing. Proofs are made by the pilot page's own prover (`client/src/zk/page/proving.ts`): the same Web Worker, the same file loader with its hash check and the same time limits. Every proof is checked against the verifying key in `zk/spec/vkeys/`, the one the program holds, and the bench stops if one fails.

## What it measures

For each circuit:

- **Cold:** the first proof after the worker and the prover threads are stopped. It includes starting them, handing the worker the circuit files and building the curve code. It does not include the download.
- **Warm:** the median of the next runs (3, 5 or 10). The worker makes a proof in one call, so witness and proving are not timed apart.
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
   VITE_ZK_BENCH=1 npx vite build
   VITE_ZK_BENCH=1 npx vite preview --host --port 4173
   ```

3. On the phone, on the same Wi-Fi, open `http://<computer's LAN address>:4173/bench.html`. Type the phone model and browser in the label box, pick 5 warm runs, and tap **Run the bench**. Keep the tab in front until it says Done.
4. Tap **Copy table** and paste it under the phone's heading in Results below. **Copy report (JSON)** gives every single run.

`?runs=5&label=Pixel%207` in the address presets the form. A plain `http://` address is enough for the bench; the screen wake lock needs HTTPS, so keep the screen on by hand.

## Run it in Node

```sh
cd client && npm run zk:bench                       # 3 warm runs, table on stdout
npm run zk:bench -- --runs 10 --single-thread --json out.json --label "my laptop"
```

Node has no Web Worker, so the worker's message handler runs in-process: the same code, without the thread boundary. `--single-thread` holds the prover to one thread, as a browser that limits a page to one might; the page has no such switch, because the pilot page has none. `--build <dir>` points at circuit files somewhere other than `zk/build`. The command exits 1 if any proof fails to verify.

## Results
