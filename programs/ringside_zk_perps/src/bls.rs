//! BLS12-381 group operations for the Groth16 verifier, through Solana's BLS12-381 syscalls (SIMD-0388) on chain and
//! the same native implementation the validator uses (`solana-bls12-381-syscall`) everywhere else, so the native
//! tests run the exact arithmetic the program does. Big-endian (Zcash / IETF) encodings throughout.
//!
//! Every function returns `None` where the syscall would fail: a point not on the curve or not in the subgroup,
//! a malformed encoding, a scalar not below r.

pub const G1_LEN: usize = 96;
pub const G2_LEN: usize = 192;
pub const G1_COMPRESSED_LEN: usize = 48;
pub const G2_COMPRESSED_LEN: usize = 96;
pub const GT_LEN: usize = 576;

pub type G1 = [u8; G1_LEN];
pub type G2 = [u8; G2_LEN];

/// The identity of the target group in the big-endian encoding: Fq12 one, whose constant coefficient is last.
pub fn gt_is_one(gt: &[u8; GT_LEN]) -> bool {
    gt[..GT_LEN - 1].iter().all(|b| *b == 0) && gt[GT_LEN - 1] == 1
}

#[cfg(target_os = "solana")]
mod imp {
    use super::*;
    use solana_define_syscall::curve_constants::{BLS12_381_BE, BLS12_381_G1_BE, BLS12_381_G2_BE, GROUP_OP_ADD, GROUP_OP_MUL};
    use solana_define_syscall::definitions::{sol_curve_decompress, sol_curve_group_op, sol_curve_pairing_map};

    pub fn g1_decompress(c: &[u8; G1_COMPRESSED_LEN]) -> Option<G1> {
        let mut out = [0u8; G1_LEN];
        (unsafe { sol_curve_decompress(BLS12_381_G1_BE, c.as_ptr(), out.as_mut_ptr()) } == 0).then_some(out)
    }
    pub fn g2_decompress(c: &[u8; G2_COMPRESSED_LEN]) -> Option<G2> {
        let mut out = [0u8; G2_LEN];
        (unsafe { sol_curve_decompress(BLS12_381_G2_BE, c.as_ptr(), out.as_mut_ptr()) } == 0).then_some(out)
    }
    /// `p + q`, no subgroup check (both come from the verifying key or from `g1_mul`).
    pub fn g1_add(p: &G1, q: &G1) -> Option<G1> {
        let mut out = [0u8; G1_LEN];
        (unsafe { sol_curve_group_op(BLS12_381_G1_BE, GROUP_OP_ADD, p.as_ptr(), q.as_ptr(), out.as_mut_ptr()) } == 0).then_some(out)
    }
    /// `s * p` for a 32-byte big-endian scalar below r. The syscall takes the scalar first, then the point.
    pub fn g1_mul(s: &[u8; 32], p: &G1) -> Option<G1> {
        let mut out = [0u8; G1_LEN];
        (unsafe { sol_curve_group_op(BLS12_381_G1_BE, GROUP_OP_MUL, s.as_ptr(), p.as_ptr(), out.as_mut_ptr()) } == 0).then_some(out)
    }
    /// Product of pairings e(g1[i], g2[i]); every point is checked for curve and subgroup membership.
    pub fn pairing_is_one<const N: usize>(g1: &[G1; N], g2: &[G2; N]) -> Option<bool> {
        let mut out = [0u8; GT_LEN];
        let ok = unsafe {
            sol_curve_pairing_map(BLS12_381_BE, N as u64, g1.as_ptr() as *const u8, g2.as_ptr() as *const u8, out.as_mut_ptr())
        } == 0;
        ok.then(|| gt_is_one(&out))
    }
}

#[cfg(not(target_os = "solana"))]
mod imp {
    use super::*;
    use solana_bls12_381_syscall::{
        bls12_381_g1_addition_unchecked, bls12_381_g1_decompress, bls12_381_g1_multiplication, bls12_381_g2_decompress,
        bls12_381_pairing_map, Endianness::BE, PodG1Compressed, PodG1Point, PodG2Compressed, PodG2Point, PodScalar,
        Version::V0,
    };

    pub fn g1_decompress(c: &[u8; G1_COMPRESSED_LEN]) -> Option<G1> {
        bls12_381_g1_decompress(V0, &PodG1Compressed(*c), BE).map(|p| p.0)
    }
    pub fn g2_decompress(c: &[u8; G2_COMPRESSED_LEN]) -> Option<G2> {
        bls12_381_g2_decompress(V0, &PodG2Compressed(*c), BE).map(|p| p.0)
    }
    pub fn g1_add(p: &G1, q: &G1) -> Option<G1> {
        bls12_381_g1_addition_unchecked(V0, &PodG1Point(*p), &PodG1Point(*q), BE).map(|p| p.0)
    }
    pub fn g1_mul(s: &[u8; 32], p: &G1) -> Option<G1> {
        bls12_381_g1_multiplication(V0, &PodG1Point(*p), &PodScalar(*s), BE).map(|p| p.0)
    }
    pub fn pairing_is_one<const N: usize>(g1: &[G1; N], g2: &[G2; N]) -> Option<bool> {
        let a: Vec<PodG1Point> = g1.iter().map(|p| PodG1Point(*p)).collect();
        let b: Vec<PodG2Point> = g2.iter().map(|p| PodG2Point(*p)).collect();
        bls12_381_pairing_map(V0, &a, &b, BE).map(|gt| gt_is_one(&gt.0))
    }
}

pub use imp::*;
