import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { SIMD_0388_FEATURE, FEATURE_PROGRAM_ID, featureState, cutoverReadiness } from "../dist/zk/cutover.js";

const activated = (slot) => { const d = new Uint8Array(9); d[0] = 1; new DataView(d.buffer).setBigUint64(1, slot, true); return d; };

test("cutover: SIMD-0388 feature id and owner are the published ones", () => {
  assert.equal(SIMD_0388_FEATURE.toBase58(), "b1sgUiJ3qu7hYm3tNDyyqZNQd6gLGJmJppnLNa93PCQ");
  assert.equal(FEATURE_PROGRAM_ID.toBase58(), "Feature111111111111111111111111111111111111");
});

test("cutover: feature state reads bincode Option<u64> and refuses anything else", () => {
  assert.deepEqual(featureState(null), { exists: false, active: false });
  assert.deepEqual(featureState({ owner: FEATURE_PROGRAM_ID, data: activated(123456789n) }), { exists: true, active: true, activatedAt: 123456789n });
  assert.deepEqual(featureState({ owner: FEATURE_PROGRAM_ID, data: new Uint8Array(9) }), { exists: true, active: false }, "None: pending");
  assert.deepEqual(featureState({ owner: Keypair.generate().publicKey, data: activated(5n) }), { exists: true, active: false }, "wrong owner");
  assert.deepEqual(featureState({ owner: FEATURE_PROGRAM_ID, data: Uint8Array.of(1, 2, 3) }), { exists: true, active: false }, "truncated");
  // a Buffer slice with a non-zero byteOffset reads the right bytes
  const buf = Buffer.concat([Buffer.alloc(7, 9), Buffer.from(activated(42n))]).subarray(7);
  assert.equal(featureState({ owner: FEATURE_PROGRAM_ID, data: buf }).activatedAt, 42n);
});

test("cutover: ready only with the feature active and every account Done", () => {
  const on = { exists: true, active: true, activatedAt: 1n };
  assert.equal(cutoverReadiness(on, []).ready, true);
  assert.equal(cutoverReadiness(on, ["Done", "Done"]).ready, true);
  for (const s of ["PendingOpen", "Open", "PendingClose", "Closed", "Forfeited"]) {
    const r = cutoverReadiness(on, ["Done", s]);
    assert.equal(r.ready, false, s);
    assert.equal(r.blocking, 1, s);
    assert.equal(r.counts[s], 1);
  }
  const off = cutoverReadiness({ exists: true, active: false }, ["Done"]);
  assert.equal(off.ready, false);
  assert.match(off.reasons[0], /SIMD-0388/);
  assert.match(cutoverReadiness({ exists: false, active: false }, []).reasons[0], /not found/);
  assert.throws(() => cutoverReadiness(on, ["Liquidated"]), /unknown ZkAccount status/);
});
