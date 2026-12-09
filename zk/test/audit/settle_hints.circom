pragma circom 2.1.0;

include "../../circuits/lib/common.circom";

// Proves P = min(floor(max(0, num) / (E*1e12)), C*maxPayoutMult) exactly, where
//   num = (C*1e12 - N*(Iclose-Isnap))*E +/- N*(M-E)*1e12     (+ long, - short)
// for the hidden position (side, N) matching `commitment`. Mirrors spec.payout.
// Public signal order is the declaration order of the public list below.
//
// Bounds: side bool; 1<=N<2^48; C<2^48; 1<=E,M<2^96; Isnap,Iclose<2^80, Iclose>=Isnap;
// maxPayoutMult<2^16; P<2^64. F=1e12<2^40.
// num = Vpos - Vneg, both sums of non-negative terms (no hidden subtraction):
//   long : Vpos = C*F*E + N*M*F ; Vneg = N*dI*E + N*E*F
//   short: Vpos = C*F*E + N*E*F ; Vneg = N*dI*E + N*M*F
// Widths: C*F*E < 2^184, N*M*F < 2^184, N*E*F < 2^184, N*dI*E < 2^224
//   => Vpos < 2^185, Vneg < 2^225; all comparisons use 226 bits (<= 252, no wrap).
// cap = C*maxPayoutMult < 2^64; D = E*F < 2^136; cap*D < 2^200; q*D < 2^200 when q < cap.
// Witness bit neg: neg=1 requires Vneg >= Vpos (so num <= 0, P = 0);
//   neg=0 requires Vpos >= Vneg. diff = |Vpos - Vneg| is the true value, zeroed if neg.
// capHit = (diff >= cap*D) is derived (not a witness); then P = cap, otherwise
//   P = q with q*D <= diff < (q+1)*D (remainder r = diff - q*D, 0 <= r < D).
// The floor equation is only ever evaluated with q < cap < 2^64, so q*D cannot wrap.
template Settle() {
    signal input commitment;
    signal input C;
    signal input E;
    signal input M;
    signal input Isnap;
    signal input Iclose;
    signal input P;
    signal input maxPayoutMult;
    signal input accountHi;
    signal input accountLo;
    signal input ownerHi;
    signal input ownerLo;
    signal input destHi;
    signal input destLo;
    signal input seq;
    signal input paramsVersion;

    signal input ownerSecret;
    signal input side;
    signal input N;
    signal input salt;
    signal input negH; // AUDIT: attacker-chosen hint
    signal input qH;   // AUDIT: attacker-chosen hint

    var F = 1000000000000;

    component cm = Commit();
    cm.ownerSecret <== ownerSecret;
    cm.side <== side;
    cm.N <== N;
    cm.salt <== salt;
    cm.c === commitment;

    component bS = Bool();    bS.x <== side;
    component bN = Bits(48);  bN.x <== N;
    component bC = Bits(48);  bC.x <== C;
    component bE = Bits(96);  bE.x <== E;
    component bM = Bits(96);  bM.x <== M;
    component bK = Bits(16);  bK.x <== maxPayoutMult;
    component bP = Bits(64);  bP.x <== P;
    component nz = IsZero(); nz.in <== N; nz.out === 0;
    component ez = IsZero(); ez.in <== E; ez.out === 0;
    component mz = IsZero(); mz.in <== M; mz.out === 0;

    component mono = GeqBig(80);
    mono.a <== Iclose;
    mono.b <== Isnap;
    signal dI <== Iclose - Isnap;

    signal Nm <== N * M;
    signal NE <== N * E;
    signal psel <== Nm + side * (NE - Nm);   // long: N*M, short: N*E
    signal nsel <== NE + side * (Nm - NE);   // long: N*E, short: N*M
    signal CE <== C * E;
    signal NdI <== N * dI;
    signal NdIE <== NdI * E;
    signal Vpos <== CE * F + psel * F;
    signal Vneg <== NdIE + nsel * F;

    signal neg;
    neg <-- negH;
    neg * (neg - 1) === 0;
    signal hiV <== Vpos + neg * (Vneg - Vpos);
    signal loV <== Vneg + neg * (Vpos - Vneg);
    component ord = GeqBig(226);
    ord.a <== hiV;
    ord.b <== loV;
    signal diffRaw <== hiV - loV;
    signal diff <== diffRaw * (1 - neg);

    signal cap <== C * maxPayoutMult;
    signal D <== E * F;
    signal capD <== cap * D;
    component lt = LessThan(226);
    lt.in[0] <== diff;
    lt.in[1] <== capD;
    signal capHit <== 1 - lt.out;

    signal q;
    q <-- qH;
    component bq = Bits(64); bq.x <== q;
    q * capHit === 0;
    signal qD <== q * D;
    signal rr <== diff - qD;
    signal r <== rr * (1 - capHit);
    component rl = LessThan(137);
    rl.in[0] <== r;
    rl.in[1] <== D;
    rl.out === 1;
    component rb = Bits(137); rb.x <== r;

    signal capSel <== capHit * cap;
    signal qSel <== q * (1 - capHit);
    P === capSel + qSel;

    component bind = Bind(8);
    bind.in[0] <== accountHi;
    bind.in[1] <== accountLo;
    bind.in[2] <== ownerHi;
    bind.in[3] <== ownerLo;
    bind.in[4] <== destHi;
    bind.in[5] <== destLo;
    bind.in[6] <== seq;
    bind.in[7] <== paramsVersion;
}

component main {public [commitment, C, E, M, Isnap, Iclose, P, maxPayoutMult,
    accountHi, accountLo, ownerHi, ownerLo, destHi, destLo, seq, paramsVersion]} = Settle();
