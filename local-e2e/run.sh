#!/usr/bin/env bash
# Local end-to-end run of the Ringside programs on solana-test-validator. No devnet/mainnet contact.
# Prereqs (Ubuntu 22.04/24.04): see HARDENING.md ("Toolchain"): agave 4.3.0, anchor-cli 0.31.3, node 20+, `cd client && npm ci`.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.cargo/bin:$PATH"
LEDGER="$ROOT/local-e2e/ledger"
WALLET="$ROOT/local-e2e/ledger-wallet.json"
LAUNCH=93SNU1SHESDHoMkHqyd24wy7NMnRSxJvvpvHWj3UEf7w
PERPS=FdgkU8W4pGfMHSxbL3ZAfAVmuKkP7vRogdZuF3NzRnLw
MPL=metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s

echo "== build SBF programs (anchor build; features are per program, a plain workspace build-sbf would strip launch's entrypoint)"
anchor build -p ringside_launch --tools-version v1.57 >/dev/null && anchor build -p ringside_perps --tools-version v1.57 >/dev/null   # SBPFv3; not the zk program: dev keys only build with --features devnet
git checkout -- target/idl 2>/dev/null || true   # keep the committed IDL formatting
echo "== build the mock Metaplex program"
(cd local-e2e/mock-metaplex && cargo build-sbf --arch v3 >/dev/null)

[ -f "$WALLET" ] || solana-keygen new --no-bip39-passphrase --silent -o "$WALLET"
ME=$(solana-keygen pubkey "$WALLET")
rm -rf "$LEDGER"
echo "== start solana-test-validator (local only)"
solana-test-validator --reset --quiet --ledger "$LEDGER" --bind-address 127.0.0.1 --rpc-port 8899 --ticks-per-slot 32 \
  --mint "$ME" \
  --upgradeable-program $LAUNCH target/deploy/ringside_launch.so "$ME" \
  --upgradeable-program $PERPS target/deploy/ringside_perps.so "$ME" \
  --bpf-program $MPL local-e2e/mock-metaplex/target/deploy/mock_metaplex.so \
  >"$ROOT/local-e2e/validator.log" 2>&1 &
VPID=$!
trap 'kill $VPID 2>/dev/null || true' EXIT
for i in $(seq 1 60); do
  solana -u http://127.0.0.1:8899 cluster-version >/dev/null 2>&1 && break
  sleep 1
done
solana -u http://127.0.0.1:8899 balance "$ME"
echo "== e2e flow"
cd client
ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ANCHOR_WALLET="$WALLET" npx tsx scripts/e2e-local.ts
