# Ringside: moving admin and upgrade authority to a multisig (and a post-quantum holder)

Status: **tested on a local validator only** (devnet airdrops were rate-limited on 9 Dec 2026, so no devnet SOL).
The local validator ran Agave 2.3.13 with the **real Squads v4 program and the real Blueshift Winterwallet program
cloned byte-for-byte from devnet** (`--clone-upgradeable-program`), so the Squads and WOTS behaviour is the deployed code.
Nothing here touched mainnet, the droplet, or real funds.

Test workspace: `/workspace/ringside-multisig` (scripts in `scripts/`, every tx signature in `results.json`).
Program change needed for the PQ path: branch `grok/admin-multisig` (separate `payer` on `propose_authority`).

---

## 1. What was proven (local validator, cloned devnet programs)

| Item | Value |
|---|---|
| ringside_launch (test id) | `9KXxwVXQwjoJyVgNQra1iGDUEvY22tn4mxFmvaaYrnh1` |
| ringside_perps (test id) | `HkScd7iq8FuuBN4MRdxMNBVZ4JLD9fYSKQxAitR4kN4E` |
| Squads v4 program | `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf` (cloned from devnet) |
| Multisig | `2XCvteeedLKuX9NhG2Tp34bd7sbcBo98dH8JE93Hw8YL`, **2-of-3**, no config authority, no time lock |
| Vault (index 0) = admin + upgrade authority of both programs | `DF6vedTkkyyceXwLB38aGGSuvFgT27ZEfuK7BY6o9ypd` |
| Winterwallet (WOTS) PDA | `Aqzuvy2PPsKJqFUorTokYo4wGMWKbMpJdm9bSkYzKUcs` (program `winter5vMwvf51xrSVPTxbAAD6qiSTmPeRTSizMCQCa`) |

Proofs (signatures are on the local ledger, not on public devnet; full list in `results.json`):

1. **Handover**: deployer `propose_authority(vault)` on both programs, then one 2-of-3 Squads proposal (#1) ran
   `accept_authority` for both. Execute: `2E12J7mz…dJ9s2r`. Both `Global.authority` and `Vault.authority` = vault.
2. **Multisig admin action**: proposal #2, `set_paused(true)` on both programs, approved by members 2+3. Execute `3bM7TeMA…QGqhbh`.
3. **Single key rejected**:
   - deployer `set_paused` / `propose_authority` → `ConstraintHasOne (2001)`.
   - deployer upgrade with its own buffer → loader `Incorrect authority provided`.
   - deployer `extend` → `Incorrect authority provided` (extending needs the authority now, see §4).
   - one member creates + approves proposal #3, then executes → Squads `InvalidProposalStatus (6008)`; a non-member approves → `NotAMember (6005)`; members 2+3 rejected it (status `Rejected`).
4. **Multisig upgrade**: proposals #5/#6 extend ProgramData (+10 KB) through Squads, #7/#8 `Upgrade` launch and perps to v2.
   Execute `uz8h6M8X…8j1T88` (launch), `3NK5DyJc…XHsksL` (perps). On-chain bytes = `ringside_*-v2.so` (sha256 a6e653c7…, 596b033b…).
   Proposal #9 (`518s7q42…D75Z2C`) ran v2's `set_paused(false)`, whose logs show `ringside_launch v2: multisig-upgrade-test` and the perps equivalent.

---

## 2. Post-quantum holder findings (Winternitz one-time signatures)

Candidates checked (primary sources):
- **Blueshift `solana-winternitz-vault`** (github.com/blueshift-gg/solana-winternitz-vault, Jan 2025): open/split/close a
  **lamports-only** vault. It can't sign CPIs, so it **can't** be a Squads member, admin, or upgrade authority.
- **Blueshift Winterwallet** (github.com/blueshift-gg/winterwallet, program `winter5vMwvf51xrSVPTxbAAD6qiSTmPeRTSizMCQCa`,
  on devnet and mainnet): `Advance` verifies a WOTS signature (SHA-256, N=22, 768-byte sig) over the wallet id, current root,
  next root, every account and the CPI payload, rotates the root **before** the CPIs, then `invoke_signed`s arbitrary
  instructions with the wallet PDA as signer. README: "Not formally audited (yet)." **This is the one tested.**
- **winternitz.io** (github.com/rabb757/winternitz-vault, mainnet `13EtnfYG…QUANT`, devnet `HBHP37mX…72Da`): also does arbitrary CPIs,
  but it's new, the "audit" is self-published, and it's tied to a token launchpad. Not tested.
- **Squads' own PQ path**: Squads' co-founder said Falcon-512 voting members work on mainnet via Blueshift's *Vector* program
  verifying a signature and authorising a PDA member (Solana Compass / SolanaFloor, 13 Oct 2026); broader rollout targeted
  for early Q1 2027 (Altitude post, 7 Dec 2026). Not released to users yet. It is the same architecture tested here.

What worked with Winterwallet (all on cloned real program):

| Test | Result | Evidence |
|---|---|---|
| A. WOTS PDA as a **Squads voting member** | ✅ Added by a 2-of-3 config tx (#10); then approved proposal #11 alongside member 1 via `Advance`→`proposal_approve`; proposal executed | approve `4LRceSfV…aar3d1` (1,069-byte v0 tx with ALT, 434,609 CU) |
| Replay of the same signed Advance | ✅ Rejected (`missing required signature`): root already rotated | — |
| B. WOTS PDA as **Ringside admin** (`accept_authority` + `set_paused`) | ✅ Works. The vault is then rejected (`ConstraintHasOne`) | accept `2omdssaw…vevSpa`, act `23QnF4Po…jxmQUQ` |
| B'. WOTS admin **hands authority back** (current code) | ❌ **Fails**: `propose_authority` makes the admin pay rent for `pending`; the WOTS PDA is program-owned and carries data, so the System program refuses to debit it (`invalid program argument`). **One-way door.** | — |
| B''. Same after the `payer` fix (branch `grok/admin-multisig`), v3 deployed through Squads (#16) | ✅ WOTS proposes the vault (deployer pays rent only), Squads accepts (#17). Admin back to vault | propose `5yFfax9Q…JsUsi1`, accept `4WwhANLd…jnBrv9` |
| C. WOTS PDA as **program upgrade authority** | ✅ Squads handed perps' upgrade authority to the WOTS PDA, WOTS upgraded perps (a rollback to v1), then WOTS `SetAuthority` back to the vault | upgrade `3dj3BChD…RtqiYB`, hand back `2FynKvsH…6WQNBB` |

Limits and risks found:
1. **Every tx still needs an Ed25519 fee payer.** The payer had no authority in these tests (it only pays), which is the right design, but the chain itself is not PQ.
2. **Winterwallet is upgradeable by an Ed25519 key**: `21VbD6sGvLyuvkwLZMTXnuYJmPiAWUBDkdeH68q2sPyT` (devnet checked here; mainnet per LimeChain's Quantum Readiness Index, Oct 2026). Whoever controls or forges that key can replace the verifier, so today a WOTS holder is **no stronger than that key**. The same applies to Squads v4's own upgrade authority. Check both before relying on them.
3. **One-time keys desync easily.** If a tx fails after signing (or the client crashes between signing and sending), local state is ahead of the chain. The only recovery (the CLI's `recover`, and ours) **re-uses that one-time position**, partly exposing it. It happened twice in testing (positions 4 and 6, throwaway keys). Mitigation used: simulate the inner instructions first with `sigVerify:false` and the PDA as a fake signer, so doomed actions fail before a position is burned.
4. **Size/compute**: ~1,064–1,103 bytes per tx (limit 1,232) with an address lookup table; ~370–490k CU. The Squads `vault_transaction_execute` or a multi-instruction upgrade won't fit; use WOTS for *approving*, and let an Ed25519 member execute (execution grants nothing beyond what was approved).
5. **Rent bug**: Winterwallet's `Initialize` computed rent below the validator's minimum ("insufficient funds for rent"); pre-funding the PDA in the same tx fixed it (their own tests work around the same pinocchio rent mismatch).
6. Unaudited (README says so).

**Recommendation**: don't make a WOTS wallet the *sole* admin or upgrade authority on mainnet. Make it **one voting member** of the
Squads multisig (e.g. 2-of-3: two hardware Ed25519 + one WOTS, or 3-of-5 with two PQ seats), so a broken Ed25519 key still can't reach
threshold, and a WOTS mishap can't brick the protocol. Switch to Squads' native PQ signers when they ship (early 2027 target). Merge the
`payer` fix first either way: it costs nothing and removes the one-way door.

---

## 3. Mainnet runbook (do NOT run until the launch checklist, audit and PR review are done)

### 3.0 Prerequisites
- `grok/admin-multisig` reviewed and merged (adds `payer` to `propose_authority`, IDL updated). Builds deployed from `main` with
  verified builds (`solana-verify build`, then `solana-verify verify-from-repo`), so anyone can check the bytes.
- Deploy with headroom: `solana program deploy … --max-len <2x current .so size>`; otherwise every future extend also needs a Squads proposal (works, tested, just one more step).
- Existing devnet/mainnet markets with open positions closed or redeployed before any layout-changing upgrade (HARDENING.md).

### 3.1 Members and threshold
- **3-of-5** recommended for mainnet (tolerates 2 lost keys, needs 3 to act); **2-of-3** is the minimum. Never 1-of-N.
- Members: distinct people *and* distinct devices; ≥3 **hardware wallets** (Ledger/Keystone) via Squads app or `usb://ledger`.
  No member key may live on the droplet or in any repo/`.env`. Never reuse the deployer or the keeper/price keys as members.
- Optional PQ seat(s): a Winterwallet PDA (vote-only permission) or Squads Falcon-512 member when released.
- Permissions: give at least 2 members Initiate+Vote+Execute; PQ seats Vote only.
- `configAuthority: null` (membership changes need a threshold vote), `timeLock`: 24–48 h for upgrades is strongly recommended
  (gives users an exit window; can't be skipped). `rentCollector`: the vault.
- Record member pubkeys, device serials and holders in an offline sheet. Test a 1-SOL vault transfer with every member before step 3.3.

### 3.2 Create the multisig
Squads app (app.squads.so) → Create → members/threshold/time lock as above. Or CLI:
```bash
cargo install squads-multisig-cli
squads-multisig-cli multisig-create --rpc-url $RPC --keypair usb://ledger?key=0 \
  --members <M1>,7 <M2>,7 <M3>,7 <M4>,7 <M5>,7 --threshold 3
# vault PDA (index 0):
node -e "const m=require('@sqds/multisig');console.log(m.getVaultPda({multisigPda:new (require('@solana/web3.js').PublicKey)('<MS>'),index:0})[0].toBase58())"
```
Fund the vault with ~0.1 SOL (it pays rent for `pending` and buffer spills).
**The vault (index 0) is the authority, never the multisig account address itself.**

### 3.3 Initialize, then hand over admin (two-step)
`initialize_global` / `initialize_vault` require the **upgrade authority**, so run them first with the deployer (`client/scripts/init-mainnet.ts`;
fee/insurance recipients are fixed at init: set them to the vault/treasury there).
```bash
# step 1 (deployer, both programs): client/scripts/init-mainnet.ts already proposes the multisig,
# or: npx tsx client/scripts/treasury.ts handover <VAULT>
# step 2 (Squads): one vault transaction with two instructions
#   ringside_perps::accept_authority  {new_authority: VAULT, vault: <perps vault PDA>, pending: PDA("pending_authority")}
#   ringside_launch::accept_authority {new_authority: VAULT, global: PDA("global"),  pending: PDA("pending_authority")}
```
Verify: `Global.authority == VAULT` and `Vault.authority == VAULT` (anchor `account.global.fetch` / `account.vault.fetch`).
A wrong `new_authority` is harmless: nobody can accept, just propose again.

### 3.4 Move the upgrade authority (one step, so double-check)
```bash
solana program show <PROGRAM_ID> -u mainnet-beta          # confirm current authority = deployer
solana program set-upgrade-authority <PROGRAM_ID> \
  --new-upgrade-authority <VAULT> --skip-new-upgrade-authority-signer-check \
  --upgrade-authority usb://ledger?key=0 -u mainnet-beta
solana program show <PROGRAM_ID> -u mainnet-beta          # must print Authority: <VAULT>
```
This loader instruction doesn't need the vault to sign, so a typo is unrecoverable: paste the vault from the Squads UI, compare
first/last 6 chars with two people, and consider doing perps first and testing an upgrade before launch.
Never use `--final` (immutable) unless that's the deliberate end state.

### 3.5 Verify, and keep verifying
- `solana program show <ID>` → Authority = vault, for both programs.
- `solana-verify get-program-hash -u mainnet-beta <ID>` equals `solana-verify get-executable-hash target/deploy/<prog>.so` from the tagged commit.
- Single-key negative checks (should fail): deployer `set_paused`; deployer `solana program upgrade`.
- Add an alert on any change to ProgramData authority and to `Global.authority` / `Vault.authority`.

### 3.6 Upgrading later (through the multisig)
```bash
solana program write-buffer target/deploy/ringside_perps.so -u mainnet-beta     # any payer key
solana program set-buffer-authority <BUFFER> --new-buffer-authority <VAULT>
# Squads app → Developers → Programs → Upgrade (program, buffer, spill = your wallet), or a vault tx with
# BPFLoaderUpgradeable::Upgrade {programdata, program, buffer, spill, rent, clock, authority=VAULT}
# If the new .so is larger than ProgramData: first a vault tx with ExtendProgramChecked (authority + payer = VAULT).
```
Each signer checks the buffer's hash (`solana-verify get-buffer-hash <BUFFER>`) against the verified build before approving.
Upgrades become visible one slot after execution.

### 3.7 Rollback
- **Bad upgrade**: write a buffer from the previous verified `.so` (keep every released `.so` + hash) and run 3.6 again. Tested here (C: perps v2 → v1).
- **Bad admin handover**: before step 2 nothing changed; re-propose. After it, the vault proposes a new admin (`propose_authority`, then the new key accepts).
- **Lost member key**: remaining members vote a config tx to remove/replace it (needs threshold, so ≥ threshold keys must stay safe).
- **Compromised member**: same, immediately; with a time lock, cancel the attacker's pending proposals during the window.
- **Emergency pause**: pre-create (don't execute) a `set_paused(true)` proposal for both programs so signers only need to approve.
- There is **no rollback** for a wrong `set-upgrade-authority` target (3.4), hence the checks there.

### 3.8 Optional PQ seat (after the `payer` fix is live)
1. Create a Winterwallet offline: `winterwallet create` (mnemonic on paper / HSM), `winterwallet init` with a throwaway fee payer (pre-fund the PDA ~0.002 SOL).
2. Squads config tx: `AddMember {key: <WOTS_PDA>, permissions: Vote}`.
3. To approve: build `proposal_approve(member = WOTS_PDA)`, **simulate it with sigVerify off**, then sign one Advance and send it with an
   ALT and 1.4M CU; persist the new position *before* broadcasting; never sign a second message at the same position.
4. Keep Ed25519 members able to reach threshold without the WOTS seat until Winterwallet's own upgrade authority is no longer a single Ed25519 key.

---

## 4. Gotchas learned
- `extend` now requires the upgrade authority (ExtendProgramChecked) → once the vault owns the program, extending is a Squads proposal too.
- Anchor's IDL hard-codes the mainnet program id in the `program_data` PDA seeds; pass `programData` explicitly when the id differs.
- `accept_authority` closes `pending` to the new authority, so the new authority must be able to receive lamports (vaults and WOTS PDAs can).
- Squads PDA members are fine as long as they can sign through CPI; `proposal_create` needs a system-owned rent payer, so a WOTS seat
  should vote, not initiate.

## 5. Reproduce
```bash
cd /workspace/ringside-multisig
solana-test-validator --ledger ./validator-ledger --rpc-port 18899 --faucet-port 19900 --gossip-port 18000 \
  --dynamic-port-range 18001-18030 --bind-address 127.0.0.1 -u devnet \
  --clone-upgradeable-program SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf \
  --clone BSTq9w3kZwNwpBXJEvTZz2G9ZTNyKBvoSeXMvwb4cNZr \
  --clone-upgradeable-program winter5vMwvf51xrSVPTxbAAD6qiSTmPeRTSizMCQCa --reset
# keys/: throwaway keypairs (gitignored); artifacts/: v1/v2/v3 builds with the test program ids
node scripts/01-setup.js && node scripts/02-prove.js && node scripts/03-upgrade.js && node scripts/04-wots.js && node scripts/05-rescue.js
```
For public devnet: `RPC=https://api.devnet.solana.com`, fund `keys/deployer.json` with ~15 SOL (faucet.solana.com), deploy with
`solana program deploy artifacts/ringside_*-v1.so --program-id keys/*_prog.json`, then the same scripts (airdrop lines need replacing with transfers).

## Sources
- Squads v4: github.com/Squads-Protocol/v4 ; @sqds/multisig 2.1.4 (used here)
- Blueshift Winternitz vault: github.com/blueshift-gg/solana-winternitz-vault
- Blueshift Winterwallet: github.com/blueshift-gg/winterwallet (commit 672fc67) ; blueshift.gg/research/quantum-proofing-solana
- winternitz.io: winternitz.io ; github.com/rabb757/winternitz-vault
- Winterwallet upgrade authority: `solana program show winter5v… -u devnet` (checked 9 Dec 2026); limechain.tech/blockchain-quantum-readiness-index/solana/
- Squads PQ: solanacompass.com (13 Oct 2026, Falcon-512 via Vector), solanafloor.com/news/squads-tests-post-quantum-signing-on-solana-mainnet, Altitude ADF post (7 Dec 2026)
