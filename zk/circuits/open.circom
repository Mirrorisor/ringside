pragma circom 2.1.0;

include "lib/common.circom";

// Proves a hidden position (side, N) opens healthily at every corner of the
// (entry band) x (range) box, within leverage and notional caps, and matches `commitment`.
// Public signal order is the declaration order below; the program encodes them identically.
template Open() {
    signal input commitment;
    signal input C;
    signal input bandLo;
    signal input bandHi;
    signal input lo;
    signal input hi;
    signal input Fmax;
    signal input maintBps;
    signal input maxLev;
    signal input maxNotional;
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

    // bounds (HealthAt re-checks side, N, C, E, m, Fmax, maintBps; Fmax/maintBps/C also here for clarity)
    component bS = Bool();    bS.x <== side;
    component bN = Bits(48);  bN.x <== N;
    component bC = Bits(48);  bC.x <== C;
    component bM = Bits(48);  bM.x <== maxNotional;
    component bL = Bits(7);   bL.x <== maxLev;
    component levLe = LessThan(7);
    levLe.in[0] <== maxLev;
    levLe.in[1] <== 101;
    levLe.out === 1;

    // N >= 1
    component nz = IsZero(); nz.in <== N; nz.out === 0;

    // N <= C * maxLev  (C*maxLev < 2^55, both sides range-checked)
    signal cap <== C * maxLev;
    component capOk = GeqBig(56);
    capOk.a <== cap;
    capOk.b <== N;

    // N <= maxNotional
    component notOk = GeqBig(48);
    notOk.a <== maxNotional;
    notOk.b <== N;

    // health at the four (entry, mark) corners, dI = 0
    component h[4];
    for (var i = 0; i < 4; i++) {
        h[i] = HealthAt();
        h[i].side <== side;
        h[i].N <== N;
        h[i].C <== C;
        h[i].dI <== 0;
        h[i].Fmax <== Fmax;
        h[i].maintBps <== maintBps;
    }
    h[0].E <== bandLo; h[0].m <== lo;
    h[1].E <== bandLo; h[1].m <== hi;
    h[2].E <== bandHi; h[2].m <== lo;
    h[3].E <== bandHi; h[3].m <== hi;

    component bind = Bind(6);
    bind.in[0] <== accountHi;
    bind.in[1] <== accountLo;
    bind.in[2] <== ownerHi;
    bind.in[3] <== ownerLo;
    bind.in[4] <== seq;
    bind.in[5] <== paramsVersion;
}

component main {public [commitment, C, bandLo, bandHi, lo, hi, Fmax, maintBps, maxLev, maxNotional,
    accountHi, accountLo, ownerHi, ownerLo, seq, paramsVersion]} = Open();
