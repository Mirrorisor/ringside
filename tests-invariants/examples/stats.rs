//! Coverage probe: runs N random scenarios through the plaintext engine and prints what the
//! sequences actually exercised. `cargo run --release --example stats -- 2000 120`
use proptest::strategy::{Strategy, ValueTree};
use proptest::test_runner::TestRunner;
use ringside_invariants::plaintext::PlaintextEngine;
use ringside_invariants::strategies::*;

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let n: usize = a.get(1).and_then(|v| v.parse().ok()).unwrap_or(500);
    let max_ops: usize = a.get(2).and_then(|v| v.parse().ok()).unwrap_or(120);
    let mut runner = TestRunner::deterministic();
    let strat = scenario_strategy(max_ops);
    let (mut ops, mut fills, mut closes, mut liqs, mut adls, mut ins, mut adlm, mut mtm, mut fail) = (0, 0, 0, 0, 0, 0, 0, 0, 0);
    let (mut dust_n, mut dust_tf, mut dust_max) = (0u64, 0u64, 0f64);
    for _ in 0..n {
        let (setup, seq) = strat.new_tree(&mut runner).unwrap().current();
        match run(PlaintextEngine::new(), &setup, &seq, &RunOpts::default()) {
            Ok(l) => {
                ops += l.ops; fills += l.fee_splits; closes += l.closes; liqs += l.liquidations; adls += l.adls;
                ins += l.insurance_spends; adlm += l.adl_mode_states; mtm += l.insolvent_mtm_states;
                dust_n += l.dust.settlements; dust_tf += l.dust.trader_favoured; dust_max = dust_max.max(l.dust.max_trader_dust);
            }
            Err(e) => { fail += 1; if fail <= 3 { println!("FAIL: {e}"); } }
        }
    }
    println!("scenarios {n} ops {ops} fee-paying fills {fills} closes {closes} liquidations {liqs} adl {adls} insurance-spends {ins} adl-mode-states {adlm} mtm-insolvent-states {mtm} failures {fail}");
    println!("settlement dust: {dust_n} checked, {dust_tf} trader-favoured (max {dust_max:.4} micro-USDC)");
}
