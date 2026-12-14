# ZK proving bench

How long a private-position proof takes on a real device. This is phase 0 of the phone proving plan: measure before tuning anything.

The bench proves the three circuits (open, refresh, settle) with the committed DEV fixtures in `tests/fixtures/zk/`, never a real position, so a report holds nothing secret and nothing is sent anywhere. Every proof is checked against the proving key's own verifying key, and the bench stops if one fails.

## What it measures

For each circuit:

- **Cold:** the first proof after the prover threads are stopped. It includes starting the threads and compiling the curve code, which a trader pays on the first proof of a visit.
- **Warm:** the median of the next runs (3, 5 or 10), split into witness, prove and verify. Each snarkjs proof still parses the whole proving key, so a warm proof includes that.
- **Download (page only):** fetching the circuit's `.wasm` and `_final.zkey` with the HTTP cache bypassed.
- **Device:** user agent, core count, prover threads, memory where the browser reports it (Chrome on Android), and whether the page is cross-origin isolated.

"One prover thread" runs snarkjs single-threaded, which is what a wallet's in-app browser may limit a page to.

## Run it on a phone

The bench page is `client/app/bench.html`. Only the dev server serves it; no production build includes it.

1. Have the circuit files in `zk/build/`. If you already have them (from a devnet setup), use those and do **not** rebuild: `npm run build:circuits` makes new keys and rewrites `zk/spec/vkeys/`. On a fresh checkout: `cd zk && npm ci && npm run build:circuits`.
2. Copy them where the dev server serves them, and start it on your network:

   ```
   cd client && npm ci && npm run zk:artifacts && npx vite --host
   ```

3. On the phone, on the same Wi-Fi, open `http://<computer's LAN address>:5173/bench.html`. Type the phone model and browser in the label box, pick 5 warm runs, and tap **Run the bench**. Keep the tab in front until it says Done.
4. Tap **Copy report (JSON)** and keep the JSON. Run it again with **One prover thread** ticked for the single-thread figures.

`?runs=5&threads=1&label=Pixel%207` in the address presets the form.

## Run it in Node

```
cd client && npm run zk:bench                       # 3 warm runs, table on stdout
npm run zk:bench -- --runs 10 --single-thread --json out.json --label "my laptop"
```

`--build <dir>` points at circuit files somewhere other than `zk/build`. The command exits 1 if any proof fails to verify.

CI runs both (the `zk-bench` workflow): the Node bench on every core and on one thread, then the bench page in headless Chromium. Its times are the runner's, written to the job summary; nothing fails on speed.

## Results

Phone results and the targets they are held to go here (phone proving plan, PR 1).
