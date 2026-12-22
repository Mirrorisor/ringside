pragma circom 2.0.0;
// A two-wire circuit for the ceremony gate tests: small enough for a real phase 1 and phase 2 in seconds.
template Square() {
    signal input x;
    signal output y;
    y <== x * x;
}
component main = Square();
