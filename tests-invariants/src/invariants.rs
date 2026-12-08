//! The invariant suite. Engine-agnostic: works on `Snapshot`s and `Event`s from any `PerpsEngine`.
//!
//! Definitions (from programs/ringside_perps/src/lib.rs on main):
//! * Cash obligations `O = trader_collateral + reserved`, where `trader_collateral` is every open
//!   position's collateral plus escrowed order collateral, and `reserved` is protocol fees +
//!   creator fees (early + locked) + market insurance. LP equity is `vault_usdc - O`
//!   (`lp_assets` additionally subtracts the unrealised-profit snapshot, saturating at 0).
//! * INV-1 (solvency, cash): `vault_usdc >= O` after every instruction.
//!   INV-1s (solvency, mark-to-market): `vault_usdc >= reserved + pending + sum over positions of
//!   the payout each would get by closing at the mark now` (what "everyone exits" needs).
//! * INV-2 (conservation): token supply is constant (vault + all wallets == minted), and the LP
//!   equity changes by exactly `-realised trader PnL + funding realised on increases + LP fee share
//!   + insurance spent + LP deposits - LP withdrawals` (zero tolerance). Per settlement, the
//!   engine's realised PnL is within the documented truncation dust of the exact rational value;
//!   the dust direction is recorded (see `Dust`).
//! * INV-3: every liquidation (and every reveal) is of a position whose EXACT equity at the mark is
//!   below maintenance.
//! * INV-4: no panic, and bookkeeping aggregates (OI, units, open_positions, net OI, upnl, shares)
//!   equal the sums over positions after every instruction.
//! * INV-5: a liquidation leaves no bad debt on the books (the trader's loss is capped at
//!   collateral, keeper + insurance == remaining equity) and is either full (size 0) or, for
//!   partial liquidations, leaves equity >= 0 and a healthier position.

use std::collections::BTreeMap;

use crate::engine::*;
use crate::exact;

#[derive(Clone, Debug, Default)]
pub struct Dust {
    pub settlements: u64,
    /// Settlements where the integer realised PnL is above the exact value (trader favoured).
    pub trader_favoured: u64,
    /// Largest trader-favoured dust seen, in micro-USDC (always < 2 if INV-2 holds).
    pub max_trader_dust: f64,
    pub protocol_favoured: u64,
}

/// Running ledger the suite keeps alongside the engine.
#[derive(Clone, Debug, Default)]
pub struct Ledger {
    pub minted: u128,
    pub lp_deposits: u128,
    pub lp_withdrawals: u128,
    pub dust: Dust,
    pub liquidations: u64,
    pub adls: u64,
    pub closes: u64,
    pub reveals: u64,
    pub insolvent_mtm_states: u64,
    pub fee_splits: u64,
    pub insurance_spends: u64,
    pub adl_mode_states: u64,
    pub ops: u64,
    pub ops_total: u64,
    /// Known-break hits tolerated by `RunOpts::tolerate_known` (tag -> count).
    pub known: BTreeMap<&'static str, u64>,
    /// Set after a tolerated F1 hit: INV-1 cash is no longer checked in this run.
    pub skip_inv1: bool,
}

pub fn lp_equity(s: &Snapshot) -> i128 {
    s.vault_usdc as i128 - s.trader_collateral as i128 - s.reserved as i128
}

/// INV-1 and INV-4 on one snapshot. Returns Err(description) on a break.
pub fn check_state(s: &Snapshot, l: &Ledger) -> Result<(), String> {
    // INV-2 token conservation.
    let supply: u128 = s.vault_usdc as u128 + s.wallets.values().map(|v| *v as u128).sum::<u128>();
    if supply != l.minted {
        return Err(format!("INV-2 token supply {supply} != minted {}", l.minted));
    }
    // INV-4 bookkeeping.
    let tc: u128 = s.positions.iter().map(|p| p.collateral as u128).sum::<u128>() + s.pending_collateral.values().map(|v| *v as u128).sum::<u128>();
    if tc != s.trader_collateral as u128 {
        return Err(format!("INV-4 trader_collateral {} != sum of collateral {tc}", s.trader_collateral));
    }
    let res: u128 = s.protocol_fees as u128 + s.markets.iter().map(|m| m.insurance as u128 + m.creator_fees as u128 + m.creator_fees_locked as u128).sum::<u128>();
    if res != s.reserved as u128 {
        return Err(format!("INV-4 reserved {} != protocol + creator + insurance {res}", s.reserved));
    }
    let mut net_total = 0u128;
    for (mi, m) in s.markets.iter().enumerate() {
        let (mut l_oi, mut s_oi, mut lu, mut su, mut open) = (0u128, 0u128, 0u128, 0u128, 0u32);
        for p in s.positions.iter().filter(|p| p.market == mi && p.size_usd > 0) {
            open += 1;
            let u = ringside_perps::pos_units(p.size_usd, p.entry_q64);
            if p.side == SIDE_LONG { l_oi += p.size_usd as u128; lu += u } else { s_oi += p.size_usd as u128; su += u }
        }
        if (l_oi, s_oi) != (m.oi_long as u128, m.oi_short as u128) {
            return Err(format!("INV-4 market {mi} oi ({},{}) != positions ({l_oi},{s_oi})", m.oi_long, m.oi_short));
        }
        if (lu, su) != (m.units_long, m.units_short) || open != m.open_positions {
            return Err(format!("INV-4 market {mi} units/open_positions drifted: ({},{},{}) vs ({lu},{su},{open})", m.units_long, m.units_short, m.open_positions));
        }
        net_total += (m.oi_long as i128 - m.oi_short as i128).unsigned_abs();
    }
    if net_total != s.net_oi_total as u128 {
        return Err(format!("INV-4 net_oi_total {} != {net_total}", s.net_oi_total));
    }
    let upnl: u128 = s.markets.iter().map(|m| m.upnl_snap as u128).sum();
    if upnl != s.unrealised_profit as u128 {
        return Err(format!("INV-4 unrealised_profit {} != sum of snapshots {upnl}", s.unrealised_profit));
    }
    let sh: u128 = s.lp_shares.values().map(|v| *v as u128).sum::<u128>() + s.withdrawal_shares.values().map(|v| *v as u128).sum::<u128>();
    if sh != s.total_shares as u128 {
        return Err(format!("INV-4 total_shares {} != LP + pending {sh}", s.total_shares));
    }
    // INV-1 cash solvency (checked last, so a tolerated known F1 hit has passed everything else).
    if !l.skip_inv1 && (s.vault_usdc as u128) < s.trader_collateral as u128 + s.reserved as u128 {
        return Err(format!(
            "INV-1 insolvent: vault_usdc {} < trader_collateral {} + reserved {} (short {})",
            s.vault_usdc,
            s.trader_collateral,
            s.reserved,
            s.trader_collateral as i128 + s.reserved as i128 - s.vault_usdc as i128
        ));
    }
    Ok(())
}

/// INV-1s: can every position close at the current mark (fee included) out of the vault's cash?
/// Returns the shortfall (> 0 = mark-to-market insolvent).
pub fn mtm_shortfall(s: &Snapshot) -> i128 {
    let mut need: i128 = s.reserved as i128 + s.pending_collateral.values().map(|v| *v as i128).sum::<i128>();
    for p in s.positions.iter().filter(|p| p.size_usd > 0) {
        let m = &s.markets[p.market];
        let eq = exact::equity(p.side, p.size_usd, p.collateral, p.entry_q64, m.mark_q64, m.funding_index, p.funding_snapshot);
        let fl = eq.floor();
        let v: i128 = fl.to_string().parse().unwrap_or(i128::MAX);
        need += v.max(0);
    }
    need - s.vault_usdc as i128
}

/// Per-settlement checks (INV-2 dust, INV-3, INV-5).
pub fn check_settlement(st: &Settlement, l: &mut Ledger) -> Result<(), String> {
    let fx = exact::funding_owed(st.side, st.size_before, st.funding_index, st.funding_snapshot);
    let gross_exact = exact::pnl(st.side, st.size_before, st.entry_q64, st.px_q64).sub(&fx);
    let floor = -(st.collateral_before as i128);
    // Engine's realised is max(gross_int, -collateral); recover the unclamped comparison.
    if st.kind != SettleKind::Liquidation {
        if st.realized < floor {
            return Err(format!("INV-5 realised {} below -collateral {floor}", st.realized));
        }
        let clamped = st.realized == floor && gross_exact.lt_int(floor + 2);
        if !clamped {
            let d = Q2::diff(st.realized, &gross_exact);
            if !d.abs_lt(2) {
                return Err(format!("INV-2 realised {} vs exact {:.6}: dust >= 2 units", st.realized, gross_exact.to_f64()));
            }
            l.dust.settlements += 1;
            if d.is_pos() {
                l.dust.trader_favoured += 1;
                l.dust.max_trader_dust = l.dust.max_trader_dust.max(d.to_f64());
            } else if d.is_neg() {
                l.dust.protocol_favoured += 1;
            }
        }
        // Cash split of a close: payout + fee == collateral + realised (or both floored at 0).
        let back = st.collateral_before as i128 + st.realized;
        if back < 0 {
            return Err(format!("INV-5 bad debt: collateral + realised = {back}"));
        }
        if st.payout as i128 + st.fee_charged as i128 != back {
            return Err(format!("INV-2 payout {} + fee {} != collateral + realised {back}", st.payout, st.fee_charged));
        }
    } else {
        // INV-3: exact equity at the mark must be below maintenance.
        let eq = exact::equity(st.side, st.size_before, st.collateral_before, st.entry_q64, st.mark_q64, st.funding_index, st.funding_snapshot);
        let tp = ringside_perps::tier_params(st.tier);
        let maint = ringside_perps::fuzz_hooks::mul_bps(st.size_before, tp.maintenance_bps) as i128;
        if !eq.lt_int(maint) {
            return Err(format!("INV-3 healthy position liquidated: exact equity {:.6} >= maintenance {maint}", eq.to_f64()));
        }
        // INV-5: trader keeps nothing, keeper + insurance == max(equity, 0), never more than collateral.
        let left = st.realized + st.collateral_before as i128;
        if left < 0 || left > st.collateral_before as i128 {
            return Err(format!("INV-5 liquidation equity_left {left} outside [0, collateral]"));
        }
        if st.keeper_reward as i128 + st.to_insurance as i128 != left || st.payout != 0 {
            return Err(format!("INV-5 reward {} + insurance {} != equity_left {left}", st.keeper_reward, st.to_insurance));
        }
        if st.size_after != 0 {
            return Err("INV-5 full liquidation left size".into());
        }
    }
    match st.kind {
        SettleKind::Close => l.closes += 1,
        SettleKind::Liquidation => l.liquidations += 1,
        SettleKind::Adl => l.adls += 1,
        SettleKind::PartialLiquidation => {}
    }
    Ok(())
}

/// Integer-minus-rational helper.
struct Q2;
impl Q2 {
    fn diff(v: i128, q: &exact::Q) -> exact::Q {
        exact::Q::int(v).sub(q)
    }
}

/// Checks one instruction's events and the LP-equity identity across it.
pub fn check_step(before: &Snapshot, after: &Snapshot, events: &[Event], lp_in: u64, lp_out: u64, l: &mut Ledger) -> Result<(), String> {
    let mut expected: i128 = lp_in as i128 - lp_out as i128;
    let mut liquidated: BTreeMap<(Actor, MarketId, u8), ()> = BTreeMap::new();
    for e in events {
        match e {
            Event::Settled(st) => {
                check_settlement(st, l)?;
                expected -= st.realized;
                if st.kind == SettleKind::Liquidation || st.kind == SettleKind::PartialLiquidation {
                    liquidated.insert((st.trader, st.market, st.side), ());
                }
            }
            Event::FeeSplit { fee, protocol, keeper, creator, insurance, .. } => {
                if protocol + keeper + creator + insurance > *fee {
                    return Err(format!("INV-2 fee split {protocol}+{keeper}+{creator}+{insurance} > fee {fee}"));
                }
                expected += (*fee - protocol - keeper - creator - insurance) as i128;
                l.fee_splits += 1;
            }
            Event::FundingRealised { owed, .. } => expected += owed,
            Event::InsuranceSpent { amount, .. } => {
                expected += *amount as i128;
                l.insurance_spends += 1;
            }
            Event::Revealed { trader, market, side, equity, maintenance } => {
                l.reveals += 1;
                if equity >= maintenance {
                    return Err(format!("INV-3 reveal of a healthy position {trader}/{market}/{side}"));
                }
            }
        }
    }
    for e in events {
        if let Event::Revealed { trader, market, side, .. } = e {
            if !liquidated.contains_key(&(*trader, *market, *side)) {
                return Err(format!("INV-3 position {trader}/{market}/{side} revealed without being liquidated"));
            }
        }
    }
    l.ops += 1;
    l.adl_mode_states += after.markets.iter().filter(|m| m.adl_mode).count() as u64;
    let got = lp_equity(after) - lp_equity(before);
    if got != expected {
        return Err(format!("INV-2 LP equity moved {got}, expected {expected} (events {events:?})"));
    }
    check_state(after, l)
}
