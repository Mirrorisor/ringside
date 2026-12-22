// Documented behaviour (audit L-1, L-2): the commitment binds only (ownerSecret, side, N, salt), under the commitment
// domain. Proofs are bound to one account by their public inputs, not by the commitment.
// 1. One commitment is accepted by open with different collateral C and for different accounts/owners/seq.
// 2. The design's reveal tuple (side, size, entry, salt) cannot recompute the commitment without ownerSecret,
//    and the entry is not committed at all.
// 3. Accrual model of state.rs accrue_funding/fmax: index growth inside one range lifetime can exceed Fmax by 1.
// Run: cd zk && node --test test/audit/commitment.audit.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from '../helpers/tester.mjs';
import { commitment } from '../../spec/math.mjs';

const Q = 1n << 64n;
const ok = async (c, input) => { await c.checkConstraints(await c.calculateWitness(input, true)); };

test('by design: one commitment opens under different C, account, owner (C/entry/seq/account not committed)', async () => {
  const c = await load('../../circuits/open.circom');
  const pos = { ownerSecret: 12345n, side: 0n, N: 3_000_000n, salt: 777n };
  const cm = commitment(pos);
  const common = { ...pos, commitment: cm, bandLo: Q * 99n / 100n, bandHi: Q * 101n / 100n, lo: Q * 92n / 100n, hi: Q * 108n / 100n,
    Fmax: 10n ** 9n, maintBps: 500n, maxLev: 10n, maxNotional: 10n ** 10n, seq: 0n, paramsVersion: 1n };
  await ok(c, { ...common, C: 1_000_000n, accountHi: 1n, accountLo: 2n, ownerHi: 3n, ownerLo: 4n });
  await ok(c, { ...common, C: 9_000_000n, accountHi: 11n, accountLo: 12n, ownerHi: 13n, ownerLo: 14n });
  console.log('one commitment, two accounts, two collaterals: both accepted');
});

test('reveal tuple (side, size, entry, salt) does not determine the commitment', () => {
  const pos = { ownerSecret: 12345n, side: 0n, N: 3_000_000n, salt: 777n };
  const withoutSecret = commitment({ ...pos, ownerSecret: 0n });
  assert.notEqual(commitment(pos), withoutSecret);
  console.log('verification of a reveal requires publishing ownerSecret');
});

test('funding accrual model: growth within one lifetime can be Fmax + 1', () => {
  // mirrors state.rs accrue_funding (delta = rate*dt/3600, last_ts not advanced when delta == 0) and fmax()
  const rate = 1n, lifetime = 7199n;
  const fmax = rate * lifetime / 3600n; // 1
  let index = 0n, last = 0n;
  const accrue = (now) => { const d = rate * (now - last) / 3600n; if (d === 0n) return; index += d; last = now; };
  accrue(3599n);            // fill at t0 = 3599: delta 0, last stays 0
  const snap = index;       // funding_snapshot
  accrue(3599n + lifetime); // at expiry
  console.log(`fmax=${fmax} growth=${index - snap}`);
  assert.equal(index - snap, fmax + 1n);
});
