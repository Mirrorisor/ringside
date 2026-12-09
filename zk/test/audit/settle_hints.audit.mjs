// AUDIT PoC harness: settle.circom with its two `<--` hints (neg, q) replaced by attacker-chosen
// private inputs (negH, qH). The R1CS is the production one plus two unconstrained inputs, so any
// (hint, P) the harness accepts is a valid malicious witness for production settle.
// Run: cd zk && node --test test/audit/settle_hints.audit.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { load, FIELD } from '../helpers/tester.mjs';
import { commitment, payout } from '../../spec/math.mjs';

const F = 10n ** 12n;
const Q = 1n << 64n;
let seed = 0x1234567n;
const rnd = (b) => { const bits = BigInt(b); // xorshift-ish deterministic bigint
  let r = 0n;
  for (let i = 0n; i < bits; i += 31n) { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); r = (r << 31n) | (seed >> 33n); }
  return r & ((1n << bits) - 1n);
};
const pick = (a) => a[Number(rnd(16)) % a.length];
const edge = (k) => [1n, 2n, (1n << k) - 1n, (1n << (k - 1n)), rnd(k) | 1n, rnd(k) | 1n];

function caseGen() {
  const side = rnd(1);
  const N = pick(edge(48n));
  const C = pick([0n, 1n, ...edge(48n)]);
  const E = pick([...edge(96n), Q]);
  const M = pick([...edge(96n), E, E + 1n, E > 1n ? E - 1n : 1n, Q * 3n]);
  const Isnap = pick([0n, 1n, rnd(80n)]);
  const Iclose = Isnap + pick([0n, 1n, rnd(40n), ((1n << 80n) - 1n - Isnap)]);
  const maxPayoutMult = pick([0n, 1n, 5n, (1n << 16n) - 1n]);
  const p = { ownerSecret: rnd(250n), side, N, salt: rnd(250n), C, E, M, Isnap, Iclose: Iclose >= (1n << 80n) ? (1n << 80n) - 1n : Iclose,
    maxPayoutMult, accountHi: 1n, accountLo: 2n, ownerHi: 3n, ownerLo: 4n, destHi: 5n, destLo: 6n, seq: 7n, paramsVersion: 8n };
  p.commitment = commitment(p);
  return p;
}

test('settle: no attacker-chosen (neg, q) hint yields a payout other than spec.payout', async () => {
  const c = await load('../audit/settle_hints.circom');
  let tried = 0, accepted = 0;
  const bad = [];
  for (let i = 0; i < 120; i++) {
    const p = caseGen();
    const P0 = payout(p);
    const D = p.E * F;
    const q0 = P0;
    const cap = p.C * p.maxPayoutMult;
    const qs = [0n, q0, q0 + 1n, q0 > 0n ? q0 - 1n : 0n, cap, cap > 0n ? cap - 1n : 0n, cap + 1n, (1n << 64n) - 1n, FIELD - 1n, FIELD - q0];
    for (const negH of [0n, 1n, 2n, FIELD - 1n]) {
      for (const qH of qs) {
        for (const P of new Set([P0, qH < Q ? qH : 0n, cap < Q ? cap : 0n, P0 + 1n])) {
          tried++;
          try {
            const w = await c.calculateWitness({ ...p, P, negH, qH }, true);
            await c.checkConstraints(w);
            accepted++;
            if (P !== P0) bad.push({ i, side: p.side, N: p.N, C: p.C, E: p.E, M: p.M, negH, qH, P, P0 });
          } catch { /* rejected */ }
        }
      }
    }
  }
  console.log(`settle hint fuzz: tried=${tried} accepted=${accepted} forged=${bad.length}`);
  assert.deepEqual(bad, [], 'forged payouts found');
  assert.ok(accepted > 0);
});
