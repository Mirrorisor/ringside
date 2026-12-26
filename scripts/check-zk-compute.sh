#!/usr/bin/env bash
# Compute units of every ZK perps action on a local validator, checked against the client's budgets (400k for proof-verifying
# actions, the 200k default otherwise), on an Authority-priced market and on a Pyth-priced one (prices written by a local stand-in
# for the Pyth receiver, local-e2e/mock-pyth-receiver).
#
# The program verifies BLS12-381 proofs with Solana's BLS12-381 syscalls (SIMD-0388). solana-program-test 2.3, which the Rust
# test suite uses, has no such syscalls and cannot load SBPFv3, so these checks run the SBPFv3 deploy build on a real
# solana-test-validator (4.3.0 or later) through client/scripts/measure-compute.mjs.
#
# Everything happens in a scratch copy of HEAD: fresh DEV zkeys (zk/scripts/setup-dev.mjs) with a matching vk.rs, and a scratch
# program id. The checkout, its keys and its program id are never touched.
#
# Usage: scripts/check-zk-compute.sh [out.json]
#   VALIDATOR_BIN  directory holding a solana-test-validator with SIMD-0388 (default: the first one on PATH)
#   Needs on PATH: solana and cargo-build-sbf 4.3.0 or later (CI lowers this with SBF_MIN_SOLANA), solana-keygen, anchor 0.31.1, node 22, npm.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$(realpath -m "${1:-$root/zk-compute-check.json}")"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

git -C "$root" archive HEAD | tar -x -C "$tmp"
cd "$tmp"
. scripts/sbf-common.sh
require_sbf_toolchain

# Fresh DEV keys and the vk.rs that matches them (scratch copy only). New keys need a proof version of their own, or
# export-vk refuses them.
(cd zk && npm ci --no-audit --no-fund && node scripts/setup-dev.mjs \
  && node scripts/new-proof-version.mjs "scratch keys for the compute check" && node scripts/export-vk.mjs)

# A scratch program id: the measurement loads the program at the address of target/deploy's keypair.
mkdir -p target/deploy
solana-keygen new --no-bip39-passphrase --silent --force -o target/deploy/ringside_zk_perps-keypair.json >/dev/null
pid="$(solana-keygen pubkey target/deploy/ringside_zk_perps-keypair.json)"
sed -i -E "s/^declare_id!\(\"[1-9A-HJ-NP-Za-km-z]+\"\);/declare_id!(\"$pid\");/" programs/ringside_zk_perps/src/lib.rs
grep -q "^declare_id!(\"$pid\");" programs/ringside_zk_perps/src/lib.rs

sbf_build -p ringside_zk_perps -- --features devnet 2>&1 | tee "$tmp/build.log"
require_sbpfv3 target/deploy/ringside_zk_perps.so
# The local stand-in for the Pyth receiver the measurement's Pyth market reads its prices from (never deployed anywhere).
(cd local-e2e/mock-pyth-receiver && cargo-build-sbf --arch "$SBF_ARCH" --tools-version "$SBF_TOOLS_VERSION")
require_sbpfv3 local-e2e/mock-pyth-receiver/target/deploy/mock_pyth_receiver.so
if grep -qi "stack offset" "$tmp/build.log"; then
  grep -i "stack offset" "$tmp/build.log" | sort -u
  echo "error: a zk program function overflows the 4 KB SBF stack frame" >&2
  exit 1
fi

cd client
npm ci --no-audit --no-fund
npm run build
# The upgrade gate finds the verifying keys in the program by their bytes: prove that on this real build and its vk.rs.
node scripts/zk-vk-in-binary.mjs ../target/deploy/ringside_zk_perps.so
PATH="${VALIDATOR_BIN:+$VALIDATOR_BIN:}$PATH" node scripts/measure-compute.mjs --out "$out"
node scripts/check-compute-budgets.mjs "$out"
echo "zk compute checks passed ($out)"
