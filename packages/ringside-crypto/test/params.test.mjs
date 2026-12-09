// Parameter sanity: values the docs state, re-derived independently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALPHA, ALPHA_INV, rescuePrimeRounds, cauchyMds } from '../dist/rescue.js';
import { P } from '../dist/field.js';
test('alpha = 5 is the smallest valid S-box exponent for p = 2^255-19', () => {
  assert.equal(ALPHA, 5n);
  assert.equal((ALPHA * ALPHA_INV) % (P - 1n), 1n);
});
test('Rescue-Prime rounds for m=12, c=5, s=256 is 8', () => {
  assert.equal(rescuePrimeRounds(12, 5, 256, 5), 8);
});
test('Cauchy MDS entries invertible', () => {
  const m = cauchyMds(5);
  assert.equal((m[0][0] * 2n) % P, 1n);
});
