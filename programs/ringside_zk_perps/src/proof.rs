//! Which proofs this build accepts, for the accounts it opens and for the tools that inspect a built program.
use anchor_lang::prelude::*;

/// The proof version new positions are opened under, in the IDL so that off-chain readers can tell an outdated position
/// (`ZkAccount::proof_version` or `keys_fingerprint` differs) from a current one.
#[constant]
pub const PROOF_VERSION: u8 = crate::vk::PROOF_VERSION;
/// The first 8 bytes of the sha256 of the three verifying keys (zk/spec/proof-versions.json), also stored in every position.
#[constant]
pub const KEYS_FINGERPRINT: [u8; 8] = crate::vk::KEYS_FINGERPRINT;

/// What comes before the version and the fingerprint in `PROOF_MARKER`. It must not be written anywhere else in the program.
pub const PROOF_MARKER_MAGIC: [u8; 24] = *b"ringside-zk-proof-marker";

/// The magic, the proof version (1 byte) and the key fingerprint (8 bytes), as one block of the built program. The upgrade gate
/// (client/scripts/zk-cutover-check.mjs) reads it from the deployed program and from the build about to replace it.
#[used]
pub static PROOF_MARKER: [u8; 33] = proof_marker();

const fn proof_marker() -> [u8; 33] {
    let mut out = [0u8; 33];
    let mut i = 0;
    while i < 24 {
        out[i] = PROOF_MARKER_MAGIC[i];
        i += 1;
    }
    out[24] = PROOF_VERSION;
    while i < 32 {
        out[i + 1] = KEYS_FINGERPRINT[i - 24];
        i += 1;
    }
    out
}

/// The version and fingerprint a new position is stamped with, loaded from `PROOF_MARKER` at run time. `#[used]` alone keeps a static
/// only as far as the linker; this load, on the path of every open, is what makes the linker keep the block too, and it means the gate
/// reads the very bytes that positions are stamped with.
pub fn current_proof() -> (u8, [u8; 8]) {
    // SAFETY: a volatile read of an initialised, aligned static that nothing writes to.
    let marker = unsafe { core::ptr::read_volatile(&PROOF_MARKER) };
    let mut keys = [0u8; 8];
    keys.copy_from_slice(&marker[25..]);
    (marker[24], keys)
}
