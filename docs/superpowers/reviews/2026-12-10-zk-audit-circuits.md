# Surprise audit: Ringside ZK private perps circuits

Target: branch `zk-design` @ `1f066b4` (worktree `/home/claude/audit-c`).
Scope: `zk/circuits/lib/common.circom`, `zk/circuits/{open,refresh,settle}.circom`, `zk/spec/math.mjs`,
`programs/ringside_zk_perps/src/inputs.rs`. Also read where the program builds the public inputs
(`lib.rs` request_open/refresh/settle, `state.rs` fmax/accrue_funding/range_on_grid) and `verify.rs`,
as far as soundness of the public inputs depends on them.
Toolchain: circom 2.2.3 (npm `circom2` 0.2.23), circomlib 2.0.5, snarkjs 0.7.6, groth16-solana 0.3.1.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 0 |
| Low | 2 |
| Info | 8 |

I found no way to prove something false. Every attack class in the brief was tried, either with a witness PoC or with
a constraint-level argument (below). The circuits are sound for the domain the program feeds them, and inside that
domain they agree exactly with `math.mjs`. The findings are deviations from the design document (what the commitment
binds), plus hygiene items.

## Method and evidence

All PoC files are under `zk/test/audit/`. `npm test` does not pick them up (its glob is `test/*.test.mjs`).

1. **Malicious-hint harness for settle** (`zk/test/audit/settle_hints.circom`, `settle_hints.audit.mjs`).
   This is the production `settle.circom` with its only two `<--` hints replaced by attacker-chosen inputs:
   `neg <-- negH` and `q <-- qH`. `negH`/`qH` appear in no constraint, so the R1CS equals production plus two free
   wires, and any accepted (hint, P) would be a forged production witness. The harness ran 120 cases (edge values for
   N, C, E, M, indices and mult). Each case tried 4 `neg` values (0, 1, 2, p−1), 10 `q` values (true q ±1, 0,
   cap−1/cap/cap+1, 2^64−1, p−1, p−q) and up to 4 values of P.
   ```
   $ cd zk && node --test test/audit/settle_hints.audit.mjs
   # settle hint fuzz: tried=13444 accepted=453 forged=0
   # pass 1
   ```
2. **Edge-value differential fuzz** (`zk/test/audit/domain_fuzz.audit.mjs`). There are 1,500 cases per circuit. Each
   input is drawn about 85% from realistic values and about 15% from {0, 1, 2^k−1, 2^k, p−1, p−2^k, random}. `side` also
   takes 2 and p−1. The assertion is two-way: the circuit accepts **iff** (circuit domain bounds hold **and** `math.mjs`
   accepts). For settle, P ∈ {spec, spec±1, p−1}.
   ```
   $ cd zk && node --test test/audit/domain_fuzz.audit.mjs
   # accepted-in-domain 305   ok 1 - open: circuit accepts iff bounded openOk
   # accepted-in-domain 158   ok 2 - refresh: circuit accepts iff bounded healthyOverRange
   # accepted-in-domain 554   ok 3 - settle: accepted P is exactly spec.payout, in-domain always provable
   ```
3. **Compiler inspection**: `circom2 circuits/<c>.circom --r1cs --wasm --sym --inspect -l node_modules`. The only
   warnings are CA02 (unused `Num2Bits.out` arrays in range-check wrappers), which are expected. There are no
   unconstrained-signal warnings. Constraint counts: open 5562+509, refresh 3324+477, settle 2184+468. All are below
   the 2^14 ptau.
4. **Verifying keys**: `nPublic` is 16/15/16 and `IC.length` is 17/16/17, matching `inputs.rs`. No IC point is
   infinity, and all are distinct, so every public input is bound. vkeys, `vk.rs` and the fixtures were last changed
   (`0ad6e7f`) after the last circuit change (`b8d7449`).
5. Existing suite: `cd zk && npm test` passes 53/53.

### Constraint-level arguments for the hunted classes

- **`<--` usage.** Only `settle.neg` and `settle.q` are top-level hints. The library hints are `IsZero.inv`, which is
  sound by `in*out===0` with `out` forced to 0, and `Num2Bits` bits, which are unique for n ≤ 241 < 254.
  - `neg`: Bool, and `GeqBig(226)(hiV, loV)` forces the chosen ordering. When Vpos = Vneg both values are valid, but
    `diff = 0` either way.
  - `q`: with `capHit` derived (not a hint), `q·capHit=0` holds. `Bits(64)` gives qD < 2^200. `r = diff − qD` is
    range-checked to 137 bits and `< D`, so q = ⌊diff/D⌋ uniquely. The harness above confirms this.
- **Comparator aliasing.** Every `LessThan`/`GeqBig` operand is either range-checked to the comparator width or is a
  product of range-checked values with a proven bound below it:
  - HealthAt: lhs < 2^199, rhs < 2^239, compared with GeqBig(240).
  - Settle: Vpos < 2^185 and Vneg < 2^225, compared with GeqBig(226). diff < 2^226 and capD < 2^200, compared with
    LessThan(226). r and D < 2^137.
  - Open: C·maxLev < 2^55, compared with GeqBig(56).

  The largest width is Num2Bits(241) < 254, so there is no aliasing and no n > 252.
- **Field wraparound.** No subtraction feeds a product or comparison unless it is proven non-negative first:
  - `dI` is checked by GeqBig(80).
  - `lsel/rsel/psel/nsel` multiply a possibly-wrapped difference by a Bool, so each picks exactly one non-negative term.
  - `diffRaw` is ordered by GeqBig.
  - `rr` is range-checked.
- **Side tricks.** `side` is Bool-checked in every circuit (and again inside each HealthAt), and it is hashed into the
  commitment.
- **Corner sufficiency (open).** Dividing the health inequality by E > 0 gives
  `(CF − N(dI+Fmax))B + s·N(x−1)BF − N·x·maint·F ≥ 0` with x = m/E. This is linear in x. Over the box
  [bandLo,bandHi]×[lo,hi], x is extreme at lo/bandHi and hi/bandLo, which are corners. So four corners suffice in
  either orientation of the inputs. Refresh: linear in m, so both ends suffice.
- **Public-signal order.** Circom orders public inputs by declaration order. In all three circuits, declaration order,
  the `public [...]` list and `inputs.rs` are identical. The existing tests also assert `w[1+i]`. Values come from u64/u128
  (< 2^128 < p) and 128-bit key halves. `groth16-solana` `verify()` rejects any input ≥ p (`prepare_inputs::<true>`),
  so the user-supplied `commitment` bytes cannot alias.
- **Maths vs `math.mjs`.** Long and short expansions match term by term:
  - F = 1e12 is the funding scale and B = 1e4 is bps.
  - Funding is subtracted for both sides (a v1 borrow fee; Iclose ≥ Isnap is enforced).
  - Maintenance is on mark notional N·m/E, the same as `private/math` `is_liquidatable` (|pos|·mark·bps).
  - Payout is floored (BigInt `/` floors for num ≥ 0, which is enforced) and then capped. This is identical to the
    circuit.
- **Commitment.** circomlib Poseidon(4) over (ownerSecret, side∈{0,1}, N<2^48, salt). Opening one commitment to two
  positions needs a Poseidon collision. Nothing secret appears in public inputs. After settle, P together with the
  public C, E, M and dI reveals N and side; this is documented. ownerSecret and salt are not derivable from that.

---

## Findings

### L-1 (Low): The commitment binds less than the design says, and is never re-randomised

- **Location.** `zk/circuits/lib/common.circom:7-20` (`Commit`). The design doc §State says the commitment is
  `Poseidon(owner_secret_hash, side, size, collateral, basis, salt, seq)` and that refresh produces a "new commitment
  (new salt)".
- **What is wrong.** The commitment is `Poseidon(ownerSecret, side, N, salt)`. It does not include collateral, entry or
  basis, `seq`, the account or the market, and refresh reuses the same commitment.
- **Soundness impact.** None today. C, E, Isnap, seq, account and owner are public inputs that the program rebuilds from
  account state.
- **Consequences against the design's stated properties:**
  1. A commitment is portable. Anyone who knows an opening can open another account (a different owner, a different
     tier C) with the identical commitment.
  2. The design's "verified public positions" feature (decision 16) publishes `(side, size, entry, salt)` and claims the
     position "can't be faked or edited". `entry` is not committed, so a verifier that checks the published tuple
     against the commitment accepts any entry. Once a position is revealed, its commitment can also be cloned into
     other accounts, which then also show as "verified".
- **Exploit steps:**
  1. Alice reveals her opening.
  2. Mallory calls `request_open` with Alice's commitment from her own account. The proof is valid because Mallory
     knows the full opening, including ownerSecret (see L-2).
  3. The app's check of Poseidon(opening) == on-chain commitment passes for Mallory's account.
- **PoC.** `zk/test/audit/commitment.audit.mjs`, test 1: one commitment is accepted by `open.circom` under C = 1e6 and
  C = 9e6, with different account and owner inputs.
  ```
  $ cd zk && node --test test/audit/commitment.audit.mjs
  # one commitment, two accounts, two collaterals: both accepted
  ```
- **Smallest fix.** Either update the design (the badge must check the on-chain entry, tier and account, not a
  published tuple), or add `C`, `E` (for refresh and settle), and `accountHi/Lo` to the commitment. Note that `E` is
  unknown at open time, so binding the entry needs a fill-time commitment update or a basis field. The minimal sound
  option is the design-doc change.

### L-2 (Low): The raw long-lived `ownerSecret` is hashed into every commitment, so a reveal discloses it

- **Location.** `common.circom:15` (`h.inputs[0] <== ownerSecret`). The design says `owner_secret_hash` (§State)
  and says the owner secret is one per device (decision 12).
- **What is wrong.** Recomputing a commitment needs `ownerSecret` itself. The reveal tuple in decision 16 omits it,
  so either the feature cannot verify, or the client must publish the device's long-lived secret.
- **Impact.** Once ownerSecret is published:
  - it no longer adds entropy to any other position of that owner, so their hiding rests on the per-position salt
    alone;
  - anyone can produce proofs for the revealed position. Funds stay safe because every instruction needs the owner's
    signature and binds owner, dest and seq, as the design promises.
  - It is privacy only, but this is the opposite of what the design intends.
- **PoC.** `commitment.audit.mjs`, test 2: the commitment differs when ownerSecret is unknown (set to 0), so the reveal
  tuple alone cannot verify.
- **Smallest fix.** Commit to `Poseidon(ownerSecret, positionNonce)`, a per-position derived secret, or to
  `Poseidon(ownerSecret)` as the design says, in place of the raw secret. Specify that the reveal publishes only that
  per-position value. Keep `salt` uniformly random per position.

### I-1 (Info): Index growth inside one range lifetime can exceed the proven `Fmax` by 1 unit

- **Location.** `state.rs:258-283`. `accrue_funding` does not advance `last_funding_ts` when `delta == 0`, and
  `fmax()` floors.
- **Mechanism.** A fill or refresh whose accrue rounds to 0 leaves up to 3600/rate seconds of pre-snapshot time
  unaccrued. Those seconds are later charged inside the new lifetime.
- **PoC.** `commitment.audit.mjs`, test 3, which models the Rust code exactly: with rate 1 and lifetime 7199 s,
  `fmax=1 growth=2`.
- **Impact.** At most N·1/1e12 of equity, which is below one micro-unit for N < 2^48. Negligible.
- **Fix.** Compute `fmax` with a +1 ceiling: `(rate*life + 3599)/3600 + 1`.

### I-2 (Info): `math.mjs` does not model the circuit domain

- **What is wrong.**
  - `openOk` and `healthyAt` accept N ≥ 2^48, E/m ≥ 2^96, maxLev > 100 and so on.
  - `payout` throws on E = 0.
  - None of the functions check `Iclose ≥ Isnap`.
- **Why it matters.** The circuits are stricter (correctly), but the spec is not an exact oracle. My differential fuzz
  had to add the bounds by hand.
- **Fix.** Add a `inDomain()` guard to the spec and use it in the property tests.

### I-3 (Info): `open.circom` does not order `bandLo ≤ bandHi` or `lo ≤ hi`

This is harmless: the corner set is order-independent (see the corner-sufficiency argument), and the program enforces
both orderings (`request_open` band formula, `range_on_grid`). It needs no fix beyond a comment. By contrast,
`refresh.circom:45-47` checks `hi ≥ lo` even though that check is not needed.

### I-4 (Info): `Bind` is redundant

snarkjs `groth16 setup` already adds one `A`-row per public input, so every IC_i is non-zero. I checked this: no
infinity points in any vkey. Unused public inputs are therefore bound without `Bind`. The comment "so unused public
inputs cannot be malleated" overstates its role. It costs k constraints and does no harm.

### I-5 (Info): Redundant constraints

- Each HealthAt instance re-range-checks side, N, C, Fmax and maintBps. That is 4× in open and 2× in refresh, on top
  of the checks at the top level.
- GeqBig re-range-checks operands that are already range-checked.
- In settle, `Bits(137)` on r duplicates the `LessThan(137)` check.

These cost roughly 1–2k constraints in open, which matters for mobile proving time. They have no soundness effect.

### I-6 (Info): DEV single-contributor trusted setup

The README documents this, and the design (decision 13) calls for it on devnet. Anyone holding the toxic waste can
forge any proof. Run a public MPC ceremony before mainnet.

### I-7 (Info): Opens become unprovable at extreme marks

`band_lo = floor(mark·(1e4−b)/1e4)` can be 0 for a tiny mark, and `band_hi` can reach 2^96 for a mark near 2^96. In
both cases HealthAt's `E ≥ 1` / `E < 2^96` checks make the open proof impossible, so opens fail (liveness only).
Unrealistic for Q64 marks.

### I-8 (Info): The funding sign differs from `private/math` and from §Why the LP side is safe

v1 charges funding as a borrow fee that both sides pay; the circuit enforces `I` non-decreasing. `private/math` and the
design doc's premium-based funding make longs pay shorts. The README documents this as a v1 simplification. A move to
signed funding would need circuit changes: per-side sign, and removing the `Inow ≥ Isnap` assumption.

---

## What the prior internal review missed

I read the review (`docs/superpowers/reviews/2026-12-09-zk-core-final-review.md` and `-final-fixes.md`) only
after finishing the analysis above.

- **It ran nothing.** The review says "I did not rebuild or rerun anything". Its "circuits hold up" verdict is
  correct, but it was argued and never demonstrated. The existing tests only use honest witness generation, so they
  cannot exercise the `<--` hints. The malicious-hint harness (13,444 attempts, 0 forgeries) and the two-way
  edge-value differential fuzz are new evidence.
- **The commitment schema (L-1, L-2).** The review noted only the missing re-randomisation (M10). It missed:
  - that the commitment binds no collateral, entry, seq or account, against the design;
  - that it hashes the raw device `ownerSecret` rather than `owner_secret_hash`;
  - the effect of both on the "verified public positions" reveal flow, which can be faked or cloned and leaks the
    long-lived secret.
- **Fmax off-by-one from accrual rounding (I-1).** M7 covers only funding after expiry, not the rounding residual
  inside the lifetime.
- **Spec-domain gaps in `math.mjs` (I-2).** Not mentioned.
- **The role of `Bind` (I-4), redundant constraints (I-5) and extreme-mark liveness (I-7).** Not mentioned.
- **The corner argument was only half-stated.** The review says "no E·m term, so four corners suffice". The precise
  reason is that health is linear in m/E. That also shows the order of band and range inputs does not matter (I-3).
