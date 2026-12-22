//! CR-07: the rent payer recorded after a perps `Position`. New positions are 162 bytes with the payer in the 32 bytes after the
//! 130-byte position; older positions are 130 bytes and read as having no recorded payer (rent goes to the owner).
//! Case counts: `PROPTEST_CASES` (default 10_000 here).

use proptest::prelude::*;
use ringside_perps as rp;

fn cases() -> u32 {
    std::env::var("PROPTEST_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(10_000)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), ..ProptestConfig::default() })]

    /// Any account at least 162 bytes long reads its payer from bytes 130..162 (none if those are zero), whatever the position
    /// bytes and any trailing bytes hold; anything shorter reads as no payer.
    #[test]
    fn rent_payer_is_read_from_the_tail_only(body in prop::collection::vec(any::<u8>(), rp::POSITION_LEN), payer in any::<[u8; 32]>(), extra in prop::collection::vec(any::<u8>(), 0..64), cut in 0usize..rp::POSITION_PAYER_LEN) {
        prop_assert_eq!(rp::POSITION_LEN, 130);
        prop_assert_eq!(rp::POSITION_LEN_WITH_PAYER, 162);
        let mut data = body.clone();
        data.extend_from_slice(&payer);
        data.extend_from_slice(&extra);
        let want = (payer != [0u8; 32]).then(|| anchor_lang::prelude::Pubkey::new_from_array(payer));
        prop_assert_eq!(rp::position_rent_payer(&data), want);
        // A legacy 130-byte position, or one cut anywhere inside the tail, has no recorded payer.
        prop_assert_eq!(rp::position_rent_payer(&body), None);
        prop_assert_eq!(rp::position_rent_payer(&data[..rp::POSITION_LEN + cut]), None);
    }
}
