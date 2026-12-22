import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers/tester.mjs';
import { commitment, healthyAt } from '../spec/math.mjs';

const rnd = (bits) => {
  let x = 0n;
  for (let i = 0; i < bits; i += 16) x = (x << 16n) | BigInt(Math.floor(Math.random() * 65536));
  return x & ((1n << BigInt(bits)) - 1n);
};
const fails = async (c, input) => {
  await assert.rejects(async () => { const w = await c.calculateWitness(input, true); await c.checkConstraints(w); });
};
const passes = async (c, input) => {
  const w = await c.calculateWitness(input, true);
  await c.checkConstraints(w);
  return w;
};

test('Commit matches spec.commitment', async () => {
  const c = await load('t_Commit.circom');
  for (let i = 0; i < 3; i++) {
    const t = { ownerSecret: rnd(250), side: BigInt(i % 2), N: 1n + rnd(40), salt: rnd(250) };
    const w = await passes(c, t);
    assert.equal(w[1], commitment(t));
  }
});

test('Commit matches the known answer for the commitment domain', async () => {
  const c = await load('t_Commit.circom');
  const w = await passes(c, { ownerSecret: 1n, side: 0n, N: 3n, salt: 4n });
  assert.equal(w[1], 0x153e01ac3c8ebf08660b9bd9572e94ba1141aaffdd0240a714ba60265960a48bn);
});

const base = { side: 0n, N: 1000n, C: 100n, E: 100n, m: 100n, dI: 0n, Fmax: 0n, maintBps: 1000n };
test('HealthAt accepts the boundary case and rejects one-less', async () => {
  const c = await load('t_HealthAt.circom');
  await passes(c, base);
  await fails(c, { ...base, C: 99n });
});
test('HealthAt rejects N = 2^48 (Bits) and N = 0', async () => {
  const c = await load('t_HealthAt.circom');
  await fails(c, { ...base, N: 1n << 48n, C: (1n << 48n) - 1n });
  await fails(c, { ...base, N: 0n });
});
test('HealthAt rejects out-of-range E, m, dI, Fmax, maint, side', async () => {
  const c = await load('t_HealthAt.circom');
  await fails(c, { ...base, E: 1n << 96n });
  await fails(c, { ...base, m: 1n << 96n });
  await fails(c, { ...base, E: 0n });
  await fails(c, { ...base, m: 0n });
  await fails(c, { ...base, dI: 1n << 80n });
  await fails(c, { ...base, Fmax: 1n << 80n });
  await fails(c, { ...base, maintBps: 1n << 14n });
  await fails(c, { ...base, side: 2n });
});
test('HealthAt extremes do not wrap into a bogus pass', async () => {
  const c = await load('t_HealthAt.circom');
  const big = (1n << 96n) - 1n;
  // E = 1, m = 2^96-1, long, tiny collateral: truly unhealthy for any side
  await fails(c, { ...base, N: (1n << 48n) - 1n, C: 1n, E: 1n, m: big, side: 1n });
  // max values that are truly healthy must still be satisfiable if spec agrees
  const p = { side: 0n, N: 1n, C: (1n << 48n) - 1n, E: big, m: big, dI: (1n << 80n) - 1n, Fmax: (1n << 80n) - 1n, maintBps: (1n << 14n) - 1n };
  const ok = healthyAt({ ...p, Inow: p.dI, Isnap: 0n });
  if (ok) await passes(c, p); else await fails(c, p);
});
test('HealthAt matches spec.healthyAt on random inputs (both sides)', async () => {
  const c = await load('t_HealthAt.circom');
  let acc = 0, rej = 0;
  for (let i = 0; i < 60; i++) {
    const E = 1n + rnd(20), N = 1n + rnd(30);
    const p = {
      side: BigInt(i % 2), N, C: rnd(28), E, m: Math.random() < 0.5 ? E + rnd(18) : 1n + rnd(20),
      dI: rnd(30), Fmax: rnd(30), maintBps: rnd(11),
    };
    const expect = healthyAt({ ...p, Inow: p.dI, Isnap: 0n });
    if (expect) { await passes(c, p); acc++; } else { await fails(c, p); rej++; }
  }
  assert.ok(acc > 5 && rej > 5, `weak mix acc=${acc} rej=${rej}`);
});
test('HealthAt exact boundary for short and with funding', async () => {
  const c = await load('t_HealthAt.circom');
  // short, m = E, no funding: needs C*F*E*B >= N*m*maint*F -> same boundary
  await passes(c, { ...base, side: 1n });
  await fails(c, { ...base, side: 1n, C: 99n });
  // funding: owed = N*(dI+Fmax)/1e12 = 1000*1e12/1e12 = 1000 ... C=100+ needs more
  const p = { ...base, dI: 5n * 10n ** 9n, Fmax: 5n * 10n ** 9n }; // owed = 10
  await passes(c, { ...p, C: 110n });
  await fails(c, { ...p, C: 109n });
});

test('GeqBig(200) rejects a < b', async () => {
  const c = await load('t_GeqBig200.circom');
  await passes(c, { a: 5n, b: 5n });
  await passes(c, { a: (1n << 200n) - 1n, b: 0n });
  await fails(c, { a: 4n, b: 5n });
  await fails(c, { a: 1n << 200n, b: 0n });
});
test('Bool rejects 2', async () => {
  const c = await load('t_Bool.circom');
  await passes(c, { x: 0n });
  await passes(c, { x: 1n });
  await fails(c, { x: 2n });
});
test('Bits(48) rejects 2^48', async () => {
  const c = await load('t_Bits48.circom');
  await passes(c, { x: (1n << 48n) - 1n });
  await fails(c, { x: 1n << 48n });
});
test('Bind adds constraints for k inputs', async () => {
  const c = await load('t_Bind3.circom');
  await passes(c, { in: [1n, 2n, 3n] });
});
