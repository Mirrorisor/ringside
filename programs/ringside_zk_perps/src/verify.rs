use anchor_lang::prelude::*;
use groth16_solana::groth16::{Groth16Verifier, Groth16Verifyingkey};

use crate::state::ZkError;

/// A Groth16 proof in `groth16-solana` layout: `a` is already negated, big-endian affine coordinates.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct ZkProof {
    pub a: [u8; 64],
    pub b: [u8; 128],
    pub c: [u8; 64],
}

/// Verifies `proof` against `vk` for exactly these public inputs (rebuilt by the program, see `inputs`).
/// The array length must match the verifying key; any failure is `BadProof`.
pub fn verify<const N: usize>(vk: &Groth16Verifyingkey, proof: &ZkProof, inputs: &[[u8; 32]; N]) -> Result<()> {
    let mut v = Groth16Verifier::new(&proof.a, &proof.b, &proof.c, inputs, vk).map_err(|_| error!(ZkError::BadProof))?;
    v.verify().map_err(|_| error!(ZkError::BadProof))?;
    Ok(())
}
