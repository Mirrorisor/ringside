# Ringside ZK private perps — design (9 Dec 2026)

Status: draft for founder approval. Owner: Claude (design, security review); build by Sonnet agents; Grok's cryptographer reviews when back.

## Why
Ringside wants positions that **nobody can see — including Ringside itself**, without depending on Arcium's network.
Arcium's devnet test (PR #15) showed one stopped node freezes every liquidation, restarted nodes lose their keys,
the mainnet cluster is 3 invited nodes plus a trusted dealer, and nothing is post-quantum. Running our own MPC
network would let us decrypt everything unless independent operators run it, which is years of work.
So the version Ringside owns is **zero-knowledge**: each trader's own device holds their position and proves to the
program that the rules hold. There are no nodes and no decryption keys anywhere.

## Goals
- Side, size and leverage of an open position are hidden from everyone but its owner (the collateral tier is public).
- Ringside, keepers, LPs and node operators cannot learn more than any chain observer.
- The program enforces every rule on chain from proofs: margin at open, value conservation at close, health while open.
- Liquidation works without anyone seeing the position: **safe price ranges** (below), with an opt-in watchtower later.
- No liveness dependency beyond Solana itself.

## Non-goals (v1)
- Post-quantum privacy (Groth16 and Pedersen-free Poseidon commitments are not PQ against Shor for the proof system; see Leaks).
- Hiding deposits, withdrawals or which wallet owns an account (same as the Arcium pilot: fixed-size deposits, fresh wallets advised).
- Mainnet. Devnet pilot first, red team, then decide.
- A watchtower (phase 2, opt-in).

## Anti-goals (failure even if it "works")
- Any component (server, keeper, prover service, indexer) that sees a position's contents.
- Proofs generated anywhere but the trader's device.
- A trader losing more than their own margin, or LPs bearing losses outside the published caps.
- Claiming more privacy than we have.

## Approaches considered
- **Own MPC network** — rejected: we could decrypt unless operators are independent; liveness problem stays.
- **zkVM proofs (SP1/RISC Zero)** — rejected: too slow on phones/browsers, so in practice a proving service sees the position.
- **Small Groth16 circuits proven in the browser — chosen.** Seconds to prove on a phone, cheap to verify on Solana
  (alt_bn128 syscalls, ~200k CU), mature tooling. Costs: a setup ceremony per circuit, not post-quantum.
- Liquidation: heartbeat check-ins (too harsh), **safe price ranges (chosen)**, watchtower (opt-in, phase 2: the helper sees the position).

## Design

### State (per market, one program `ringside_zk_perps`, new program id; never touches `ringside_perps`)
- `ZkMarket`: public mark (5-min TWAP from the existing pricing), funding index, params (max leverage, maintenance,
  max size per position, collateral sizes, range rules, grace slots), LP capital, insurance, position count, bounded-OI cap.
- `ZkAccount` (per trader position, seeds include a random account id; fresh wallet advised):
  - `commitment = Poseidon(owner_secret_hash, side, size, collateral, basis, salt, seq)` — the hidden state.
  - public: `collateral_tier` (one of a few fixed amounts, e.g. 100 / 1,000 / 10,000 USDC), `basis` (mark − funding index at open,
    already public in the Arcium design because the open slot is public), `range_lo`, `range_hi`, `seq`, `out_of_range_since`.
  - `memo`: the state encrypted to the owner's own key (derived from a wallet signature) so another device can recover it.
- `seq` increments on every state change; every proof binds market, account, owner and `seq` as public inputs, so a
  proof can't be replayed or moved to another account (the PR #15 replay hole cannot exist here: there is no ciphertext to tamper with).

### Instructions and what each proof shows
1. `open(proof, commitment, range)` — trader deposits one `collateral_tier` (public SPL transfer). Proof: commitment opens
   to (side, size, collateral = tier − flat fee, basis = current), size ≤ max, leverage ≤ max at the current mark,
   and equity ≥ maintenance at **every** mark in `[range_lo, range_hi]` (checked at both ends; equity is linear in mark).
   Program checks range rules (must contain the current mark; width ≥ minimum so it isn't a liquidation-price pin), the
   bounded-OI cap (`(count+1) × max_size × mark ≤ LP capital × multiplier`, as in the Arcium design), takes the flat fee.
2. `refresh_range(proof, new_range)` — same state, new range containing the current mark; proves health over it; `seq+1`, new commitment (new salt).
3. `close(proof)` — proof: opening of the commitment, payout = collateral + PnL at the current mark − funding, floored at 0.
   Payout and realised PnL are **public** (LP accounting is public). Account closes.
4. `forfeit(account)` — permissionless: if the TWAP mark has been outside the account's range for longer than `grace_slots`
   (or the range expired) and no refresh landed, the account is force-closed at that mark; the keeper gets a flat reward.
   No proof needed; nothing about the position is revealed. The owner can later claim their equity minus a penalty
   (decision 6 below). Opens and closes go through the two-step request/fill flow (decision 3).
5. LP deposit/withdraw — public, as today; LP withdrawals limited by the bounded-OI cap so open positions stay backed.

### Why the LP side is safe without seeing positions
- Max loss per position to LPs is bounded publicly: a position is forfeited once the mark leaves its proven-healthy range
  plus grace, and health over the range is proven with maintenance margin. Bad debt can only come from the mark moving past
  maintenance during the grace window; grace and minimum maintenance are sized so the worst 5-minute TWAP move in the
  backtest stays inside the margin. Insurance covers the remainder; caps use only public numbers.
- Funding uses the public premium (oracle vs pool), not hidden OI skew.

### Client (browser/phone)
- Circuits in Circom (or Noir with a Groth16 backend — builder's call after a proving-time spike), proven with snarkjs/WASM.
- Keys never leave the device; memo encrypted with `@ringside/crypto`. The app warns when the mark nears a range edge and
  refreshes automatically while open; push notification when the grace clock starts.

## Leaks (written into the app, honestly)
| What | Who can see |
|---|---|
| That an account exists, its wallet, collateral tier, open/close times, `basis` | everyone |
| Range `[lo, hi]` (says the liquidation price is outside it) | everyone |
| Range width over time vs public entry can indicate side after large moves; band and range are fixed functions of the mark to avoid leaking leverage | everyone |
| Settle within the settle window (30 days after close) or an unsettled loser's escrow is swept to the LP | everyone |
| **At close: realised PnL and payout** — with public entry/exit marks this reveals size and side **after** the position closes | everyone |
| Forfeits | everyone (no position details) |
| Side, size, leverage while open | owner only |
Product promise: **"hidden while open, settled in public"** — nobody can hunt your liquidation price, copy your entry, or see
your size while the trade is live. Not post-quantum: Groth16 rests on elliptic-curve pairings.

## Trusted setup
Groth16 needs a per-circuit phase-2 ceremony on top of a public phase-1 (e.g. the Perpetual Powers of Tau). Run it publicly
with several independent contributors; secure if any one is honest. Devnet can use a single-contributor setup, labelled as such.

## Testing
- Plaintext spec crate (reuse `private/math` rules: equity, liquidatable, caps) + property tests that the circuit constraints
  match the spec, including both range ends, negative values and max sizes.
- Attack tests that must fail: replay a proof on another account / old `seq`; prove health over a range that excludes the
  current mark; forfeit inside the range or before grace; close twice; open above max leverage; close paying more than the formula.
- Fuzz the LP side with the existing `tests-invariants` approach: random price paths, forfeits, grace windows; INV: LPs never
  lose more than published caps, vault never pays out more than it holds.
- Proving time and size measured on a mid-range phone before UI work.

## Phase 2 (opt-in watchtower)
A trader can hand a view key and refresh authority to a watchtower they choose, which refreshes ranges for them. Off by
default; the app states plainly that the watchtower sees the position.

## Decisions after the builder review (Claude's calls unless marked FOUNDER)
1. **Funding:** ranges carry an expiry (default 24 h). The health proof budgets the worst funding the capped rate can charge until
   expiry (index bound = current ± max_rate × lifetime). Expiry is treated like leaving the range: grace, then forfeit.
2. **Range grid:** ranges are not free-form. They are centred on the mark at proof time and come from a public width grid
   (e.g. ±8%, ±15%, ±25%). A range then says only "liquidation price is beyond ±w of the mark at time T", a leverage bucket,
   not a pinned liquidation price.
3. **Mark binding:** keep the existing two-step flow. `request_open` / `request_close` carry the proof, which is valid for any
   execution mark inside a slippage band; a keeper fills after the fill delay at the worst of mark and spot (as `ringside_perps`
   does). Outside the band the request is refunded. The fill mark is public and becomes the entry price.
4. **PnL and funding definitions:** the same as `ringside_perps`: `entry_price` and `funding_snapshot` kept separately, quanto
   PnL `notional × (mark/entry − 1)`, funding = index delta × notional. Units follow the existing program.
5. **Vol overlay:** zk markets use fixed parameters in v1. Every proof binds a `params_version`; a parameter change starts the
   grace clock for every account (refresh required).
6. **Forfeit is a forced close, not a seizure:** after grace the account closes at the forfeit mark. Within 7 days the owner may
   prove their equity at that mark and claim `max(0, equity) − penalty` (penalty 10% of the tier, to the keeper and insurance).
   Unclaimed value goes to LP after 7 days. LP exposure is unchanged; offline-but-profitable traders keep most of their gains.
7. **OI cap per tier:** the cap counts each open account at its tier's maximum notional (`tier × max_leverage × mark`), so small
   accounts don't consume large slots. Flat open fee plus rent deter spam.
8. **Hidden fields:** side and size (so leverage). The collateral tier is public by design.
9. **Anonymity floor:** like the Arcium pilot, `private_ok = open_accounts ≥ min_private_positions`; the app warns below it.
10. **v1 operations:** open, refresh, close (full), forfeit, claim-after-forfeit. No partial close or margin top-up in v1.
11. **Payout binding:** every proof binds the market, account, owner wallet, `seq`, `params_version` and (for close/claim) the
    destination token account. Close and claim also need the owner wallet's signature.
12. **Owner secret:** random, generated on device; the memo key is derived from a wallet signature over a domain-separated
    message naming the program id. Leaking it loses privacy only, never funds (closing needs the wallet signature too).
13. **Setup:** single-contributor setup on devnet, labelled; a public multi-contributor ceremony per circuit before mainnet.
14. **FOUNDER — markets: memecoins included** (and majors). Pricing reuses the existing on-chain mark (pool/curve TWAP,
    15% band) for memecoins and Pyth for majors. Memecoin zk markets get their own risk tier: low max leverage (3–5x), higher
    maintenance, a wider range grid (e.g. ±25/40/60%), short grace (~2 min), small max size per account, OI cap sized to
    insurance. Grace, maintenance and widths are calibrated on the existing 28-coin backtest data (`/data/backtest`) so the
    worst move over TWAP lag + grace stays inside maintenance in ≥99.5% of windows; insurance covers the rest. The fuzz
    campaign replays those real price paths.
15. **LPs (founder unsure; Claude's call, revisit before mainnet):** the devnet pilot uses Ringside-controlled capital only
    (devnet USDC has no value, so nothing is at stake). The vault is still built with public LP shares, priced conservatively
    (deposits and withdrawals assume open traders' hidden profit is at its public maximum), behind a flag that stays off until
    the founder decides.
16. **FOUNDER — PnL visibility: the trader chooses.** v1: a per-trader toggle for whether closed-trade PnL appears on their
    profile, PnL cards and leaderboard (default off). The app states that settled PnL is readable from raw chain data in v1.
    Phase 2: a shielded USDC pool so closes pay out unlinkably, making the on-chain side the trader's choice too.
17. **FOUNDER — public trading is opt-in per trader.** A trader can switch a position (or all their positions) to public:
    - **Verified public positions:** the app publishes the commitment opening (side, size, entry, salt) through the existing
      social service, and anyone can check it against the on-chain commitment, so a public position carries a "verified" badge
      and can't be faked or edited. Live PnL is then shown from public marks.
    - **Thesis posts:** a public trader can attach a short thesis to a coin or a position (text, optional target and
      invalidation price), shown on the coin's page and their profile, with the verified position beside it. Copy-trading
      stays opt-in, as in the paper app.
    - **Going private again:** revealing is one-way for that position (it can't be un-seen). Positions opened after switching
      back are private. The app says so before the first reveal.
    - The program needs no change: publishing is an off-chain reveal of data the trader already holds.


## Requirements for Part 2 (client)

From the 10 Dec 2026 circuit audit (L-1, L-2). The circuits are unchanged; the client must close these gaps.

- **Per-position secret.** The commitment contains the raw owner secret, so one reveal of a position's opening would expose
  the secret that every other position uses. The client therefore never uses the master secret in a commitment. Each position
  uses `position_secret = Poseidon(master_secret, account_pubkey_hi, account_pubkey_lo)`, where the two halves are the
  account PDA split the way the circuits split keys. Revealing one position then exposes only that position's secret, not
  the master and not any other position.
- **Reveals name the account and are signed.** A commitment binds neither an account nor an entry, so the same commitment can
  be copied to another account (or another market). A public reveal (the "go public" flow) must be signed by the owner wallet
  and must name the account it belongs to; a verifier must check the account's on-chain commitment, owner and `seq` against
  the reveal and ignore a reveal that is not signed by that account's owner.

## Left to the builder
Circom vs Noir after the proving-time spike; exact Poseidon arity and tree layout; account sizes; compute budgets; UI.

## Open questions for the founder
None open for the devnet pilot. Before mainnet: public LPs (decision 15), the ceremony, and an independent review.
