//! Audit 15 Dec 2026: the BLS12-381 helpers refuse a G1 point that is on the curve but outside the prime-order subgroup.
use ringside_zk_perps::bls;

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

/// (4, sqrt(4^3 + 4)) is on y^2 = x^3 + 4 but r * P != O (checked in Python during the audit).
const P_UNCOMPRESSED: &str = "0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000040a989badd40d6212b33cffc3f3763e9bc760f988c9926b26da9dd85e928483446346b8ed00e1de5d5ea93e354abe706c";
const P_COMPRESSED: &str = "800000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004";

#[test]
fn g1_decompress_rejects_point_outside_subgroup() {
    let c: [u8; 48] = unhex(P_COMPRESSED).try_into().unwrap();
    assert!(bls::g1_decompress(&c).is_none(), "decompress must do the subgroup check");
}

#[test]
fn pairing_rejects_point_outside_subgroup() {
    let p: [u8; 96] = unhex(P_UNCOMPRESSED).try_into().unwrap();
    let g2 = ringside_zk_perps::vk::OPEN_VK.beta_g2;
    assert!(bls::pairing_is_one(&[p], &[g2]).is_none(), "pairing must do the subgroup check");
}
