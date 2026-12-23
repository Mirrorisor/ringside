// Poseidon parameter generation, a port of the Poseidon authors' reference scripts
// (hadeshash: generate_parameters_grain.sage and calc_round_numbers.py), for x^5 S-boxes over a prime field.
// circomlib's BN254 parameters come from the same scripts; test/poseidon.test.mjs checks that this port
// reproduces them exactly, and that its BLS12-381 parameters give the authors' published test vectors.

const mod = (a, p) => ((a % p) + p) % p;
export function inv(a, p) {
  let [t, newT, r, newR] = [0n, 1n, p, mod(a, p)];
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r !== 1n) throw new Error('not invertible');
  return mod(t, p);
}

/** The Grain LFSR bit stream the reference scripts use, seeded by the instance (prime field, x^alpha S-box). */
export function* grainBits({ n, t, RF, RP }) {
  const bits = (v, w) => v.toString(2).padStart(w, '0').split('').map(Number);
  // field = 1 (prime field), sbox = 0 (x^alpha), then n, t, R_F, R_P, then thirty 1s: 80 bits.
  const s = [...bits(1, 2), ...bits(0, 4), ...bits(n, 12), ...bits(t, 12), ...bits(RF, 10), ...bits(RP, 10), ...Array(30).fill(1)];
  if (s.length !== 80) throw new Error('grain: bad init');
  const step = () => {
    const b = s[62] ^ s[51] ^ s[38] ^ s[23] ^ s[13] ^ s[0];
    s.shift();
    s.push(b);
    return b;
  };
  for (let i = 0; i < 160; i++) step();
  for (;;) {
    let b = step();
    while (b === 0) {
      step();
      b = step();
    }
    yield step();
  }
}

function takeInt(gen, n) {
  let x = 0n;
  for (let i = 0; i < n; i++) x = (x << 1n) | BigInt(gen.next().value);
  return x;
}

/**
 * Round constants (rejection-sampled below p) and a Cauchy MDS matrix, in the reference order.
 * The reference script also loops while its three MDS security algorithms reject a matrix; this port
 * takes the first matrix, and those algorithms are not ported (see zk/README.md).
 * test/poseidon.test.mjs checks the published constants and test vectors, that each matrix is invertible, that the
 * recorded result of minpolyCondition below (a sufficient condition only) is reproduced, and that
 * noShortSubspaceTrails below holds.
 */
export function grainParams({ p, t, RF, RP }) {
  const n = p.toString(2).length;
  const gen = grainBits({ n, t, RF, RP });
  const C = [];
  for (let i = 0; i < (RF + RP) * t; i++) {
    let x = takeInt(gen, n);
    while (x >= p) x = takeInt(gen, n);
    C.push(x);
  }
  for (;;) {
    let xs, ys;
    for (;;) {
      const list = Array.from({ length: 2 * t }, () => mod(takeInt(gen, n), p));
      if (new Set(list.map(String)).size === list.length) {
        xs = list.slice(0, t);
        ys = list.slice(t);
        break;
      }
    }
    let ok = true;
    const M = xs.map((x) => ys.map((y) => {
      const s = mod(x + y, p);
      if (s === 0n) ok = false;
      return s === 0n ? 0n : inv(s, p);
    }));
    if (ok) return { C, M };
  }
}

// ---- round numbers (calc_round_numbers.py, x^5, 128-bit security, security margin on) ----

function logBinomial2(n, k) {
  // log2(n choose k) for real n, k via lgamma
  const lg = (x) => lgamma(x + 1);
  return (lg(n) - lg(k) - lg(n - k)) / Math.LN2;
}
// Lanczos approximation, accurate to ~1e-13 for x > 0.
function lgamma(x) {
  const g = 7;
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x);
  x -= 1;
  let a = c[0];
  const tt = x + g + 0.5;
  for (let i = 1; i < g + 2; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(tt) - tt + Math.log(a);
}

/**
 * The reference security inequalities for x^alpha (alpha = 5) at M bits. `gb4` adds the 2023 Groebner-basis
 * bound (eprint 2023/537) that the reference script gained after circomlib's parameters were made.
 */
function secure({ n, t, RF, RP, alpha = 5, M = 128, gb4 }) {
  const log = (x, b) => Math.log(x) / Math.log(b);
  const logp = n; // the reference uses log(p, 2); for these primes it differs from n by < 1, see note below
  const RF1 = M <= (Math.floor(logp - (alpha - 1) / 2) * (t + 1)) ? 6 : 10;
  const RF2 = 1 + Math.ceil(log(2, alpha) * Math.min(M, n)) + Math.ceil(log(t, alpha)) - RP;
  const RF3 = log(2, alpha) * Math.min(M, logp) - RP;
  const RF4 = t - 1 + log(2, alpha) * Math.min(M / (t + 1), logp / 2) - RP;
  const RF5 = (t - 2 + M / (2 * log(alpha, 2)) - RP) / (t - 1);
  const RFmax = Math.max(...[RF1, RF2, RF3, RF4, RF5].map(Math.ceil));
  if (RF < RFmax) return false;
  if (!gb4) return true;
  const rt = Math.floor(t / 3);
  const over = (RF - 1) * t + RP + rt + rt * (RF / 2) + RP + alpha;
  const under = rt * (RF / 2) + RP + alpha;
  const cost = Math.ceil(2 * logBinomial2(over, under));
  return cost >= M;
}

/** (R_F, R_P) minimising S-boxes (R_F*t + R_P), with the reference +2 R_F and +7.5% R_P margins. */
export function roundNumbers({ n, t, gb4 = true }) {
  let best = null;
  for (let RP0 = 1; RP0 < 500; RP0++) {
    for (let RF0 = 4; RF0 < 100; RF0 += 2) {
      if (!secure({ n, t, RF: RF0, RP: RP0, gb4 })) continue;
      const RF = RF0 + 2;
      const RP = Math.ceil(RP0 * 1.075);
      const cost = RF * t + RP;
      if (!best || cost < best.cost || (cost === best.cost && RF < best.RF)) best = { RF, RP, cost };
    }
  }
  return { RF: best.RF, RP: best.RP };
}

/** circomlib's convention: R_P rounded up to a multiple of t. */
export const roundUpToMultiple = (x, t) => Math.ceil(x / t) * t;

// ---- MDS check: the reference script's minimal-polynomial condition ----
// If the minimal polynomial of M^i has full degree t and is irreducible for every i = 1..2t, M has no invariant
// subspace trails over any number of rounds (Grassi, Rechberger, Schofnegger 2020; check_minpoly_condition in the
// reference script). When this holds the reference's slower algorithms 1-3 are not needed.

// Polynomials are arrays of coefficients, lowest degree first, over F_p.
const trim = (a) => { const b = a.slice(); while (b.length > 1 && b[b.length - 1] === 0n) b.pop(); return b; };
const polySub = (a, b, p) => trim(Array.from({ length: Math.max(a.length, b.length) }, (_, i) => mod((a[i] ?? 0n) - (b[i] ?? 0n), p)));
function polyMulMod(a, b, f, p) {
  const out = Array(a.length + b.length - 1).fill(0n);
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) out[i + j] = mod(out[i + j] + a[i] * b[j], p);
  return polyRem(out, f, p);
}
function polyRem(a, f, p) {
  const r = trim(a);
  const d = f.length - 1;
  const lcInv = inv(f[d], p);
  while (r.length - 1 >= d && !(r.length === 1 && r[0] === 0n)) {
    const k = r.length - 1 - d;
    const c = mod(r[r.length - 1] * lcInv, p);
    for (let i = 0; i <= d; i++) r[i + k] = mod(r[i + k] - c * f[i], p);
    r.pop();
    while (r.length > 1 && r[r.length - 1] === 0n) r.pop();
  }
  return r.length ? r : [0n];
}
function polyGcd(a, b, p) {
  let [x, y] = [trim(a), trim(b)];
  while (!(y.length === 1 && y[0] === 0n)) [x, y] = [y, polyRem(x, y, p)];
  return x;
}
function polyPowXMod(e, f, p) { // x^e mod f
  let result = [1n];
  let base = polyRem([0n, 1n], f, p);
  while (e > 0n) {
    if (e & 1n) result = polyMulMod(result, base, f, p);
    base = polyMulMod(base, base, f, p);
    e >>= 1n;
  }
  return result;
}

/** Characteristic polynomial det(xI - A) (monic, lowest degree first), by Faddeev-LeVerrier over F_p. */
export function charPoly(A, p) {
  const n = A.length;
  const mul = (X, Y) => X.map((row) => Y[0].map((_, j) => row.reduce((s, x, k) => mod(s + x * Y[k][j], p), 0n)));
  const c = Array(n + 1).fill(0n);
  c[n] = 1n;
  let Mk = A.map((row) => row.map(() => 0n));
  for (let k = 1; k <= n; k++) {
    Mk = mul(A, Mk).map((row, i) => row.map((x, j) => (i === j ? mod(x + c[n - k + 1], p) : x)));
    const AM = mul(A, Mk);
    const tr = AM.reduce((s, row, i) => mod(s + row[i], p), 0n);
    c[n - k] = mod(-tr * inv(BigInt(k), p), p);
  }
  return c;
}

/** Rabin's irreducibility test over F_p for a monic polynomial of degree d <= 5. */
export function isIrreducible(f, p) {
  const d = f.length - 1;
  const primeDivisors = [2, 3, 5].filter((q) => d % q === 0);
  if (!polySub(polyPowXMod(p ** BigInt(d), f, p), [0n, 1n], p).every((x) => x === 0n)) return false;
  for (const q of primeDivisors) {
    const h = polySub(polyPowXMod(p ** BigInt(d / q), f, p), [0n, 1n], p);
    const g = polyGcd(f, h, p);
    if (g.length !== 1) return false;
  }
  return true;
}

/** check_minpoly_condition: char poly of M^i irreducible (hence minimal, full degree) for i = 1..2t. */
export function minpolyCondition(M, p) {
  const t = M.length;
  const mul = (X, Y) => X.map((row) => Y[0].map((_, j) => row.reduce((s, x, k) => mod(s + x * Y[k][j], p), 0n)));
  let Mi = M;
  for (let i = 1; i <= 2 * t; i++) {
    if (!isIrreducible(charPoly(Mi, p), p)) return false;
    Mi = mul(M, Mi);
  }
  return true;
}

// ---- MDS check: subspace trails through the single S-box ----

/** Rank over F_p of v, Av, A^2 v, ...: the dimension of the smallest A-invariant subspace holding v. */
export function krylovRank(A, v, p) {
  const basis = []; // [pivot, row], each row zero before its pivot and 1 at it
  let x = v.map((a) => mod(a, p));
  for (;;) {
    let r = x;
    for (const [k, row] of basis) if (r[k] !== 0n) { const c = r[k]; r = r.map((a, i) => mod(a - c * row[i], p)); }
    const k = r.findIndex((a) => a !== 0n);
    if (k < 0) return basis.length;
    const s = inv(r[k], p);
    basis.push([k, r.map((a) => mod(a * s, p))]);
    basis.sort((a, b) => a[0] - b[0]);
    x = A.map((row) => row.reduce((acc, m, j) => mod(acc + m * x[j], p), 0n));
  }
}

/**
 * A partial round's one S-box keeps a subspace V only if e0 is in V or V lies in {x0 = 0}. A trail of period r is such a
 * V with M^r V = V. There is none, other than the whole space and 0, when e0 generates the whole space under M^r
 * (nothing proper holds e0) and under its transpose (nothing non-zero stays in {x0 = 0}). Checked for r = 1..4t, the
 * periods the reference script's algorithm 3 covers. Stricter than needed, so false means "look", not "broken".
 */
export function noShortSubspaceTrails(M, p) {
  const t = M.length;
  const mul = (X, Y) => X.map((row) => Y[0].map((_, j) => row.reduce((s, x, k) => mod(s + x * Y[k][j], p), 0n)));
  const e0 = M.map((_, i) => (i === 0 ? 1n : 0n));
  let Mr = M;
  for (let r = 1; r <= 4 * t; r++) {
    const transpose = Mr.map((_, i) => Mr.map((row) => row[i]));
    if (krylovRank(Mr, e0, p) !== t || krylovRank(transpose, e0, p) !== t) return false;
    Mr = mul(M, Mr);
  }
  return true;
}
