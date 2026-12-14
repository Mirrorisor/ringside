//! Session keys: a short-lived key the owner hands to an app or a bot, with a float of USDC it may trade.
//!
//! The owner signs `create_session` once. It stores the session's terms in `["zksess", owner, session_key]`
//! and moves the float into a token account owned by that PDA (`["zksessfloat", session]`). From then on the
//! session key alone can, until `expiry_slot`:
//!
//! - open positions for the owner (`request_open_session`), on the listed markets only, at tier indexes up to
//!   `max_tier_index`, at most `max_opens` times, paid from the float only. The session key pays the new
//!   account's rent; `close_account` still returns it to the owner, like any other account.
//! - refresh, ask to close and settle any of the owner's positions (`refresh_session`,
//!   `request_close_session`, `settle_session`). A settlement pays only into a token account the owner owns.
//!
//! Every position it opens belongs to the owner (`account.owner == session.owner`), so fills, refunds,
//! forfeits and settlements behave exactly as for a position the owner opened, and refunds go to the owner.
//! The session key can never withdraw LP capital, close accounts, set a refresh delegate or touch the keyring:
//! those instructions take the owner as a signer, and the session key is never the owner.
//!
//! `revoke_session` (owner or session key) returns whatever is left of the float and all rent to the owner.
//! An expired session can do nothing but be revoked. The most a leaked session key can cost the owner is the
//! float: tiers spent on positions that then lose or are forfeited.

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
        }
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
}
