// Poseidon as defined by its authors' reference (hadeshash poseidonperm_x5_*), x^5 S-boxes, R_F = 8 full rounds
// split 4 + 4 around the partial rounds, a Cauchy MDS matrix, and circomlib's sponge convention: state =
// [domain, inputs...], output state[0], where the domain tag fills the capacity element (spec/domains.mjs). With
// domain 0 and circomlib's BN254 parameters this equals circomlib's Poseidon; with the
// BLS12-381 parameters in poseidon-bls12381.json it is the Poseidon used on BLS12-381 (scripts/make-poseidon.mjs).

const toBig = (x) => (typeof x === 'bigint' ? x : BigInt(x));

/** Parse a parameter file ({p, RF, instances: {t: {RP, C, M}}}) into BigInt form, cached per object. */
const cache = new WeakMap();
export function loadParams(json) {
  if (cache.has(json)) return cache.get(json);
  const out = { p: toBig(json.p), RF: json.RF, instances: {} };
  for (const [t, inst] of Object.entries(json.instances)) {
    out.instances[t] = { RP: inst.RP, C: inst.C.map(toBig), M: inst.M.map((row) => row.map(toBig)) };
  }
  cache.set(json, out);
  return out;
}

/** The Poseidon permutation on a full state (length t). */
export function permute(state, params) {
  const { p, RF } = params;
  const t = state.length;
  const inst = params.instances[t];
  if (!inst) throw new Error(`poseidon: no parameters for width ${t}`);
  const { RP, C, M } = inst;
  const pow5 = (x) => { const x2 = (x * x) % p; return (((x2 * x2) % p) * x) % p; };
  let s = state.map((x) => ((toBig(x) % p) + p) % p);
  for (let r = 0; r < RF + RP; r++) {
    s = s.map((a, i) => (a + C[r * t + i]) % p);
    if (r < RF / 2 || r >= RF / 2 + RP) s = s.map(pow5);
    else s[0] = pow5(s[0]);
    s = M.map((row) => row.reduce((acc, m, j) => (acc + m * s[j]) % p, 0n));
  }
  return s;
}

/** Poseidon hash of 1..(maxT - 1) field elements: permute([domain, ...inputs])[0]. All must already be < p. */
export function hash(inputs, params, domain) {
  if (typeof domain !== 'bigint' || domain < 0n || domain >= params.p) throw new Error('poseidon: domain must be a field element (bigint)');
  for (const x of inputs) {
    const v = toBig(x);
    if (v < 0n || v >= params.p) throw new Error('poseidon: input is not a field element');
  }
  return permute([domain, ...inputs.map(toBig)], params)[0];
}
