//! Proof verification: Groth16 over BLS12-381 (`verify_bls`). `verify(vk, proof, inputs)` checks a proof against
//! the verifying keys in `vk` for public inputs the program rebuilt itself (see `inputs`); any failure is `BadProof`.
pub use crate::verify_bls::{verify_bls as verify, ZkProof};
