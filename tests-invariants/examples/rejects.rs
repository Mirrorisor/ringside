use std::collections::BTreeMap;
use proptest::strategy::{Strategy, ValueTree};
use proptest::test_runner::TestRunner;
use ringside_invariants::engine::*;
use ringside_invariants::plaintext::PlaintextEngine;
use ringside_invariants::strategies::*;
fn main() {
    let mut runner = TestRunner::deterministic();
    let strat = scenario_strategy(120);
    let mut tally: BTreeMap<String, u64> = BTreeMap::new();
    for _ in 0..300 {
        let (setup, seq) = strat.new_tree(&mut runner).unwrap().current();
        let mut e = PlaintextEngine::new();
        let mut l = Default::default();
        init(&mut e, &setup, &mut l);
        for op in &seq {
            match *op {
                Op::Open { trader, market, side, collateral, lev_x10, .. } => {
                    let size = ((collateral as u128 * lev_x10 as u128) / 10) as u64;
                    let acc = if side == 0 { u128::MAX } else { 1 };
                    let k = match e.request_order(OrderReq { trader, market, side, kind: 0, collateral, size_usd: size.max(1), acceptable_price_q64: acc }) {
                        Err(EngineError::Reverted(m)) => format!("req:{}", &m[..m.len().min(40)]),
                        _ => { e.advance(2); match e.execute_order(KEEPER, trader, market, side) { Ok(o) => format!("{o:?}").chars().take(12).collect(), Err(EngineError::Reverted(m)) => format!("exec:{}", m.split(['(', ' ']).next().unwrap_or("")), Err(x) => format!("{x:?}") } }
                    };
                    *tally.entry(k).or_default() += 1;
                }
                _ => { apply(&mut e, op); }
            }
        }
    }
    for (k, v) in tally { println!("{v:7} {k}"); }
}
