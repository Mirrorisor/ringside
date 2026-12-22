// The reference Poseidon permutation (x^5, R_F = 8 split 4 + 4, full MDS each round) and circomlib's sponge
// convention (state = [domain, inputs...], output state[0]; the domain tags are in domains.ts). Mirrors
// zk/spec/poseidon-ref.mjs; used on BLS12-381.
import { POSEIDON_BLS12381 } from "./poseidon-bls12381.js";

interface Instance { RP: number; C: bigint[]; M: bigint[][] }
interface Params { p: bigint; RF: number; instances: Record<number, Instance> }

let bls: Params | null = null;
function blsParams(): Params {
  if (bls) return bls;
  const instances: Record<number, Instance> = {};
  for (const [t, inst] of Object.entries(POSEIDON_BLS12381.instances)) {
    instances[Number(t)] = { RP: inst.RP, C: inst.C.map((x) => BigInt(x)), M: inst.M.map((row) => row.map((x) => BigInt(x))) };
  }
  bls = { p: BigInt(POSEIDON_BLS12381.p), RF: POSEIDON_BLS12381.RF, instances };
  return bls;
}

function permute(state: bigint[], params: Params): bigint[] {
  const { p, RF } = params;
  const t = state.length;
  const inst = params.instances[t];
  if (!inst) throw new Error(`poseidon: no parameters for width ${t}`);
  const { RP, C, M } = inst;
  const pow5 = (x: bigint) => { const x2 = (x * x) % p; return (((x2 * x2) % p) * x) % p; };
  let s = state.slice();
  for (let r = 0; r < RF + RP; r++) {
    s = s.map((a, i) => (a + C[r * t + i]) % p);
    if (r < RF / 2 || r >= RF / 2 + RP) s = s.map(pow5);
    else s[0] = pow5(s[0]);
    const prev = s;
    s = M.map((row) => row.reduce((acc, m, j) => (acc + m * prev[j]) % p, 0n));
  }
  return s;
}

/** Poseidon over the BLS12-381 scalar field, 1 to 4 inputs. The domain tag and the inputs are already below the field order. */
export function poseidonBls12381(domain: bigint, inputs: bigint[]): bigint {
  const params = blsParams();
  if (domain < 0n || domain >= params.p) throw new Error("poseidon: domain is not a field element");
  for (const x of inputs) if (x < 0n || x >= params.p) throw new Error("poseidon: input is not a field element");
  return permute([domain, ...inputs], params)[0];
}
