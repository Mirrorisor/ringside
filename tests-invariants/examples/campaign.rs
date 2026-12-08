//! Long fuzz campaign over every profile, multi-threaded, deterministic per (seed, thread).
//! Known F1 hits are counted (RunOpts::tolerate_known), known F2/F3 panic inputs are kept out of
//! the generators (strategies::known_panic). Any other failure (invariant or panic) is shrunk and
//! written to `<out>/new-break-<profile>-<thread>-<n>.txt`.
//!
//! cargo run --release --example campaign -- <scenarios> <threads> <max_blocks> <seed> <out_dir>
use std::io::Write;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use proptest::strategy::{Strategy, ValueTree};
use proptest::test_runner::{Config, RngAlgorithm, TestRng, TestRunner};
use ringside_invariants::plaintext::PlaintextEngine;
use ringside_invariants::strategies::*;

fn check(s: &Setup, o: &[Op]) -> Result<ringside_invariants::invariants::Ledger, String> {
    let opts = RunOpts { tolerate_known: true, ..Default::default() };
    match catch_unwind(AssertUnwindSafe(|| run(PlaintextEngine::new(), s, o, &opts))) {
        Ok(r) => r,
        Err(p) => Err(format!("PANIC: {}", p.downcast_ref::<String>().cloned().or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default())),
    }
}

/// Same failure class (first token of the invariant id) so shrinking doesn't wander to another bug.
fn class(e: &str) -> String {
    let i = e.find("INV-").or_else(|| e.find("PANIC")).unwrap_or(0);
    e[i..].split([' ', ':']).next().unwrap_or("").to_string()
}

fn shrink<T: ValueTree<Value = (Setup, Vec<Op>)>>(mut tree: T, want: &str) -> (Setup, Vec<Op>, String) {
    let fails = |v: &(Setup, Vec<Op>)| check(&v.0, &v.1).err().filter(|e| class(e) == want);
    let mut last = tree.current();
    for _ in 0..20_000 {
        let cur = tree.current();
        if fails(&cur).is_some() {
            last = cur;
            if !tree.simplify() { break; }
        } else if !tree.complicate() { break; }
    }
    let (s, mut o) = last;
    loop {
        let n = o.len();
        let mut j = 0;
        while j < o.len() {
            let mut t = o.clone();
            t.remove(j);
            if fails(&(s.clone(), t.clone())).is_some() { o = t } else { j += 1 }
        }
        if o.len() == n { break; }
    }
    let msg = fails(&(s.clone(), o.clone())).unwrap_or_default();
    (s, o, msg)
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let total: u64 = a.get(1).and_then(|v| v.parse().ok()).unwrap_or(10_000);
    let threads: u64 = a.get(2).and_then(|v| v.parse().ok()).unwrap_or(4);
    let max_blocks: usize = a.get(3).and_then(|v| v.parse().ok()).unwrap_or(120);
    let seed: u64 = a.get(4).and_then(|v| v.parse().ok()).unwrap_or(1);
    let out = a.get(5).cloned().unwrap_or_else(|| "/tmp".into());
    std::panic::set_hook(Box::new(|_| {})); // panics are reported through check()
    let t0 = Instant::now();
    let done = Arc::new(AtomicU64::new(0));
    #[derive(Default)]
    struct Agg { ops: u64, fills: u64, closes: u64, liqs: u64, adls: u64, ins: u64, adlm: u64, mtm: u64, f1: u64, f1_runs: u64, newb: u64, dust_n: u64, dust_tf: u64, dust_max: f64, reveals: u64 }
    let agg: Vec<Arc<Mutex<Agg>>> = PROFILES.iter().map(|_| Arc::new(Mutex::new(Agg::default()))).collect();
    let mut hs = vec![];
    for th in 0..threads {
        let (done, agg, out) = (done.clone(), agg.clone(), out.clone());
        hs.push(std::thread::spawn(move || {
            let mut key = [0u8; 32];
            key[..8].copy_from_slice(&seed.to_le_bytes());
            key[8..16].copy_from_slice(&th.to_le_bytes());
            let mut runner = TestRunner::new_with_rng(Config::default(), TestRng::from_seed(RngAlgorithm::ChaCha, &key));
            let strats: Vec<_> = PROFILES.iter().map(|p| profile_strategy(max_blocks, *p).boxed()).collect();
            let mut i = 0u64;
            loop {
                let n = done.fetch_add(1, Relaxed);
                if n >= total { break; }
                let pi = (i as usize) % PROFILES.len();
                i += 1;
                let tree = strats[pi].new_tree(&mut runner).unwrap();
                let (s, o) = tree.current();
                match check(&s, &o) {
                    Ok(l) => {
                        let mut g = agg[pi].lock().unwrap();
                        g.ops += l.ops_total; g.fills += l.fee_splits; g.closes += l.closes; g.liqs += l.liquidations; g.adls += l.adls;
                        g.ins += l.insurance_spends; g.adlm += l.adl_mode_states; g.mtm += l.insolvent_mtm_states; g.reveals += l.reveals;
                        let f1 = l.known.get("F1").copied().unwrap_or(0);
                        g.f1 += f1; g.f1_runs += (f1 > 0) as u64;
                        g.dust_n += l.dust.settlements; g.dust_tf += l.dust.trader_favoured; g.dust_max = g.dust_max.max(l.dust.max_trader_dust);
                    }
                    Err(e) => {
                        let c = class(&e);
                        let (s2, o2, msg) = shrink(tree, &c);
                        let k = { let mut g = agg[pi].lock().unwrap(); g.newb += 1; g.newb };
                        let path = format!("{out}/new-break-{:?}-{th}-{k}.txt", PROFILES[pi]);
                        let mut f = std::fs::File::create(&path).unwrap();
                        writeln!(f, "profile {:?} thread {th} seed {seed}\noriginal: {e}\nshrunk: {msg}\nsetup = {s2:?}\nops ({}) = {o2:#?}", PROFILES[pi], o2.len()).unwrap();
                        println!("NEW BREAK [{:?}] {msg} -> {path}", PROFILES[pi]);
                    }
                }
                if n % 20_000 == 0 && n > 0 { println!("progress {n}/{total} after {:.0}s", t0.elapsed().as_secs_f64()); }
            }
        }));
    }
    for h in hs { h.join().unwrap(); }
    println!("campaign: {total} scenarios, {threads} threads, max_blocks {max_blocks}, seed {seed}, {:.1}s", t0.elapsed().as_secs_f64());
    for (pi, g) in agg.iter().enumerate() {
        let g = g.lock().unwrap();
        println!("{:<10?} ops {} fills {} closes {} liquidations {} adl {} insurance-spends {} adl-mode-states {} mtm-insolvent-states {} known-F1 hits {} (runs {}) NEW {} | dust {} checked, {} trader-favoured, max {:.3}",
            PROFILES[pi], g.ops, g.fills, g.closes, g.liqs, g.adls, g.ins, g.adlm, g.mtm, g.f1, g.f1_runs, g.newb, g.dust_n, g.dust_tf, g.dust_max);
    }
}
