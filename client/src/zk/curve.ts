/**
 * The proof curve. Must equal zk/spec/curve.json (test/zk-curve.test.mjs checks): the circuits, the
 * proving keys and the on-chain verifier are all built for this curve, and Poseidon, commitments and
 * key derivation work in its scalar field, so changing it changes every commitment and key.
 */
export type ZkCurveName = "bn254" | "bls12381";

export interface ZkCurve {
  name: ZkCurveName;
  /** snarkjs / ffjavascript curve name. */
  snarkjs: "bn128" | "bls12381";
  /** Scalar field: the circuit field, where Poseidon and all secrets live. */
  r: bigint;
  /** Base field: proof point coordinates. */
  q: bigint;
  /** Bytes per base field element in proof encodings. */
  fqBytes: number;
}

export const ZK_CURVES: Readonly<Record<ZkCurveName, ZkCurve>> = {
  bn254: {
    name: "bn254",
    snarkjs: "bn128",
    r: 21888242871839275222246405745257275088548364400416034343698204186575808495617n,
    q: 21888242871839275222246405745257275088696311157297823662689037894645226208583n,
    fqBytes: 32,
  },
  bls12381: {
    name: "bls12381",
    snarkjs: "bls12381",
    r: 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n,
    q: 0x1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaabn,
    fqBytes: 48,
  },
};

export const ZK_CURVE: ZkCurve = ZK_CURVES.bls12381;
