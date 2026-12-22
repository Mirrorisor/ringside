pragma circom 2.1.0;

include "poseidon_ref.circom";
include "poseidon_constants_bls12381.circom";
include "domains.circom";
include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/comparators.circom";

// Position commitment c = Poseidon(ownerSecret, side, N, salt) in the commitment domain, the reference Poseidon over
// BLS12-381's scalar field (poseidon_ref.circom; spec/poseidon.mjs computes the same value).
template Commit() {
    signal input ownerSecret;
    signal input side;
    signal input N;
    signal input salt;
    signal output c;
    component h = PoseidonRef(4, DOMAIN_COMMIT());
    h.inputs[0] <== ownerSecret;
    h.inputs[1] <== side;
    h.inputs[2] <== N;
    h.inputs[3] <== salt;
    c <== h.out;
}

// Asserts x < 2^n.
template Bits(n) {
    signal input x;
    component b = Num2Bits(n);
    b.in <== x;
}

// Asserts x in {0,1}.
template Bool() {
    signal input x;
    x * (x - 1) === 0;
}

// Asserts a >= b, for a, b < 2^n (n <= 252). Both are range-checked.
template GeqBig(n) {
    assert(n <= 252);
    signal input a;
    signal input b;
    component ra = Num2Bits(n);
    component rb = Num2Bits(n);
    ra.in <== a;
    rb.in <== b;
    component lt = LessThan(n);
    lt.in[0] <== a;
    lt.in[1] <== b;
    lt.out === 0;
}

// Asserts the Global health inequality at mark m (dI = Inow - Isnap >= 0, passed in):
//   (C*1e12 - N*(dI+Fmax))*E*1e4 +/- N*(m-E)*1e4*1e12 >= N*m*maintBps*1e12
// Rearranged so both sides are sums of non-negative terms (no hidden subtraction):
//   long  (side 0): C*F*E*B + N*m*B*F        >= N*(dI+Fmax)*E*B + N*E*B*F + N*m*maint*F
//   short (side 1): C*F*E*B + N*E*B*F        >= N*(dI+Fmax)*E*B + N*m*B*F + N*m*maint*F
// Bounds: side bool; 1<=N<2^48; C<2^48; 1<=E,m<2^96; dI,Fmax<2^80; maintBps<2^14.
// Max side: 2^48*2^81*2^96*2^14 = 2^239, plus two 2^198 terms, < 2^240.
template HealthAt() {
    signal input side;
    signal input N;
    signal input C;
    signal input E;
    signal input m;
    signal input dI;
    signal input Fmax;
    signal input maintBps;

    var F = 1000000000000; // FUNDING_SCALE 1e12
    var B = 10000;

    component cs = Bool();   cs.x <== side;
    component cN = Bits(48); cN.x <== N;
    component cC = Bits(48); cC.x <== C;
    component cE = Bits(96); cE.x <== E;
    component cm = Bits(96); cm.x <== m;
    component cd = Bits(80); cd.x <== dI;
    component cf = Bits(80); cf.x <== Fmax;
    component cb = Bits(14); cb.x <== maintBps;

    // N >= 1, E >= 1, m >= 1
    component nz = IsZero(); nz.in <== N; nz.out === 0;
    component ez = IsZero(); ez.in <== E; ez.out === 0;
    component mz = IsZero(); mz.in <== m; mz.out === 0;

    signal Nm <== N * m;
    signal NE <== N * E;
    // select: long adds N*m on the left and N*E on the right; short swaps them.
    // The selected value is exactly one of two non-negative terms, never a wrapped difference.
    signal lsel <== Nm + side * (NE - Nm);
    signal rsel <== NE + side * (Nm - NE);

    signal CE <== C * E;
    signal fund <== N * (dI + Fmax);
    signal fundE <== fund * E;
    signal Nmm <== Nm * maintBps;

    signal lhs <== CE * (F * B) + lsel * (B * F);
    signal rhs <== fundE * B + rsel * (B * F) + Nmm * F;

    component geq = GeqBig(240);
    geq.a <== lhs;
    geq.b <== rhs;
}

// Binds k public signals into the proof so unused public inputs cannot be malleated.
template Bind(k) {
    signal input in[k];
    signal sq[k];
    for (var i = 0; i < k; i++) {
        sq[i] <== in[i] * in[i];
    }
}
