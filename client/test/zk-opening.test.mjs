// The commitment salt and the opening built around it: fresh per open, rebuilt from the memo key, the account and the
// memo's nonce, and not derivable from the position secret.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as snarkjs from "snarkjs";
import * as client from "../dist/zk/index.js";
import {
  FIELD_P, deriveKeys, positionSecret, commitSalt, positionOpening, newOpening, recoverOpening, commitment, openMemo,
  openWitness, refreshWitness, settleWitness, prove, terminateProver, rangeAround, payout,
} from "../dist/zk/index.js";
import { sealMemo } from "../dist/zk/memo.js";
import * as zkIndex from "../dist/zk/index.js";
import { exitsBackupKey } from "../dist/zk/keys.js";
import { poseidonBls12381 } from "../dist/zk/poseidon-ref.js";

const fill = (n, v) => new Uint8Array(n).fill(v);
const be32 = (x) => Uint8Array.from(Buffer.from(x.toString(16).padStart(64, "0"), "hex"));
const toBig = (b) => BigInt("0x" + Buffer.from(b).toString("hex"));
const sig = (n) => Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + n) & 255);
const acct = () => Keypair.generate().publicKey;
const C = 99_000_000n;
// The page's size grid: C times a leverage in tenths, up to 100x, on both sides.
const GRID = [];
for (let k = 1n; k <= 1000n; k++) for (const side of [0, 1]) GRID.push({ side, N: (C * k) / 10n });
const PLAIN = { side: 1, N: (C * 37n) / 10n, tierIndex: 1, widthBps: 1500 };

/** The formula before domain tags: what a commitment and its salt were until this change. */
const untagged = (xs) => poseidonBls12381(0n, xs);
const oldSalt = (posSecret) => untagged([posSecret, 1n]);

/** Every side and size of the grid under every salt, or null. */
async function bruteForce(commit, posSecret, salts, stored) {
  for (const salt of salts) for (const { side, N } of GRID) {
    if ((await commit(posSecret, side, N, salt)) === stored) return { side, N };
  }
  return null;
}
/** What someone holding the position secret, the account and the on-chain bytes can try as a salt. */
const guesses = (posSecret, memo) => [oldSalt(posSecret), 0n, 1n, toBig(memo.slice(0, 24)), posSecret];

test("zk-opening: salt known answer", () => {
  const memo = new Uint8Array(64);
  memo.set(fill(24, 5));
  const salt = commitSalt(fill(32, 7), new PublicKey(fill(32, 9)), memo);
  assert.equal(salt, 0xc76757dc5d72b6bc740e99578d7985af24ced7e20f45ba438aca1e6c8ecadan);
  assert.ok(salt < 1n << 248n && salt < FIELD_P);
  assert.equal(commitSalt(fill(32, 7), new PublicKey(fill(32, 9)), fill(24, 5)), salt, "the nonce alone is enough");
  for (const n of [0, 23, 25, 63]) assert.throws(() => commitSalt(fill(32, 7), acct(), fill(n, 5)), /memo/);
});

test("zk-opening: nothing can still derive a salt from the position secret", () => {
  assert.equal(client.positionSecrets, undefined);
});

test("zk-opening: known position secret does not reveal side and size", async () => {
  const keys = await deriveKeys(sig(1)), account = acct();
  const o = await newOpening(keys, account, PLAIN);
  const posSecret = await positionSecret(keys.masterSecret, account);
  assert.equal(await bruteForce(commitment, posSecret, guesses(posSecret, o.memo), o.commitment), null);
  // Controls: the same search finds the answer under the old scheme, and under this one when given the salt.
  const oldCm = untagged([posSecret, BigInt(PLAIN.side), PLAIN.N, oldSalt(posSecret)]);
  const oldCommit = (p, side, N, salt) => untagged([p, BigInt(side), N, salt]);
  assert.deepEqual(await bruteForce(oldCommit, posSecret, guesses(posSecret, o.memo), oldCm), { side: PLAIN.side, N: PLAIN.N });
  assert.deepEqual(await bruteForce(commitment, posSecret, [o.salt], o.commitment), { side: PLAIN.side, N: PLAIN.N });
});

test("zk-opening: known master secret does not reveal side and size", async () => {
  const keys = await deriveKeys(sig(2)), account = acct();
  const o = await newOpening(keys, account, PLAIN);
  const posSecret = await positionSecret(keys.masterSecret, account);
  assert.equal(o.posSecret, posSecret, "the master secret gives the position secret");
  assert.equal(await bruteForce(commitment, posSecret, [...guesses(posSecret, o.memo), keys.masterSecret], o.commitment), null);
});

test("zk-opening: fresh salt per open", async () => {
  const keys = await deriveKeys(sig(3)), account = acct();
  const a = await newOpening(keys, account, PLAIN), b = await newOpening(keys, account, PLAIN);
  assert.equal(a.posSecret, b.posSecret);
  assert.notDeepEqual(a.memo.slice(0, 24), b.memo.slice(0, 24));
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.commitment, b.commitment);
});

test("zk-opening: an existing position's opening comes from the keys and its memo", async () => {
  const keys = await deriveKeys(sig(3)), account = acct();
  const o = await newOpening(keys, account, PLAIN);
  assert.equal(o.memo.length, 64);
  assert.deepEqual(openMemo(keys.memoKey, account, o.memo), PLAIN);
  assert.deepEqual(await positionOpening(keys, account, o.memo), { posSecret: o.posSecret, salt: o.salt });
  assert.equal(o.salt, commitSalt(keys.memoKey, account, o.memo));
  assert.equal(await commitment(o.posSecret, PLAIN.side, PLAIN.N, o.salt), o.commitment);
});

test("zk-opening: repeated nonce is harmless across accounts", async () => {
  const keys = await deriveKeys(sig(3)), x = acct(), y = acct(), nonce = fill(24, 5);
  const a = commitSalt(keys.memoKey, x, nonce), b = commitSalt(keys.memoKey, y, nonce);
  assert.notEqual(a, b);
  const cx = await commitment(await positionSecret(keys.masterSecret, x), PLAIN.side, PLAIN.N, a);
  const cy = await commitment(await positionSecret(keys.masterSecret, y), PLAIN.side, PLAIN.N, b);
  assert.notEqual(cx, cy);
  assert.notEqual(commitSalt(fill(32, 1), x, nonce), a, "another memo key, another salt");
});

test("zk-opening: newOpening refuses a memo that does not reopen", async () => {
  const keys = await deriveKeys(sig(4)), account = acct();
  const faults = {
    "flipped ciphertext": (k, a, p) => { const m = sealMemo(k, a, p); m[30] ^= 1; return m; },
    "wrong key": (_k, a, p) => sealMemo(fill(32, 1), a, p),
    "wrong account": (k, _a, p) => sealMemo(k, acct(), p),
    "wrong side": (k, a, p) => sealMemo(k, a, { ...p, side: 0 }),
    "wrong size": (k, a, p) => sealMemo(k, a, { ...p, N: p.N + 1n }),
    "wrong tier": (k, a, p) => sealMemo(k, a, { ...p, tierIndex: 0 }),
    "wrong width": (k, a, p) => sealMemo(k, a, { ...p, widthBps: 2500 }),
    "truncated": (k, a, p) => sealMemo(k, a, p).slice(0, 63),
  };
  for (const [name, seal] of Object.entries(faults)) {
    await assert.rejects(newOpening(keys, account, PLAIN, { seal }), /memo/i, name);
  }
  // A size the memo cannot hold (it keeps 64 bits) is caught by the same check.
  await assert.rejects(newOpening(keys, account, { ...PLAIN, N: (1n << 64n) + 5n }), /memo/i);
});

test("zk-opening: damaged memo text recovers from keys alone", async () => {
  const keys = await deriveKeys(sig(5)), account = acct();
  const o = await newOpening(keys, account, PLAIN);
  const damaged = Uint8Array.from(o.memo);
  damaged[24] ^= 0xff;
  damaged[63] ^= 1;
  assert.equal(openMemo(keys.memoKey, account, damaged), null);
  const got = await recoverOpening(keys, account, damaged.slice(0, 24), be32(o.commitment), GRID);
  assert.deepEqual(got, { side: PLAIN.side, N: PLAIN.N, posSecret: o.posSecret, salt: o.salt });
});

test("zk-opening: damaged nonce does not recover", async () => {
  const keys = await deriveKeys(sig(5)), account = acct();
  const o = await newOpening(keys, account, PLAIN);
  const nonce = o.memo.slice(0, 24);
  nonce[0] ^= 1;
  assert.equal(await recoverOpening(keys, account, nonce, be32(o.commitment), GRID), null);
});

test("zk-opening: keyring keys recover the same opening (current and previous key sets)", async () => {
  const current = await deriveKeys(sig(6)), previous = await deriveKeys(sig(7)), account = acct();
  const o = await newOpening(previous, account, PLAIN);
  const nonce = o.memo.slice(0, 24), cm = be32(o.commitment);
  assert.equal(await recoverOpening(current, account, nonce, cm, GRID), null);
  assert.equal((await recoverOpening(previous, account, nonce, cm, GRID)).salt, o.salt);
});

test("sealed-exits backup key comes from the memo key and the account, not the position secret", async () => {
  const keys = await deriveKeys(sig(8)), account = acct();
  const k = exitsBackupKey(keys.memoKey, account);
  assert.equal(k.length, 32);
  assert.deepEqual(exitsBackupKey(keys.memoKey, account), k);
  assert.notDeepEqual(exitsBackupKey(keys.memoKey, acct()), k);
  assert.notDeepEqual(exitsBackupKey(fill(32, 1), account), k);
  assert.notDeepEqual(k, keys.memoKey);
  // Not the salt's bytes: the two uses of the memo key are separated.
  assert.notEqual(toBig(k.slice(0, 31)), commitSalt(keys.memoKey, account, fill(24, 0)));
});

// ---- end to end: an opening made by the client is proved and verified against the committed keys ----------------------------------
const build = new URL("../../zk/build/", import.meta.url).pathname;
const noKeys = !existsSync(`${build}open_final.zkey`) && "zk/build (DEV proving keys) not present";
const files = (c) => ({ wasm: `${build}${c}_js/${c}.wasm`, zkey: `${build}${c}_final.zkey` });
const vk = (c) => JSON.parse(readFileSync(new URL(`../../zk/spec/vkeys/${c}_vkey.json`, import.meta.url)));
after(() => terminateProver());

test("open, refresh and settle of a new opening verify against the committed vkeys", { skip: noKeys }, async () => {
  const keys = await deriveKeys(sig(9)), account = acct(), owner = acct(), dest = acct();
  const plain = { side: 0, N: 200_000_000n, tierIndex: 1, widthBps: 1500 };
  const o = await newOpening(keys, account, plain);
  const E = 1n << 64n, band = rangeAround(E, 100), range = rangeAround(E, plain.widthBps);
  const base = { side: plain.side, N: plain.N, C, account, owner, paramsVersion: 1n };
  const check = async (circuit, w) => {
    assert.equal(w.commitment, o.commitment.toString(), circuit);
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(w, files(circuit).wasm, files(circuit).zkey);
    assert.equal(await snarkjs.groth16.verify(vk(circuit), publicSignals, proof), true, circuit);
    assert.equal(publicSignals[0], o.commitment.toString(), circuit);
    assert.equal((await prove(circuit, w, files(circuit))).a.length, 48);
  };
  await check("open", await openWitness({ ...base, posSecret: o.posSecret, salt: o.salt, seq: 0n, bandLo: band.lo, bandHi: band.hi,
    lo: range.lo, hi: range.hi, Fmax: 0n, maintBps: 1000n, maxLev: 5n, maxNotional: 1_000_000_000n }));
  // Later, on another device: the same keys and the on-chain memo give the opening back.
  const again = await positionOpening(await deriveKeys(sig(9)), account, o.memo);
  await check("refresh", await refreshWitness({ ...base, ...again, seq: 1n, E, Isnap: 0n, Inow: 0n, Fmax: 0n, lo: range.lo, hi: range.hi, maintBps: 1000n }));
  const M = (E * 11n) / 10n;
  const P = payout({ side: plain.side, N: plain.N, C, E, M, Iclose: 0n, Isnap: 0n, maxPayoutMult: 10n });
  await check("settle", await settleWitness({ ...base, ...again, seq: 2n, E, M, Isnap: 0n, Iclose: 0n, P, maxPayoutMult: 10n, dest }));
});

test("key sets of two sign-ins do not mix, and sets put together elsewhere still work", async () => {
  const a = await deriveKeys(new Uint8Array(64).fill(21)), b = await deriveKeys(new Uint8Array(64).fill(22));
  const account = Keypair.generate().publicKey, plain = { side: 0, N: 100_000_000n, tierIndex: 0, widthBps: 1500 };
  for (const mixed of [{ masterSecret: a.masterSecret, memoKey: b.memoKey }, { masterSecret: b.masterSecret, memoKey: a.memoKey }]) {
    await assert.rejects(newOpening(mixed, account, plain), /two different sign-ins/);
  }
  await newOpening(a, account, plain);
  await newOpening({ masterSecret: a.masterSecret, memoKey: a.memoKey }, account, plain);
  await newOpening({ masterSecret: a.masterSecret, memoKey: Uint8Array.from(b.memoKey) }, account, plain); // a copy carries no tag: keyring sets
  assert.equal("sealMemo" in zkIndex, false, "a new position's memo is sealed by newOpening");
});
