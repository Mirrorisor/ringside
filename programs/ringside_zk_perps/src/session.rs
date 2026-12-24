//! Session keys: a short-lived key the owner hands to an app or a bot, with a float of USDC it may trade.
//!
//! The owner signs `create_session` once. It stores the session's terms in `["zksess", owner, session_key]`
//! and moves the float into a token account owned by that PDA (`["zksessfloat", session]`). From then on the
//! session key alone can, until `expiry_slot`:
//!
//! - open positions for the owner (`request_open_session`), on the listed markets only, at tier indexes up to
//!   `max_tier_index`, taking at most `max_per_open` from the float each time (open fee included), at most
//!   `max_opens` times. The session key pays the new account's rent; `close_account` still returns it to the owner.
//! - refresh and settle the owner's positions that this session opened (`refresh_session`, `settle_session`), on
//!   the listed markets at tiers up to `max_tier_index`. An owner who set `manage_all` extends these two to
//!   positions the session did not open; both need a proof, so the key can use it only if it was also given the
//!   opening. A settlement pays only into the owner's associated token account for the market's mint.
//! - ask to close positions this session opened (`request_close_session`). A close request needs no proof, so
//!   `manage_all` does not extend to it.
//!
//! Opening, refreshing, asking to close and settling all need a market of the float's mint.
//!
//! Every instruction that acts on a session, except `disable_session`, names the slot the session was created in, so
//! a request signed (for example with a durable nonce) before the session was revoked and re-created cannot land
//! afterwards.
//!
//! Every position it opens belongs to the owner (`account.owner == session.owner`), so fills, refunds,
//! forfeits and settlements behave exactly as for a position the owner opened, and refunds go to the owner.
//! The session key can never withdraw LP capital, close accounts, set a refresh delegate or touch the keyring:
//! those instructions take the owner as a signer, and the session key is never the owner.
//!
//! Which session opened a position is recorded in a 40-byte tail after the `ZkAccount` fields (the session PDA,
//! then its `created_slot`), written only on accounts `request_open_session` creates. The client derives the keys
//! those positions are opened with from the owner's secret, the session PDA and `created_slot`, so the owner can
//! open them again.
//! A session of a later grant of the same key (another `created_slot`) never matches an earlier tail.
//!
//! Ending a session: `disable_session` (owner only) stops the key at once and moves nothing. `revoke_session` (owner
//! or session key, not in the creation slot, which is what makes `created_slot` unique per grant) returns the float
//! and rent to the owner and closes the session; signed by the session key it pays only the owner's associated
//! account. Both read only the leading fields (`SessionHead`), so a later layout that keeps them can still be ended.
//!
//! An expired or disabled session can do nothing but be revoked. A leaked session key can spend the whole float
//! on positions only it can open, so the owner cannot settle them and they end up with the pool or forfeited, and it
//! can ask to close the positions its grant opened; one not settled in time is swept to the LP.

use anchor_lang::prelude::*;

use crate::ZkError;

pub const ZK_SESSION_SEED: &[u8] = b"zksess";
pub const ZK_SESSION_FLOAT_SEED: &[u8] = b"zksessfloat";

/// At most this many markets per session.
pub const SESSION_MAX_MARKETS: usize = 4;
/// The longest a session may last: about 7 days of 400 ms slots.
pub const SESSION_MAX_SLOTS: u64 = 1_512_000;

/// The session layout this build writes. A later layout takes the next number and uses `reserved`, or grows after it.
pub const SESSION_VERSION: u8 = 1;

/// Every field is at a fixed offset (pinned by a test). Revoke and disable read only the leading fields, by position
/// (`SessionHead`), so those must never move.
#[account]
#[derive(InitSpace)]
pub struct ZkSession {
    pub version: u8,
    pub bump: u8,
    pub float_bump: u8,
    pub owner: Pubkey,
    pub session_key: Pubkey,
    /// The float's mint; the session acts only on markets of this mint.
    pub mint: Pubkey,
    /// The slot `create_session` ran in; session instructions must name it (see the module docs).
    pub created_slot: u64,
    /// The first slot at which the session no longer works. `disable_session` sets it to 0.
    pub expiry_slot: u64,
    /// Highest tier index a session open may use.
    pub max_tier_index: u8,
    pub max_opens: u16,
    pub opens: u16,
    /// The owner opted in to the key refreshing and settling positions it did not open (default false).
    pub manage_all: bool,
    /// The most one open may take from the float, open fee included.
    pub max_per_open: u64,
    pub market_count: u8,
    /// The first `market_count` entries are the listed markets; the rest are zero.
    pub markets: [Pubkey; SESSION_MAX_MARKETS],
    pub reserved: [u8; 32],
}

/// Where `expiry_slot` sits in the account data (after the discriminator).
pub const SESSION_EXPIRY_AT: usize = 115;
/// The leading bytes of a session that `SessionHead` reads: everything before `expiry_slot`.
pub const SESSION_HEAD_LEN: usize = SESSION_EXPIRY_AT;

/// The leading fields of a session account, read by position, so that revoke and disable depend on nothing after them.
pub struct SessionHead {
    pub bump: u8,
    pub float_bump: u8,
    pub owner: Pubkey,
    pub session_key: Pubkey,
    pub created_slot: u64,
}

impl SessionHead {
    /// Reads a session of any version this build knows. The caller checks the account's program owner.
    pub fn read(data: &[u8]) -> Result<Self> {
        require!(data.len() >= SESSION_HEAD_LEN, anchor_lang::error::ErrorCode::AccountDidNotDeserialize);
        require!(&data[..8] == ZkSession::DISCRIMINATOR, anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch);
        require!((1..=SESSION_VERSION).contains(&data[8]), ZkError::SessionUnknownVersion);
        let key = |at: usize| Pubkey::new_from_array(data[at..at + 32].try_into().unwrap());
        Ok(Self {
            bump: data[9],
            float_bump: data[10],
            owner: key(11),
            session_key: key(43),
            created_slot: u64::from_le_bytes(data[107..115].try_into().unwrap()),
        })
    }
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
    max_per_open: u64,
    now_slot: u64,
) -> Result<()> {
    require!(*session_key != *owner && *session_key != Pubkey::default(), ZkError::SessionBadKey);
    require!(!markets.is_empty() && markets.len() <= SESSION_MAX_MARKETS, ZkError::SessionBadTerms);
    for (i, m) in markets.iter().enumerate() {
        require!(*m != Pubkey::default(), ZkError::SessionBadTerms);
        require!(!markets[..i].contains(m), ZkError::SessionBadTerms);
    }
    require!(max_opens > 0 && float > 0 && max_per_open > 0, ZkError::SessionBadTerms);
    require!(
        expiry_slot > now_slot && expiry_slot - now_slot <= SESSION_MAX_SLOTS,
        ZkError::SessionBadExpiry
    );
    Ok(())
}

impl ZkSession {
    /// The markets this session may act on.
    pub fn listed(&self) -> &[Pubkey] {
        &self.markets[..(self.market_count as usize).min(SESSION_MAX_MARKETS)]
    }

    pub fn check_live(&self, slot: u64) -> Result<()> {
        require!(slot < self.expiry_slot, ZkError::SessionExpired);
        Ok(())
    }

    /// A signed request names the slot its session was created in; a re-created session has another.
    pub fn check_created(&self, created_slot: u64) -> Result<()> {
        require!(self.created_slot == created_slot, ZkError::SessionStale);
        Ok(())
    }

    /// Whether this grant of the session (the PDA `me`) opened the position with this opener tail.
    pub fn check_opener(&self, me: &Pubkey, opener: Option<Opener>) -> Result<()> {
        require!(opener == Some((*me, self.created_slot)), ZkError::SessionNotOpener);
        Ok(())
    }

    /// Checks that this session (the PDA `me`) may act on `a`: the position is inside the listed markets and
    /// the tier cap, and the session opened it unless the owner allowed `manage_all`. Asking to close needs
    /// `check_opener` as well.
    pub fn check_manage(&self, me: &Pubkey, a: &crate::ZkAccount, opener: Option<Opener>) -> Result<()> {
        require!(self.listed().contains(&a.market), ZkError::SessionMarketNotListed);
        require!(a.tier_index <= self.max_tier_index, ZkError::SessionTierTooHigh);
        if !self.manage_all {
            self.check_opener(me, opener)?;
        }
        Ok(())
    }

    /// Checks one open against the terms and counts it.
    pub fn take_open(&mut self, market: &Pubkey, tier_index: u8, amount: u64, slot: u64) -> Result<()> {
        self.check_live(slot)?;
        require!(self.listed().contains(market), ZkError::SessionMarketNotListed);
        require!(tier_index <= self.max_tier_index, ZkError::SessionTierTooHigh);
        require!(amount <= self.max_per_open, ZkError::SessionAmountTooHigh);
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

    fn layout_sample() -> Vec<u8> {
        let mut data = Vec::new();
        session().try_serialize(&mut data).unwrap();
        data
    }

    fn session() -> ZkSession {
        ZkSession {
            version: SESSION_VERSION,
            owner: k(1),
            session_key: k(2),
            mint: k(3),
            max_per_open: 500,
            market_count: 2,
            markets: [k(10), k(11), Pubkey::default(), Pubkey::default()],
            reserved: [0; 32],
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

    /// Offsets are part of the deployed format: revoke and disable read the fields up to `expiry_slot` by position.
    #[test]
    fn zk_session_layout_is_pinned() {
        assert_eq!(ZkSession::INIT_SPACE, 290);
        assert_eq!((SESSION_VERSION, SESSION_EXPIRY_AT, SESSION_HEAD_LEN), (1, 115, 115));
        let head = SessionHead::read(&layout_sample()[..SESSION_HEAD_LEN]).unwrap();
        assert_eq!((head.bump, head.float_bump, head.owner, head.session_key, head.created_slot), (255, 254, k(1), k(2), 7));
        let data = layout_sample();
        assert_eq!(data.len(), 298);
        assert_eq!(&data[..8], ZkSession::DISCRIMINATOR);
        assert_eq!((data[8], data[9], data[10]), (1, 255, 254), "version, bump, float_bump");
        assert_eq!(data[11..43], [1; 32], "owner");
        assert_eq!(data[43..75], [2; 32], "session_key");
        assert_eq!(data[75..107], [3; 32], "mint");
        assert_eq!(data[107..115], 7u64.to_le_bytes(), "created_slot");
        assert_eq!(data[115..123], 100u64.to_le_bytes(), "expiry_slot");
        assert_eq!(data[123], 1, "max_tier_index");
        assert_eq!(data[124..128], [2, 0, 0, 0], "max_opens, opens");
        assert_eq!(data[128], 0, "manage_all");
        assert_eq!(data[129..137], 500u64.to_le_bytes(), "max_per_open");
        assert_eq!(data[137], 2, "market_count");
        assert_eq!(data[138..170], [10; 32]);
        assert_eq!(data[170..202], [11; 32]);
        assert_eq!(data[202..266], [0; 64]);
        assert_eq!(data[266..298], [0; 32], "reserved");
    }

    #[test]
    fn terms_accept_a_normal_session() {
        check_session_terms(&k(1), &k(2), &[k(10)], 1, 101, 1, 1, 100).unwrap();
        check_session_terms(&k(1), &k(2), &[k(10), k(11), k(12), k(13)], 5, 100 + SESSION_MAX_SLOTS, 7, 1, 100).unwrap();
    }

    #[test]
    fn terms_refuse_bad_keys() {
        assert_eq!(code(check_session_terms(&k(1), &k(1), &[k(10)], 1, 101, 1, 1, 100)), err(ZkError::SessionBadKey));
        assert_eq!(code(check_session_terms(&k(1), &Pubkey::default(), &[k(10)], 1, 101, 1, 1, 100)), err(ZkError::SessionBadKey));
    }

    #[test]
    fn terms_refuse_bad_markets_and_caps() {
        let bad = err(ZkError::SessionBadTerms);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[], 1, 101, 1, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10), k(11), k(12), k(13), k(14)], 1, 101, 1, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10), k(10)], 1, 101, 1, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[Pubkey::default()], 1, 101, 1, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10)], 0, 101, 1, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10)], 1, 101, 0, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10)], 1, 101, 1, 0, 100)), bad);
    }

    #[test]
    fn terms_refuse_bad_expiry() {
        let bad = err(ZkError::SessionBadExpiry);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10)], 1, 100, 1, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10)], 1, 99, 1, 1, 100)), bad);
        assert_eq!(code(check_session_terms(&k(1), &k(2), &[k(10)], 1, 101 + SESSION_MAX_SLOTS, 1, 1, 100)), bad);
    }

    #[test]
    fn opens_respect_every_cap() {
        let mut s = session();
        assert_eq!(code(s.take_open(&k(12), 0, 500, 5)), err(ZkError::SessionMarketNotListed));
        assert_eq!(code(s.take_open(&k(10), 2, 500, 5)), err(ZkError::SessionTierTooHigh));
        assert_eq!(code(s.take_open(&k(10), 1, 501, 5)), err(ZkError::SessionAmountTooHigh));
        assert_eq!(s.opens, 0);
        s.take_open(&k(10), 1, 500, 5).unwrap();
        s.take_open(&k(11), 0, 500, 5).unwrap();
        assert_eq!(code(s.take_open(&k(10), 0, 500, 5)), err(ZkError::SessionOpensUsed));
        assert_eq!(s.opens, 2);
    }

    #[test]
    fn nothing_works_from_the_expiry_slot() {
        let mut s = session();
        s.check_live(99).unwrap();
        assert_eq!(code(s.check_live(100)), err(ZkError::SessionExpired));
        assert_eq!(code(s.take_open(&k(10), 0, 500, 100)), err(ZkError::SessionExpired));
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
