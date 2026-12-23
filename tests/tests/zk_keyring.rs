//! The keyring: an owner's sealed trading secret, kept on chain so a passkey, a recovery code or the wallet
//! can open it on any device. The program stores ciphertext only; these tests check who may change it and
//! the rules every change keeps (a known kind and id per envelope, six at most, never none, no stale writes).

mod zk_common;
use zk_common::*;

use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use solana_program_test::BanksClientError;
use solana_sdk::{
    account::{Account, AccountSharedData},
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_program,
};

use ringside_zk_perps as zk;
use zk::{ZkError, ZkKeyring};

const HAS_ONE: u32 = anchor_lang::error::ErrorCode::ConstraintHasOne as u32;
const NOT_INITIALIZED: u32 = anchor_lang::error::ErrorCode::AccountNotInitialized as u32;
const SEEDS: u32 = anchor_lang::error::ErrorCode::ConstraintSeeds as u32;
/// The system program's "account already in use", from `init` on an address that exists.
const IN_USE: u32 = 0;

const PASSKEY: u8 = zk::ENVELOPE_KIND_PASSKEY;
const RECOVERY: u8 = zk::ENVELOPE_KIND_RECOVERY;
const WALLET: u8 = zk::ENVELOPE_KIND_WALLET;

fn keyring_key(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"zkkeyring", owner.as_ref()], &zk::ID).0
}

/// An envelope of this kind and id byte (0 = the zero id), with `fill` as its sealed bytes.
fn env_bytes(kind: u8, id: u8, fill: u8) -> [u8; 105] {
    let mut e = [fill; 105];
    e[0] = kind;
    e[1..33].fill(id);
    e
}

fn salt(n: u8) -> [u8; 32] {
    [n; 32]
}

fn secrets(n: u8) -> [u8; 106] {
    [n; 106]
}

fn init_ix(owner: Pubkey, s: [u8; 32], box_: [u8; 106], envelopes: Vec<[u8; 105]>) -> Instruction {
    init_ix_at(owner, keyring_key(&owner), s, box_, envelopes)
}

fn init_ix_at(owner: Pubkey, keyring: Pubkey, s: [u8; 32], box_: [u8; 106], envelopes: Vec<[u8; 105]>) -> Instruction {
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::InitKeyring { owner, keyring, system_program: system_program::ID }.to_account_metas(None),
        data: zk::instruction::InitKeyring { salt: s, secrets: box_, envelopes }.data(),
    }
}

fn owner_ix(owner: Pubkey, keyring: Pubkey, data: Vec<u8>) -> Instruction {
    Instruction { program_id: zk::ID, accounts: zk::accounts::KeyringOwner { owner, keyring }.to_account_metas(None), data }
}

fn put_ix(owner: Pubkey, keyring: Pubkey, expected_version: u64, envelope: [u8; 105]) -> Instruction {
    owner_ix(owner, keyring, zk::instruction::PutKeyringEnvelope { expected_version, envelope }.data())
}

fn remove_ix(owner: Pubkey, keyring: Pubkey, expected_version: u64, kind: u8, id: u8) -> Instruction {
    owner_ix(owner, keyring, zk::instruction::RemoveKeyringEnvelope { expected_version, kind, id: [id; 32] }.data())
}

fn set_secrets_ix(owner: Pubkey, keyring: Pubkey, expected_version: u64, box_: [u8; 106]) -> Instruction {
    owner_ix(owner, keyring, zk::instruction::SetKeyringSecrets { expected_version, secrets: box_ }.data())
}

fn rekey_ix(owner: Pubkey, keyring: Pubkey, expected_version: u64, s: [u8; 32], box_: [u8; 106], envelopes: Vec<[u8; 105]>) -> Instruction {
    owner_ix(owner, keyring, zk::instruction::RekeyKeyring { expected_version, salt: s, secrets: box_, envelopes }.data())
}

fn close_ix(owner: Pubkey, keyring: Pubkey, expected_version: u64) -> Instruction {
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::CloseKeyring { owner, keyring }.to_account_metas(None),
        data: zk::instruction::CloseKeyring { expected_version }.data(),
    }
}

/// Sends `ix` signed by `signer`, one slot on, so a repeated instruction is a new transaction.
async fn run(env: &mut Env, ix: Instruction, signer: &Keypair) -> Result<(), BanksClientError> {
    env.warp(1).await;
    env.send(&[ix], &[signer]).await
}

async fn as_owner(env: &mut Env, ix: Instruction) -> Result<(), BanksClientError> {
    let o = env.owner.insecure_clone();
    run(env, ix, &o).await
}

async fn keyring(env: &mut Env, owner: &Pubkey) -> Option<ZkKeyring> {
    let acc = env.ctx.banks_client.get_account(keyring_key(owner)).await.unwrap()?;
    Some(ZkKeyring::try_deserialize(&mut acc.data.as_slice()).unwrap())
}

fn funded(env: &mut Env) -> Keypair {
    let k = Keypair::new();
    env.ctx.set_account(&k.pubkey(), &AccountSharedData::from(Account { lamports: 10 * SOL, owner: system_program::ID, ..Account::default() }));
    k
}

/// The usual first set-up: a recovery code and one passkey.
async fn set_up(env: &mut Env) -> Pubkey {
    let o = env.owner.pubkey();
    as_owner(env, init_ix(o, salt(1), secrets(2), vec![env_bytes(RECOVERY, 0, 3), env_bytes(PASSKEY, 7, 4)])).await.unwrap();
    keyring_key(&o)
}

#[tokio::test]
async fn owner_creates_a_keyring_and_pays_for_six_envelopes() {
    let mut env = setup().await;
    let o = env.owner.pubkey();
    let before = env.ctx.banks_client.get_balance(o).await.unwrap();
    let key = set_up(&mut env).await;

    let k = keyring(&mut env, &o).await.expect("keyring exists");
    assert_eq!((k.owner, k.salt, k.secrets), (o, salt(1), secrets(2)));
    assert!(k.version > 0, "starts at the creating slot");
    assert_eq!(k.envelopes, vec![env_bytes(RECOVERY, 0, 3), env_bytes(PASSKEY, 7, 4)]);

    let acc = env.ctx.banks_client.get_account(key).await.unwrap().unwrap();
    assert_eq!(acc.owner, zk::ID);
    assert_eq!(acc.data.len(), 8 + <ZkKeyring as anchor_lang::Space>::INIT_SPACE, "sized for six envelopes");
    let rent = env.ctx.banks_client.get_rent().await.unwrap().minimum_balance(acc.data.len());
    assert_eq!(acc.lamports, rent);
    assert_eq!(env.ctx.banks_client.get_balance(o).await.unwrap(), before - rent, "the owner paid the rent");

    // A second keyring at the same address is refused.
    let err = as_owner(&mut env, init_ix(o, salt(9), secrets(9), vec![env_bytes(RECOVERY, 0, 9)])).await.unwrap_err();
    assert_eq!(custom_err(err), IN_USE);
    assert_eq!(keyring(&mut env, &o).await.unwrap().secrets, secrets(2), "unchanged");
}

#[tokio::test]
async fn nobody_can_create_a_keyring_at_someone_elses_address() {
    let mut env = setup().await;
    let o = env.owner.pubkey();
    let thief = funded(&mut env);
    let ix = init_ix_at(thief.pubkey(), keyring_key(&o), salt(1), secrets(2), vec![env_bytes(RECOVERY, 0, 3)]);
    let err = run(&mut env, ix, &thief).await.unwrap_err();
    assert_eq!(custom_err(err), SEEDS);
    assert!(keyring(&mut env, &o).await.is_none());
    // The thief's own keyring is theirs and changes nothing for the owner.
    run(&mut env, init_ix(thief.pubkey(), salt(1), secrets(2), vec![env_bytes(RECOVERY, 0, 3)]), &thief).await.unwrap();
    assert!(keyring(&mut env, &o).await.is_none());
}

#[tokio::test]
async fn init_checks_the_salt_and_envelopes() {
    let mut env = setup().await;
    let o = env.owner.pubkey();
    let r = env_bytes(RECOVERY, 0, 3);
    let cases: Vec<([u8; 32], Vec<[u8; 105]>, ZkError)> = vec![
        (salt(0), vec![r], ZkError::BadParams),
        (salt(1), vec![], ZkError::KeyringNeedsEnvelope),
        (salt(1), vec![r, r], ZkError::KeyringDuplicateEnvelope),
        (salt(1), vec![env_bytes(PASSKEY, 0, 3)], ZkError::KeyringBadEnvelope),
        (salt(1), vec![env_bytes(RECOVERY, 1, 3)], ZkError::KeyringBadEnvelope),
        (salt(1), vec![env_bytes(4, 0, 3)], ZkError::KeyringBadEnvelope),
    ];
    for (s, envelopes, want) in cases {
        let err = as_owner(&mut env, init_ix(o, s, secrets(2), envelopes)).await.unwrap_err();
        assert_eq!(custom_err(err), code(want));
        assert!(keyring(&mut env, &o).await.is_none());
    }
}

#[tokio::test]
async fn put_replaces_the_same_way_in_or_adds_up_to_six() {
    let mut env = setup().await;
    let o = env.owner.pubkey();
    let key = set_up(&mut env).await;
    let v0 = keyring(&mut env, &o).await.unwrap().version;

    // Re-sealing the passkey's envelope replaces it in place.
    as_owner(&mut env, put_ix(o, key, v0, env_bytes(PASSKEY, 7, 40))).await.unwrap();
    let k = keyring(&mut env, &o).await.unwrap();
    assert_eq!(k.envelopes, vec![env_bytes(RECOVERY, 0, 3), env_bytes(PASSKEY, 7, 40)]);
    assert_eq!(k.version, v0 + 1);

    // A wallet envelope and three more passkeys fill it to six.
    as_owner(&mut env, put_ix(o, key, v0 + 1, env_bytes(WALLET, 0, 5))).await.unwrap();
    for id in 8u8..=10 {
        as_owner(&mut env, put_ix(o, key, v0 + u64::from(id) - 6, env_bytes(PASSKEY, id, id))).await.unwrap();
    }
    let k = keyring(&mut env, &o).await.unwrap();
    assert_eq!((k.envelopes.len(), k.version), (6, v0 + 5));

    let err = as_owner(&mut env, put_ix(o, key, v0 + 5, env_bytes(PASSKEY, 11, 11))).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringFull));
    // Replacing still works when full; a malformed envelope never goes in.
    as_owner(&mut env, put_ix(o, key, v0 + 5, env_bytes(WALLET, 0, 50))).await.unwrap();
    let err = as_owner(&mut env, put_ix(o, key, v0 + 6, env_bytes(WALLET, 1, 50))).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringBadEnvelope));
    let k = keyring(&mut env, &o).await.unwrap();
    assert_eq!((k.envelopes[2], k.version), (env_bytes(WALLET, 0, 50), v0 + 6));
}

#[tokio::test]
async fn remove_never_leaves_the_keyring_without_a_way_in() {
    let mut env = setup().await;
    let o = env.owner.pubkey();
    let key = set_up(&mut env).await;
    let v0 = keyring(&mut env, &o).await.unwrap().version;

    let err = as_owner(&mut env, remove_ix(o, key, v0, PASSKEY, 8)).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringEnvelopeNotFound));
    let err = as_owner(&mut env, remove_ix(o, key, v0, WALLET, 0)).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringEnvelopeNotFound));

    as_owner(&mut env, remove_ix(o, key, v0, PASSKEY, 7)).await.unwrap();
    let k = keyring(&mut env, &o).await.unwrap();
    assert_eq!((k.envelopes.clone(), k.version), (vec![env_bytes(RECOVERY, 0, 3)], v0 + 1));

    let err = as_owner(&mut env, remove_ix(o, key, v0 + 1, RECOVERY, 0)).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringNeedsEnvelope));
    assert_eq!(keyring(&mut env, &o).await.unwrap().envelopes.len(), 1);
}

#[tokio::test]
async fn secrets_change_only_from_the_version_the_client_read() {
    let mut env = setup().await;
    let o = env.owner.pubkey();
    let key = set_up(&mut env).await;
    let v0 = keyring(&mut env, &o).await.unwrap().version;
    as_owner(&mut env, put_ix(o, key, v0, env_bytes(WALLET, 0, 5))).await.unwrap(); // version 1

    // A tab that read version 0 cannot write its old view.
    let err = as_owner(&mut env, set_secrets_ix(o, key, v0, secrets(20))).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringStale));
    assert_eq!(keyring(&mut env, &o).await.unwrap().secrets, secrets(2));

    as_owner(&mut env, set_secrets_ix(o, key, v0 + 1, secrets(21))).await.unwrap();
    let k = keyring(&mut env, &o).await.unwrap();
    assert_eq!((k.secrets, k.version, k.salt, k.envelopes.len()), (secrets(21), v0 + 2, salt(1), 3), "only the secrets changed");

    // The same write again is stale now.
    let err = as_owner(&mut env, set_secrets_ix(o, key, v0 + 1, secrets(22))).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringStale));
}

#[tokio::test]
async fn rekey_replaces_everything_at_once() {
    let mut env = setup().await;
    let o = env.owner.pubkey();
    let key = set_up(&mut env).await;
    let v0 = keyring(&mut env, &o).await.unwrap().version;
    let fresh = vec![env_bytes(RECOVERY, 0, 30), env_bytes(PASSKEY, 9, 31)];

    let err = as_owner(&mut env, rekey_ix(o, key, v0 + 1, salt(3), secrets(4), fresh.clone())).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringStale));
    let err = as_owner(&mut env, rekey_ix(o, key, v0, salt(0), secrets(4), fresh.clone())).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::BadParams));
    let err = as_owner(&mut env, rekey_ix(o, key, v0, salt(3), secrets(4), vec![])).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringNeedsEnvelope));
    assert_eq!(keyring(&mut env, &o).await.unwrap().version, v0, "nothing changed");

    as_owner(&mut env, rekey_ix(o, key, v0, salt(3), secrets(4), fresh.clone())).await.unwrap();
    let k = keyring(&mut env, &o).await.unwrap();
    assert_eq!((k.salt, k.secrets, k.envelopes, k.version, k.owner), (salt(3), secrets(4), fresh, v0 + 1, o));
}

#[tokio::test]
async fn only_the_owner_changes_or_closes_a_keyring() {
    let mut env = setup().await;
    let o = env.owner.pubkey();
    let key = set_up(&mut env).await;
    let v0 = keyring(&mut env, &o).await.unwrap().version;
    let thief = funded(&mut env);
    let t = thief.pubkey();

    // Pointed at the owner's keyring: the address is not the thief's.
    let attempts = vec![
        put_ix(t, key, v0, env_bytes(PASSKEY, 66, 66)),
        remove_ix(t, key, v0, PASSKEY, 7),
        set_secrets_ix(t, key, v0, secrets(66)),
        rekey_ix(t, key, v0, salt(66), secrets(66), vec![env_bytes(PASSKEY, 66, 66)]),
        close_ix(t, key, v0),
    ];
    for ix in attempts {
        let err = run(&mut env, ix, &thief).await.unwrap_err();
        let c = custom_err(err);
        assert!(c == SEEDS || c == HAS_ONE, "refused with {c}");
    }
    // Pointed at the thief's own address: there is no keyring there.
    let err = run(&mut env, put_ix(t, keyring_key(&t), 0, env_bytes(PASSKEY, 66, 66)), &thief).await.unwrap_err();
    assert_eq!(custom_err(err), NOT_INITIALIZED);

    let k = keyring(&mut env, &o).await.unwrap();
    assert_eq!((k.version, k.secrets, k.envelopes.len()), (v0, secrets(2), 2), "untouched");
}

#[tokio::test]
async fn close_returns_the_rent_and_a_new_keyring_can_follow() {
    let mut env = setup().await;
    let o = env.owner.pubkey();
    let key = set_up(&mut env).await;
    let v0 = keyring(&mut env, &o).await.unwrap().version;
    let rent = env.ctx.banks_client.get_account(key).await.unwrap().unwrap().lamports;
    let before = env.ctx.banks_client.get_balance(o).await.unwrap();

    as_owner(&mut env, close_ix(o, key, v0)).await.unwrap();
    assert!(env.ctx.banks_client.get_account(key).await.unwrap().is_none());
    assert_eq!(env.ctx.banks_client.get_balance(o).await.unwrap(), before + rent);

    as_owner(&mut env, init_ix(o, salt(5), secrets(6), vec![env_bytes(RECOVERY, 0, 7)])).await.unwrap();
    let k = keyring(&mut env, &o).await.unwrap();
    assert_eq!((k.salt, k.envelopes.len()), (salt(5), 1));
    assert!(k.version > v0, "a new keyring starts past the old one's version");
}

#[tokio::test]
async fn stale_put_and_remove_are_refused_after_a_rekey() {
    let mut env = setup().await;
    let o = env.owner.pubkey();
    let key = set_up(&mut env).await;
    let v0 = keyring(&mut env, &o).await.unwrap().version;
    let old_passkey = env_bytes(PASSKEY, 7, 4); // sealed under the pre-rekey keyring key

    // Another tab rekeys: version 0 -> 1, new salt, new envelopes.
    let fresh = vec![env_bytes(RECOVERY, 0, 30), env_bytes(PASSKEY, 7, 31)];
    as_owner(&mut env, rekey_ix(o, key, v0, salt(3), secrets(4), fresh.clone())).await.unwrap();

    // A tab that read version 0 cannot put back its pre-rekey envelope, nor remove one.
    let err = as_owner(&mut env, put_ix(o, key, v0, old_passkey)).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringStale));
    let err = as_owner(&mut env, remove_ix(o, key, v0, PASSKEY, 7)).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringStale));
    let k = keyring(&mut env, &o).await.unwrap();
    assert_eq!((k.envelopes.clone(), k.version), (fresh, v0 + 1), "nothing changed");

    // With the current version both go through, and the version moves on.
    as_owner(&mut env, put_ix(o, key, v0 + 1, env_bytes(WALLET, 0, 5))).await.unwrap();
    as_owner(&mut env, remove_ix(o, key, v0 + 2, PASSKEY, 7)).await.unwrap();
    let k = keyring(&mut env, &o).await.unwrap();
    assert_eq!((k.envelopes.len(), k.version), (2, v0 + 3));
}

#[tokio::test]
async fn close_takes_the_version_and_a_stale_tab_cannot_use_a_recreated_keyring() {
    let mut env = setup().await;
    let o = env.owner.pubkey();
    let key = set_up(&mut env).await;
    let v0 = keyring(&mut env, &o).await.unwrap().version;
    as_owner(&mut env, put_ix(o, key, v0, env_bytes(WALLET, 0, 5))).await.unwrap(); // v0 + 1

    // A stale close is refused and the keyring stays.
    let err = as_owner(&mut env, close_ix(o, key, v0)).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::KeyringStale));
    assert!(keyring(&mut env, &o).await.is_some());

    // Close and create again. A tab that still holds the old keyring's versions is refused.
    as_owner(&mut env, close_ix(o, key, v0 + 1)).await.unwrap();
    as_owner(&mut env, init_ix(o, salt(5), secrets(6), vec![env_bytes(RECOVERY, 0, 7)])).await.unwrap();
    let fresh = keyring(&mut env, &o).await.unwrap().version;
    assert!(fresh > v0 + 1);
    for stale in [v0, v0 + 1] {
        let err = as_owner(&mut env, put_ix(o, key, stale, env_bytes(PASSKEY, 7, 4))).await.unwrap_err();
        assert_eq!(custom_err(err), code(ZkError::KeyringStale));
        let err = as_owner(&mut env, close_ix(o, key, stale)).await.unwrap_err();
        assert_eq!(custom_err(err), code(ZkError::KeyringStale));
    }
    assert_eq!(keyring(&mut env, &o).await.unwrap().envelopes.len(), 1, "untouched");
}
