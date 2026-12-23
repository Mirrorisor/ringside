//! Public-input encoding for the three circuits. The program rebuilds every public input itself
//! (never from the caller), in exactly the order of the circuits' `component main {public [...]}`.
//! Integers are 32-byte big-endian field elements; 32-byte keys are split into two 128-bit halves
//! (big-endian, high half first), as `zk/spec/encode.mjs` `splitKey`.
//!
//! Changing what is encoded here, or its order, retires every open position's proofs even under the same verifying keys. The key
//! fingerprint cannot show that, so it needs a new proof version: `zk/scripts/new-proof-version.mjs --same-keys "<what changed>"`.

use anchor_lang::prelude::Pubkey;

pub const OPEN_INPUTS: usize = 16;
pub const REFRESH_INPUTS: usize = 15;
pub const SETTLE_INPUTS: usize = 16;

/// A key as `[hi, lo]` field elements (each a 128-bit value, left-padded to 32 bytes).
pub fn split_key(k: &Pubkey) -> [[u8; 32]; 2] {
    let b = k.to_bytes();
    let mut hi = [0u8; 32];
    let mut lo = [0u8; 32];
    hi[16..].copy_from_slice(&b[..16]);
    lo[16..].copy_from_slice(&b[16..]);
    [hi, lo]
}

/// An integer as a 32-byte big-endian field element.
pub fn u(v: u128) -> [u8; 32] {
    let mut out = [0u8; 32];
    out[16..].copy_from_slice(&v.to_be_bytes());
    out
}

/// Public inputs of the open circuit. `account`/`owner` are keys; `seq`/`params_version` bind the proof
/// to one account state and one parameter set.
pub struct OpenPublic<'a> {
    pub commitment: [u8; 32],
    pub c: u64,
    pub band_lo: u128,
    pub band_hi: u128,
    pub lo: u128,
    pub hi: u128,
    pub fmax: u128,
    pub maint_bps: u16,
    pub max_lev: u16,
    pub max_notional: u64,
    pub account: &'a Pubkey,
    pub owner: &'a Pubkey,
    pub seq: u64,
    pub params_version: u32,
}

/// Order: commitment, C, bandLo, bandHi, lo, hi, Fmax, maintBps, maxLev, maxNotional,
/// accountHi, accountLo, ownerHi, ownerLo, seq, paramsVersion.
pub fn open_inputs(p: &OpenPublic) -> [[u8; 32]; OPEN_INPUTS] {
    let [ah, al] = split_key(p.account);
    let [oh, ol] = split_key(p.owner);
    [
        p.commitment,
        u(p.c as u128),
        u(p.band_lo),
        u(p.band_hi),
        u(p.lo),
        u(p.hi),
        u(p.fmax),
        u(p.maint_bps as u128),
        u(p.max_lev as u128),
        u(p.max_notional as u128),
        ah,
        al,
        oh,
        ol,
        u(p.seq as u128),
        u(p.params_version as u128),
    ]
}

pub struct RefreshPublic<'a> {
    pub commitment: [u8; 32],
    pub c: u64,
    pub e: u128,
    pub i_snap: u128,
    pub i_now: u128,
    pub fmax: u128,
    pub lo: u128,
    pub hi: u128,
    pub maint_bps: u16,
    pub account: &'a Pubkey,
    pub owner: &'a Pubkey,
    pub seq: u64,
    pub params_version: u32,
}

/// Order: commitment, C, E, Isnap, Inow, Fmax, lo, hi, maintBps,
/// accountHi, accountLo, ownerHi, ownerLo, seq, paramsVersion.
pub fn refresh_inputs(p: &RefreshPublic) -> [[u8; 32]; REFRESH_INPUTS] {
    let [ah, al] = split_key(p.account);
    let [oh, ol] = split_key(p.owner);
    [
        p.commitment,
        u(p.c as u128),
        u(p.e),
        u(p.i_snap),
        u(p.i_now),
        u(p.fmax),
        u(p.lo),
        u(p.hi),
        u(p.maint_bps as u128),
        ah,
        al,
        oh,
        ol,
        u(p.seq as u128),
        u(p.params_version as u128),
    ]
}

pub struct SettlePublic<'a> {
    pub commitment: [u8; 32],
    pub c: u64,
    pub e: u128,
    pub m: u128,
    pub i_snap: u128,
    pub i_close: u128,
    pub p: u64,
    pub max_payout_mult: u16,
    pub account: &'a Pubkey,
    pub owner: &'a Pubkey,
    pub dest: &'a Pubkey,
    pub seq: u64,
    pub params_version: u32,
}

/// Order: commitment, C, E, M, Isnap, Iclose, P, maxPayoutMult,
/// accountHi, accountLo, ownerHi, ownerLo, destHi, destLo, seq, paramsVersion.
pub fn settle_inputs(p: &SettlePublic) -> [[u8; 32]; SETTLE_INPUTS] {
    let [ah, al] = split_key(p.account);
    let [oh, ol] = split_key(p.owner);
    let [dh, dl] = split_key(p.dest);
    [
        p.commitment,
        u(p.c as u128),
        u(p.e),
        u(p.m),
        u(p.i_snap),
        u(p.i_close),
        u(p.p as u128),
        u(p.max_payout_mult as u128),
        ah,
        al,
        oh,
        ol,
        dh,
        dl,
        u(p.seq as u128),
        u(p.params_version as u128),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{path::PathBuf, str::FromStr};

    fn fixture(name: &str) -> serde_json::Value {
        let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/zk").join(format!("{name}.json"));
        serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
    }
    fn n(v: &serde_json::Value, k: &str) -> u128 {
        v["meta"]["inputs"][k].as_str().unwrap().parse().unwrap()
    }
    fn key(v: &serde_json::Value, k: &str) -> Pubkey {
        Pubkey::from_str(v["meta"]["keys"][k].as_str().unwrap()).unwrap()
    }
    fn public(v: &serde_json::Value) -> Vec<[u8; 32]> {
        v["public"].as_array().unwrap().iter().map(|e| {
            let a: Vec<u8> = e.as_array().unwrap().iter().map(|b| b.as_u64().unwrap() as u8).collect();
            a.try_into().unwrap()
        }).collect()
    }
    /// The commitment is a public input: its decimal string in meta, big-endian here.
    fn commitment(v: &serde_json::Value) -> [u8; 32] {
        let mut digits: Vec<u8> = v["meta"]["inputs"]["commitment"].as_str().unwrap().bytes().map(|c| c - b'0').collect();
        let mut out = [0u8; 32];
        for byte in out.iter_mut().rev() {
            // divide the decimal digit string by 256, keep the remainder
            let mut rem = 0u32;
            for d in digits.iter_mut() {
                let cur = rem * 10 + *d as u32;
                *d = (cur / 256) as u8;
                rem = cur % 256;
            }
            *byte = rem as u8;
        }
        assert!(digits.iter().all(|d| *d == 0));
        out
    }

    #[test]
    fn split_key_matches_encode_mjs_vector() {
        // zk/spec/encode.mjs splitKey(32 bytes of 7) = [9341084582143408800955381380479911687n, same]
        let [hi, lo] = split_key(&Pubkey::new_from_array([7u8; 32]));
        let want = u(9341084582143408800955381380479911687u128);
        assert_eq!(hi, want);
        assert_eq!(lo, want);
        // distinct halves keep their order: high bytes first
        let mut k = [0u8; 32];
        k[15] = 1;
        k[31] = 2;
        let [hi, lo] = split_key(&Pubkey::new_from_array(k));
        assert_eq!((hi, lo), (u(1), u(2)));
    }

    #[test]
    fn open_inputs_encodes_fixture_meta_to_fixture_public() {
        let v = fixture("open_long_ok");
        let (account, owner) = (key(&v, "account"), key(&v, "owner"));
        let got = open_inputs(&OpenPublic {
            commitment: commitment(&v),
            c: n(&v, "C") as u64,
            band_lo: n(&v, "bandLo"),
            band_hi: n(&v, "bandHi"),
            lo: n(&v, "lo"),
            hi: n(&v, "hi"),
            fmax: n(&v, "Fmax"),
            maint_bps: n(&v, "maintBps") as u16,
            max_lev: n(&v, "maxLev") as u16,
            max_notional: n(&v, "maxNotional") as u64,
            account: &account,
            owner: &owner,
            seq: n(&v, "seq") as u64,
            params_version: n(&v, "paramsVersion") as u32,
        });
        assert_eq!(got.to_vec(), public(&v));
        let v = fixture("open_short_ok");
        assert_eq!(public(&v).len(), OPEN_INPUTS);
    }

    #[test]
    fn refresh_inputs_encodes_fixture_meta_to_fixture_public() {
        let v = fixture("refresh_ok");
        let (account, owner) = (key(&v, "account"), key(&v, "owner"));
        let got = refresh_inputs(&RefreshPublic {
            commitment: commitment(&v),
            c: n(&v, "C") as u64,
            e: n(&v, "E"),
            i_snap: n(&v, "Isnap"),
            i_now: n(&v, "Inow"),
            fmax: n(&v, "Fmax"),
            lo: n(&v, "lo"),
            hi: n(&v, "hi"),
            maint_bps: n(&v, "maintBps") as u16,
            account: &account,
            owner: &owner,
            seq: n(&v, "seq") as u64,
            params_version: n(&v, "paramsVersion") as u32,
        });
        assert_eq!(got.to_vec(), public(&v));
    }

    #[test]
    fn settle_inputs_encodes_fixture_meta_to_fixture_public() {
        for name in ["settle_win", "settle_loss_zero"] {
            let v = fixture(name);
            let (account, owner, dest) = (key(&v, "account"), key(&v, "owner"), key(&v, "dest"));
            let got = settle_inputs(&SettlePublic {
                commitment: commitment(&v),
                c: n(&v, "C") as u64,
                e: n(&v, "E"),
                m: n(&v, "M"),
                i_snap: n(&v, "Isnap"),
                i_close: n(&v, "Iclose"),
                p: n(&v, "P") as u64,
                max_payout_mult: n(&v, "maxPayoutMult") as u16,
                account: &account,
                owner: &owner,
                dest: &dest,
                seq: n(&v, "seq") as u64,
                params_version: n(&v, "paramsVersion") as u32,
            });
            assert_eq!(got.to_vec(), public(&v), "{name}");
        }
    }
}
