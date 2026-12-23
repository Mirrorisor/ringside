// Poseidon, written the way its authors' reference describes it: x^5 S-boxes, 4 full rounds, R_P partial
// rounds, 4 full rounds, the full MDS matrix in every round, state = [domain, inputs...], out = state[0].
// `domain` fills the capacity element and separates one use of the hash from another: production uses take a
// DOMAIN_*() constant from domains.circom; 0 is for the reference vectors and the verifier test sample.
// The constants come from functions POSEIDON_REF_RP(t), POSEIDON_REF_C(t), POSEIDON_REF_M(t), which the
// including file provides (poseidon_constants_bls12381.circom for Ringside). Not circomlib's optimised form,
// so it costs 3 constraints per S-box: 3 * (8t + R_P) in all, 300 for 4 inputs.
pragma circom 2.0.0;

template PoseidonRef(nInputs, domain) {
    signal input inputs[nInputs];
    signal output out;

    var t = nInputs + 1;
    var RF = 8;
    var RP = POSEIDON_REF_RP(t);
    var C[(RF + RP) * t] = POSEIDON_REF_C(t);
    var M[t][t] = POSEIDON_REF_M(t);
    var nS = RF * t + RP;

    signal x2[nS];
    signal x4[nS];
    signal x5[nS];

    var state[t];
    state[0] = domain;
    for (var i = 0; i < nInputs; i++) state[i + 1] = inputs[i];

    var k = 0;
    var next[t];
    for (var r = 0; r < RF + RP; r++) {
        for (var i = 0; i < t; i++) state[i] = state[i] + C[r * t + i];
        var full = (r < RF \ 2) || (r >= RF \ 2 + RP);
        for (var i = 0; i < t; i++) {
            if (full || i == 0) {
                x2[k] <== state[i] * state[i];
                x4[k] <== x2[k] * x2[k];
                x5[k] <== x4[k] * state[i];
                state[i] = x5[k];
                k++;
            }
        }
        for (var i = 0; i < t; i++) {
            next[i] = 0;
            for (var j = 0; j < t; j++) next[i] += M[i][j] * state[j];
        }
        for (var i = 0; i < t; i++) state[i] = next[i];
    }
    out <== state[0];
}
