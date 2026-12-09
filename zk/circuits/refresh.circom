pragma circom 2.1.0;

include "lib/common.circom";

// Proves a hidden position (side, N) stays healthy at both ends of the range [lo, hi]
// after funding accrued since the snapshot (Inow - Isnap) plus Fmax headroom, and matches `commitment`.
// Public signal order is the declaration order below; the program encodes them identically.
template Refresh() {
    signal input commitment;
    signal input C;
    signal input E;
    signal input Isnap;
    signal input Inow;
    signal input Fmax;
    signal input lo;
    signal input hi;
    signal input maintBps;
    signal input accountHi;
    signal input accountLo;
    signal input ownerHi;
    signal input ownerLo;
    signal input seq;
    signal input paramsVersion;

    signal input ownerSecret;
    signal input side;
    signal input N;
    signal input salt;

    // commitment
    component cm = Commit();
    cm.ownerSecret <== ownerSecret;
    cm.side <== side;
    cm.N <== N;
    cm.salt <== salt;
    cm.c === commitment;

    // bounds
    component bS = Bool();    bS.x <== side;
    component bN = Bits(48);  bN.x <== N;
    component bC = Bits(48);  bC.x <== C;
    component nz = IsZero(); nz.in <== N; nz.out === 0;

    // lo <= hi (both range-checked < 2^96 inside GeqBig)
    component rng = GeqBig(96);
    rng.a <== hi;
    rng.b <== lo;

    // Inow >= Isnap, both range-checked < 2^80, so dI is a true non-negative value
    component mono = GeqBig(80);
    mono.a <== Inow;
    mono.b <== Isnap;
    signal dI <== Inow - Isnap;

    component h[2];
    for (var i = 0; i < 2; i++) {
        h[i] = HealthAt();
        h[i].side <== side;
        h[i].N <== N;
        h[i].C <== C;
        h[i].E <== E;
        h[i].dI <== dI;
        h[i].Fmax <== Fmax;
        h[i].maintBps <== maintBps;
    }
    h[0].m <== lo;
    h[1].m <== hi;

    component bind = Bind(6);
    bind.in[0] <== accountHi;
    bind.in[1] <== accountLo;
    bind.in[2] <== ownerHi;
    bind.in[3] <== ownerLo;
    bind.in[4] <== seq;
    bind.in[5] <== paramsVersion;
}

component main {public [commitment, C, E, Isnap, Inow, Fmax, lo, hi, maintBps,
    accountHi, accountLo, ownerHi, ownerLo, seq, paramsVersion]} = Refresh();
