//! Finds and shrinks a mark-to-market insolvency (INV-1s) with the deterministic runner.
//! `cargo run --release --example shrink_mtm -- <cases>`
use proptest::strategy::{Strategy, ValueTree};
use proptest::test_runner::TestRunner;
use ringside_invariants::plaintext::PlaintextEngine;
use ringside_invariants::strategies::*;

fn fails(s: &Setup, o: &[Op]) -> Option<String> {
    run(PlaintextEngine::new(), s, o, &RunOpts { strict_mtm: true, ..Default::default() }).err()
}

fn main() {
    let cases: usize = std::env::args().nth(1).and_then(|v| v.parse().ok()).unwrap_or(5000);
    let mut runner = TestRunner::deterministic();
    let strat = scenario_strategy(150);
    for i in 0..cases {
        let mut tree = strat.new_tree(&mut runner).unwrap();
        let (s, o) = tree.current();
        if fails(&s, &o).is_none() {
            continue;
        }
        println!("case {i} fails with {} ops; shrinking", o.len());
        // Standard proptest shrink loop (simplify while failing, complicate when it passes).
        let mut last = tree.current();
        let mut steps = 0;
        loop {
            steps += 1;
            if steps > 200_000 {
                break;
            }
            let cur = tree.current();
            if fails(&cur.0, &cur.1).is_some() {
                last = cur;
                if !tree.simplify() {
                    break;
                }
            } else if !tree.complicate() {
                break;
            }
        }
        let (s, mut o) = last;
        // Greedy op deletion on top.
        loop {
            let n = o.len();
            let mut j = 0;
            while j < o.len() {
                let mut t = o.clone();
                t.remove(j);
                if fails(&s, &t).is_some() { o = t } else { j += 1 }
            }
            if o.len() == n { break; }
        }
        println!("minimal: setup = {s:?}\nops ({}) = {o:#?}\n=> {}", o.len(), fails(&s, &o).unwrap_or_default());
        return;
    }
    println!("no break in {cases} cases");
}
