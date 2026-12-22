pragma circom 2.1.0;
include "../../circuits/lib/poseidon_ref.circom";
include "../../circuits/lib/poseidon_constants_bls12381.circom";

// The sample circuit behind tests/fixtures/zk-bls12381/sample.json, the on-chain verifier's test proof:
// public h = Poseidon(x, y), k = x * y, z (unused, so a public input that is often 0 is covered).
template BlsSample() {
    signal input h;
    signal input k;
    signal input z;
    signal input x;
    signal input y;
    component p = PoseidonRef(2, 0);
    p.inputs[0] <== x;
    p.inputs[1] <== y;
    h === p.out;
    k === x * y;
    signal zz <== z * z;
}
component main {public [h, k, z]} = BlsSample();
