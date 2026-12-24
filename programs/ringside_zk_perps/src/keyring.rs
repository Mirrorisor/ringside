//! The keyring: where an owner's private trading secret is kept on chain, sealed, so that a passkey, a
//! recovery code or the owner wallet can open it on any device.
//!
//! The program stores only ciphertext and never checks it. The formats are written and read by
//! `client/src/zk/keyring.ts`, which also binds every ciphertext to this program, the cluster and the owner:
//!
//! - `salt` (32 bytes): fixed for the keyring's life unless the owner calls `rekey_keyring`. The passkey PRF
//!   input and every key-encryption key are derived from it.
//! - `secrets` (106 bytes): one sealed box, under a random keyring key K, holding the root secret R and any
//!   previous secret still needed by open positions.
//! - `envelopes` (up to 6 of 105 bytes): K sealed once per way in. Byte 0 is the kind (1 passkey, 2 recovery
//!   code, 3 wallet signature), bytes 1..33 the id (the hash of the passkey's credential id; zero for the
//!   other two kinds), then the nonce and ciphertext.
//!
//! The owner signs every change. `put_keyring_envelope` replaces the envelope with the same kind and id, or
//! adds one. A keyring always keeps at least one envelope, so no single call can leave it unopenable.
//! Every change but `init_keyring` (including `close_keyring`) takes the `version` the client read, so a tab working from an
//! old copy cannot overwrite a newer root secret.

use anchor_lang::prelude::*;

use crate::ZkError;

pub const ZK_KEYRING_SEED: &[u8] = b"zkkeyring";

pub const KEYRING_SALT_LEN: usize = 32;
pub const KEYRING_SECRETS_LEN: usize = 106;
pub const KEYRING_ENVELOPE_LEN: usize = 105;
pub const KEYRING_ENVELOPE_ID_LEN: usize = 32;
pub const KEYRING_MAX_ENVELOPES: usize = 6;
/// `init_keyring` starts `version` at the slot times this, leaving room for changes within a slot.
pub const KEYRING_VERSION_PER_SLOT: u64 = 1 << 20;

pub const ENVELOPE_KIND_PASSKEY: u8 = 1;
pub const ENVELOPE_KIND_RECOVERY: u8 = 2;
pub const ENVELOPE_KIND_WALLET: u8 = 3;

pub type KeyringEnvelope = [u8; 105];
pub type KeyringSecrets = [u8; 106];

const _: () = assert!(core::mem::size_of::<KeyringEnvelope>() == KEYRING_ENVELOPE_LEN);
const _: () = assert!(core::mem::size_of::<KeyringSecrets>() == KEYRING_SECRETS_LEN);

/// One owner's keyring (`["zkkeyring", owner]`). Space is allocated for the full six envelopes up front.
#[account]
#[derive(InitSpace)]
pub struct ZkKeyring {
    pub owner: Pubkey,
    /// Counts changes, starting at the creating slot times 2^20. Checked by every change after `init_keyring`.
    pub version: u64,
    pub salt: [u8; 32],
    pub secrets: [u8; 106],
    #[max_len(6)]
    pub envelopes: Vec<[u8; 105]>,
    pub bump: u8,
    /// Zeroed; room for later fields without a resize. It follows `bump`, so its offset moves with the number of envelopes.
    pub _reserved: [u8; 64],
}

/// The envelope's kind byte and id.
pub fn envelope_slot(e: &KeyringEnvelope) -> (u8, [u8; KEYRING_ENVELOPE_ID_LEN]) {
    let mut id = [0u8; KEYRING_ENVELOPE_ID_LEN];
    id.copy_from_slice(&e[1..1 + KEYRING_ENVELOPE_ID_LEN]);
    (e[0], id)
}

/// A known kind; a passkey envelope has a non-zero id and the other kinds a zero id (one of each at most).
pub fn check_envelope(e: &KeyringEnvelope) -> Result<()> {
    let (kind, id) = envelope_slot(e);
    let zero = id == [0u8; KEYRING_ENVELOPE_ID_LEN];
    let ok = match kind {
        ENVELOPE_KIND_PASSKEY => !zero,
        ENVELOPE_KIND_RECOVERY | ENVELOPE_KIND_WALLET => zero,
        _ => false,
    };
    require!(ok, ZkError::KeyringBadEnvelope);
    Ok(())
}

/// A salt that is not all zero (a client that forgot to fill it in).
pub fn check_salt(salt: &[u8; KEYRING_SALT_LEN]) -> Result<()> {
    require!(*salt != [0u8; KEYRING_SALT_LEN], ZkError::BadParams);
    Ok(())
}

/// A full set of envelopes, as `init_keyring` and `rekey_keyring` take it: 1 to 6, each valid, no two with
/// the same kind and id.
pub fn check_envelope_set(set: &[KeyringEnvelope]) -> Result<()> {
    require!(!set.is_empty(), ZkError::KeyringNeedsEnvelope);
    require!(set.len() <= KEYRING_MAX_ENVELOPES, ZkError::KeyringFull);
    for (i, e) in set.iter().enumerate() {
        check_envelope(e)?;
        let slot = envelope_slot(e);
        require!(set[..i].iter().all(|o| envelope_slot(o) != slot), ZkError::KeyringDuplicateEnvelope);
    }
    Ok(())
}

/// Replaces the envelope with the same kind and id, or adds it if there is room.
pub fn put_envelope(set: &mut Vec<KeyringEnvelope>, e: KeyringEnvelope) -> Result<()> {
    check_envelope(&e)?;
    let slot = envelope_slot(&e);
    if let Some(existing) = set.iter_mut().find(|o| envelope_slot(o) == slot) {
        *existing = e;
        return Ok(());
    }
    require!(set.len() < KEYRING_MAX_ENVELOPES, ZkError::KeyringFull);
    set.push(e);
    Ok(())
}

/// Removes the envelope with this kind and id. Refuses to remove the last one.
pub fn remove_envelope(set: &mut Vec<KeyringEnvelope>, kind: u8, id: [u8; KEYRING_ENVELOPE_ID_LEN]) -> Result<()> {
    let i = set.iter().position(|o| envelope_slot(o) == (kind, id)).ok_or(ZkError::KeyringEnvelopeNotFound)?;
    require!(set.len() > 1, ZkError::KeyringNeedsEnvelope);
    set.remove(i);
    Ok(())
}

/// Moves `version` on by one after a change.
pub fn bump_version(k: &mut ZkKeyring) -> Result<()> {
    k.version = k.version.checked_add(1).ok_or(ZkError::Overflow)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(kind: u8, id: u8) -> KeyringEnvelope {
        let mut e = [0xabu8; KEYRING_ENVELOPE_LEN];
        e[0] = kind;
        e[1..33].fill(id);
        e
    }

    /// The program error number of a failed check.
    fn code(r: Result<()>) -> u32 {
        match r.unwrap_err() {
            anchor_lang::error::Error::AnchorError(a) => a.error_code_number - anchor_lang::error::ERROR_CODE_OFFSET,
            e => panic!("unexpected error {e:?}"),
        }
    }

    #[test]
    fn space_is_fixed_for_six_envelopes() {
        assert_eq!(ZkKeyring::INIT_SPACE, 32 + 8 + 32 + 106 + 4 + 6 * 105 + 1 + 64);
    }

    /// The 64 reserved bytes follow the bump, so they move with the number of envelopes and nothing before them does.
    #[test]
    fn reserved_bytes_follow_the_bump() {
        let mut k = ZkKeyring { owner: Pubkey::new_from_array([1; 32]), version: 2, salt: [3; 32], secrets: [4; 106], envelopes: vec![env(ENVELOPE_KIND_RECOVERY, 0)], bump: 5, _reserved: [6; 64] };
        for n in [1usize, 6] {
            k.envelopes.resize(n, k.envelopes[0]);
            let mut raw = Vec::new();
            k.try_serialize(&mut raw).unwrap();
            let bump = 8 + 32 + 8 + 32 + 106 + 4 + n * KEYRING_ENVELOPE_LEN;
            assert_eq!(raw.len(), bump + 1 + 64);
            assert_eq!(raw[bump], 5);
            assert!(raw[bump + 1..].iter().all(|b| *b == 6));
        }
    }

    #[test]
    fn envelope_kinds_and_ids() {
        check_envelope(&env(ENVELOPE_KIND_PASSKEY, 7)).unwrap();
        check_envelope(&env(ENVELOPE_KIND_RECOVERY, 0)).unwrap();
        check_envelope(&env(ENVELOPE_KIND_WALLET, 0)).unwrap();
        assert_eq!(code(check_envelope(&env(ENVELOPE_KIND_PASSKEY, 0))), ZkError::KeyringBadEnvelope as u32);
        assert_eq!(code(check_envelope(&env(ENVELOPE_KIND_RECOVERY, 1))), ZkError::KeyringBadEnvelope as u32);
        assert_eq!(code(check_envelope(&env(ENVELOPE_KIND_WALLET, 1))), ZkError::KeyringBadEnvelope as u32);
        assert_eq!(code(check_envelope(&env(0, 0))), ZkError::KeyringBadEnvelope as u32);
        assert_eq!(code(check_envelope(&env(4, 0))), ZkError::KeyringBadEnvelope as u32);
        // One non-zero byte anywhere in the id is enough to make it a passkey id.
        let mut e = env(ENVELOPE_KIND_RECOVERY, 0);
        e[32] = 1;
        assert_eq!(code(check_envelope(&e)), ZkError::KeyringBadEnvelope as u32);
    }

    #[test]
    fn salt_must_be_filled_in() {
        check_salt(&[1u8; 32]).unwrap();
        assert_eq!(code(check_salt(&[0u8; 32])), ZkError::BadParams as u32);
    }

    #[test]
    fn envelope_sets() {
        let r = env(ENVELOPE_KIND_RECOVERY, 0);
        let p = |n| env(ENVELOPE_KIND_PASSKEY, n);
        check_envelope_set(&[r, p(1)]).unwrap();
        check_envelope_set(&[p(1)]).unwrap();
        assert_eq!(code(check_envelope_set(&[])), ZkError::KeyringNeedsEnvelope as u32);
        assert_eq!(code(check_envelope_set(&[r, p(1), r])), ZkError::KeyringDuplicateEnvelope as u32);
        assert_eq!(code(check_envelope_set(&[p(1), p(1)])), ZkError::KeyringDuplicateEnvelope as u32);
        check_envelope_set(&[r, p(1), p(2), p(3), p(4), p(5)]).unwrap();
        assert_eq!(code(check_envelope_set(&[r, p(1), p(2), p(3), p(4), p(5), p(6)])), ZkError::KeyringFull as u32);
        assert_eq!(code(check_envelope_set(&[r, env(9, 0)])), ZkError::KeyringBadEnvelope as u32);
    }

    #[test]
    fn put_replaces_or_adds_up_to_six() {
        let mut set = vec![env(ENVELOPE_KIND_RECOVERY, 0)];
        let mut newer = env(ENVELOPE_KIND_RECOVERY, 0);
        newer[50] = 1;
        put_envelope(&mut set, newer).unwrap();
        assert_eq!(set, vec![newer], "same kind and id replaces");
        for n in 1..=5 {
            put_envelope(&mut set, env(ENVELOPE_KIND_PASSKEY, n)).unwrap();
        }
        assert_eq!(set.len(), 6);
        assert_eq!(code(put_envelope(&mut set, env(ENVELOPE_KIND_PASSKEY, 6))), ZkError::KeyringFull as u32);
        // Replacing still works when full.
        let mut p3 = env(ENVELOPE_KIND_PASSKEY, 3);
        p3[104] = 0;
        put_envelope(&mut set, p3).unwrap();
        assert_eq!(set[3], p3);
        assert_eq!(code(put_envelope(&mut set, env(ENVELOPE_KIND_WALLET, 1))), ZkError::KeyringBadEnvelope as u32);
    }

    #[test]
    fn remove_keeps_at_least_one() {
        let r = env(ENVELOPE_KIND_RECOVERY, 0);
        let p = env(ENVELOPE_KIND_PASSKEY, 1);
        let mut set = vec![r, p];
        assert_eq!(code(remove_envelope(&mut set, ENVELOPE_KIND_PASSKEY, [2u8; 32])), ZkError::KeyringEnvelopeNotFound as u32);
        assert_eq!(code(remove_envelope(&mut set, ENVELOPE_KIND_WALLET, [0u8; 32])), ZkError::KeyringEnvelopeNotFound as u32);
        remove_envelope(&mut set, ENVELOPE_KIND_PASSKEY, [1u8; 32]).unwrap();
        assert_eq!(set, vec![r]);
        assert_eq!(code(remove_envelope(&mut set, ENVELOPE_KIND_RECOVERY, [0u8; 32])), ZkError::KeyringNeedsEnvelope as u32);
        assert_eq!(set, vec![r]);
    }
}
