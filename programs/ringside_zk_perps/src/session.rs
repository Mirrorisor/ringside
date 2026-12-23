//! Session keys: a short-lived key the owner hands to an app or a bot, with a float of USDC it may trade.
//!
//! The owner signs `create_session` once. It stores the session's terms in `["zksess", owner, session_key]`
//! and moves the float into a token account owned by that PDA (`["zksessfloat", session]`). From then on the
//! session key alone can, until `expiry_slot`:
//!
//! - open positions for the owner (`request_open_session`), on the listed markets only, at tier indexes up to
//!   `max_tier_index`, at most `max_opens` times, paid from the float only. The session key pays the new
//!   account's rent; `close_account` still returns it to the owner, like any other account.
//! - refresh, ask to close and settle the owner's positions that this session opened (`refresh_session`,
//!   `request_close_session`, `settle_session`), on the listed markets at tiers up to `max_tier_index`. Only an
//!   owner who set `manage_all` at `create_session` lets the key act on positions the owner opened directly or
//!   another session opened (still inside the listed markets and the tier cap). A settlement pays only into the
//!   owner's associated token account for the market's mint.
//! - every instruction that acts on a session names the slot the session was created in, so a request signed
//!   (for example with a durable nonce) before the session was revoked and re-created cannot land afterwards.
//!
//! Every position it opens belongs to the owner (`account.owner == session.owner`), so fills, refunds,
//! forfeits and settlements behave exactly as for a position the owner opened, and refunds go to the owner.
//! The session key can never withdraw LP capital, close accounts, set a refresh delegate or touch the keyring:
//! those instructions take the owner as a signer, and the session key is never the owner.
//!
//! Which session opened a position is recorded in a 40-byte tail after the `ZkAccount` fields (the session PDA,
//! then its `created_slot`), written only on accounts `request_open_session` creates. The `ZkAccount` layout is
//! unchanged, so accounts that exist before an upgrade stay readable; they have no tail and count as opened by
//! no session. A session of a later grant of the same key (another `created_slot`) never matches an earlier tail.
//!
//! Upgrade note: sessions created by an older build have no `manage_all` or `created_slot` fields. Those with up to
//! 3 markets still load under this build, with `manage_all` off and `created_slot` 0, and can be used and revoked
//! (naming slot 0). A session with 4 markets does not load, and its float and rent could not be recovered, so any
//! cluster holding old-layout sessions must revoke the 4-market ones before upgrading. Devnet runs main, which has
//! no session code, so none exist there today.
//!
//! `revoke_session` refuses the slot the session was created in, so a leaked key can act for that one slot before
//! the owner can revoke it; the rule is what makes `created_slot` unique per grant.
//!
//! `revoke_session` (owner or session key) returns whatever is left of the float and all rent to the owner.
//! An expired session can do nothing but be revoked. A leaked session key can spend the float on positions
//! that then lose or are forfeited, and can ask to close or refresh the positions it may manage. A position
//! asked to close can no longer be refreshed, and if the owner does not settle it in time it is swept to the LP,
//! so the exposure of a `manage_all` session is the owner's positions inside its listed markets and tier cap,
//! not only the float. Without `manage_all` it is the positions the session itself opened.

use anchor_lang::prelude::*;

use crate::ZkError;

pub const ZK_SESSION_SEED: &[u8] = b"zksess";
pub const ZK_SESSION_FLOAT_SEED: &[u8] = b"zksessfloat";

/// At most this many markets per session.
pub const SESSION_MAX_MARKETS: usize = 4;
/// The longest a session may last: about 7 days of 400 ms slots.
pub const SESSION_MAX_SLOTS: u64 = 1_512_000;

#[account]
#[derive(InitSpace)]
pub struct ZkSession {
    pub owner: Pubkey,
    pub session_key: Pubkey,
    /// The float's mint; only markets of this mint can be opened on.
    pub mint: Pubkey,
    #[max_len(4)]
    pub markets: Vec<Pubkey>,
    /// Highest tier index a session open may use.
    pub max_tier_index: u8,
    pub max_opens: u16,
    pub opens: u16,
    /// The first slot at which the session no longer works.
    pub expiry_slot: u64,
    pub bump: u8,
    pub float_bump: u8,
    /// The owner opted in to the key acting on positions it did not open (default false).
    pub manage_all: bool,
    /// The slot `create_session` ran in; session instructions must name it (see the module docs).
    pub created_slot: u64,
}

/// Where the opener tail starts: right after the discriminator and the `ZkAccount` fields.
///
/// This is fixed at 451 for good. Live accounts are exactly this long and are read as `ZkAccount` with Borsh, which
/// ignores trailing bytes but fails on missing ones, so adding a field to `ZkAccount` would make every live account
/// unreadable and would misplace every tail. A future layout change needs a migration instead (or uses the struct's
/// reserved bytes).
pub const OPENER_TAIL_AT: usize = 451;
const _: () = assert!(OPENER_TAIL_AT == 8 + <crate::ZkAccount as anchor_lang::Space>::INIT_SPACE);

/// Bytes after a `ZkAccount`'s fields on an account a session opened: session PDA (32) then its `created_slot` (8).
pub const OPENER_TAIL_LEN: usize = 40;

/// Who opened a position: the session PDA and the slot that session was created in.
pub type Opener = (Pubkey, u64);

/// Reads the opener tail from an account's raw data (with its 8-byte discriminator). Accounts without the tail
/// (owner-opened, or created before the tail existed) have no opener.
pub fn read_opener(data: &[u8]) -> Option<Opener> {
    let at = OPENER_TAIL_AT;
    let tail = data.get(at..at + OPENER_TAIL_LEN)?;
    let key = Pubkey::new_from_array(tail[..32].try_into().ok()?);
    if key == Pubkey::default() {
        return None;
    }
    Some((key, u64::from_le_bytes(tail[32..].try_into().ok()?)))
}

/// Checks the terms the owner asks for in `create_session`.
pub fn check_session_terms(
    owner: &Pubkey,
    session_key: &Pubkey,
    markets: &[Pubkey],
    max_opens: u16,
    expiry_slot: u64,
    float: u64,
    now_slot: u64,
) -> Result<()> {
    require!(*session_key != *owner && *session_key != Pubkey::default(), ZkError::SessionBadKey);
    require!(!markets.is_empty() && markets.len() <= SESSION_MAX_MARKETS, ZkError::SessionBadTerms);
    for (i, m) in markets.iter().enumerate() {
        require!(*m != Pubkey::default(), ZkError::SessionBadTerms);
        require!(!markets[..i].contains(m), ZkError::SessionBadTerms);
    }
    require!(max_opens > 0 && float > 0, ZkError::SessionBadTerms);
    require!(
        expiry_slot > now_slot && expiry_slot - now_slot <= SESSION_MAX_SLOTS,
        ZkError::SessionBadExpiry
    );
    Ok(())
}

impl ZkSession {
    pub fn check_live(&self, slot: u64) -> Result<()> {
        require!(slot < self.expiry_slot, ZkError::SessionExpired);
        Ok(())
    }

    /// A signed request names the slot its session was created in; a re-created session has another.
    pub fn check_created(&self, created_slot: u64) -> Result<()> {
        require!(self.created_slot == created_slot, ZkError::SessionStale);
        Ok(())
    }

    /// Checks that this session (the PDA `me`) may act on `a`: the position is inside the listed markets and
    /// the tier cap, and the session opened it unless the owner allowed `manage_all`.
    pub fn check_manage(&self, me: &Pubkey, a: &crate::ZkAccount, opener: Option<Opener>) -> Result<()> {
        require!(self.markets.contains(&a.market), ZkError::SessionMarketNotListed);
        require!(a.tier_index <= self.max_tier_index, ZkError::SessionTierTooHigh);
        require!(self.manage_all || opener == Some((*me, self.created_slot)), ZkError::SessionNotOpener);
        Ok(())
    }

    /// Checks one open against the terms and counts it.
    pub fn take_open(&mut self, market: &Pubkey, tier_index: u8, slot: u64) -> Result<()> {
        self.check_live(slot)?;
        require!(self.markets.contains(market), ZkError::SessionMarketNotListed);
        require!(tier_index <= self.max_tier_index, ZkError::SessionTierTooHigh);
        require!(self.opens < self.max_opens, ZkError::SessionOpensUsed);
        self.opens += 1;
        Ok(())
    }
}

/// Whether sessions can be started (`create_session`, `request_open_session`): only in a devnet build.
pub const SESSIONS_ENABLED: bool = cfg!(feature = "devnet");

/// Refuses where sessions are off. Only the two instructions that put money into a session call it: refresh, close, settle and
/// revoke always work, so nothing a session holds or opened can be left behind.
pub fn check_sessions_enabled(enabled: bool) -> Result<()> {
    require!(enabled, crate::ZkError::SessionsDisabled);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn k(b: u8) -> Pubkey {
        Pubkey::new_from_array([b; 32])
    }

    fn code(r: Result<()>) -> u32 {
        match r {
            Err(Error::AnchorError(e)) => e.error_code_number,
            other => panic!("expected an error, got {other:?}"),
        }
    }

    fn err(e: ZkError) -> u32 {
        anchor_lang::error::ERROR_CODE_OFFSET + e as u32
    }

    fn session() -> ZkSession {
        ZkSession {
            owner: k(1),
            session_key: k(2),
            mint: k(3),
            markets: vec![k(10), k(11)],
            max_tier_index: 1,
            max_opens: 2,
            opens: 0,
            expiry_slot: 100,
            bump: 255,
            float_bump: 254,
            manage_all: false,
            created_slot: 7,
        }
    }

    /// `ZkAccount`s are 8 + 443 = 451 bytes, and the opener tail sits right after them, at 451..491. Any change to
    /// `ZkAccount`'s size breaks this on purpose: it would make every live account unreadable (see `OPENER_TAIL_AT`).
    #[test]
    fn zk_account_layout_is_pinned_to_the_live_devnet_size() {
        assert_eq!(<crate::ZkAccount as anchor_lang::Space>::INIT_SPACE, 443);
        assert_eq!(OPENER_TAIL_AT, 451);
        assert_eq!(OPENER_TAIL_AT + OPENER_TAIL_LEN, 491);
    }

    #[test]
    fn terms_accept_a_normal_session() {
        check_session_terms(&k(1), &k(2), &[k(10)], 1, 101, 1, 100).unwrap();
        check_session_terms(&k(1), &k(2), &[k(10), k(11), k(12), k(13)], 5, 100 + SESSION_MAX_SLOTS, 7, 100).unwrap();
    }

    #[test]
    fn terms_refuse_bad_keys() {
        assert_eq!(code(check_session_terms(&k(1), &k(1), &[k(10)], 1, 101, 1, 100)), err(ZkError::SessionBadKey));
        assert_eq!(code(check_session_terms(&k(1), &Pubkey::default(), &[k(10)], 1, 101, 1, 100)), err(ZkError::SessionBadKey));
    }

    #[test]
    fn terms_refuse_bad_markets_and_caps() {
        let bad = err(ZkError::SessionBadTerms);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[], 1, 101, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10), k(11), k(12), k(13), k(14)], 1, 101, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10), k(10)], 1, 101, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[Pubkey::default()], 1, 101, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10)], 0, 101, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10)], 1, 101, 0, 100)), bad);
    }

    #[test]
    fn terms_refuse_bad_expiry() {
        let bad = err(ZkError::SessionBadExpiry);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10)], 1, 100, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10)], 1, 99, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10)], 1, 101 + SESSION_MAX_SLOTS, 1, 100)), bad);
    }

    #[test]
    fn opens_respect_every_cap() {
        let mut s = session();
        assert_eq!(code(s.take_open(&k(12), 0, 5)), err(ZkError::SessionMarketNotListed));
        assert_eq!(code(s.take_open(&k(10), 2, 5)), err(ZkError::SessionTierTooHigh));
        assert_eq!(s.opens, 0);
        s.take_open(&k(10), 1, 5).unwrap();
        s.take_open(&k(11), 0, 5).unwrap();
        assert_eq!(code(s.take_open(&k(10), 0, 5)), err(ZkError::SessionOpensUsed));
        assert_eq!(s.opens, 2);
    }

    #[test]
    fn nothing_works_from_the_expiry_slot() {
        let mut s = session();
        s.check_live(99).unwrap();
        assert_eq!(code(s.check_live(100)), err(ZkError::SessionExpired));
        assert_eq!(code(s.take_open(&k(10), 0, 100)), err(ZkError::SessionExpired));
        assert_eq!(s.opens, 0);
    }

    #[test]
    fn sessions_start_only_where_enabled() {
        assert_eq!(SESSIONS_ENABLED, cfg!(feature = "devnet"));
        assert!(check_sessions_enabled(true).is_ok());
        assert_eq!(check_sessions_enabled(false).unwrap_err(), error!(crate::ZkError::SessionsDisabled));
    }

    /// The disabled branch cannot be compiled today (this program builds only with `devnet`), so the two call sites are checked in the source.
    #[test]
    fn starting_a_session_is_gated_and_managing_one_is_not() {
        let src = include_str!("lib.rs");
        let body = |name: &str| {
            let at = src.find(&format!("pub fn {name}(")).unwrap();
            &src[at..at + src[at..].find("\n    }\n").unwrap()]
        };
        for name in ["create_session", "request_open_session"] {
            assert!(body(name).contains("check_sessions_enabled(SESSIONS_ENABLED)?;"), "{name}");
        }
        for name in ["revoke_session", "refresh_session", "request_close_session", "settle_session"] {
            assert!(!body(name).contains("check_sessions_enabled"), "{name}");
        }
    }
}
