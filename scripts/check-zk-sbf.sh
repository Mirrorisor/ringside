#!/usr/bin/env bash
# M5: SBF-level checks for the zk program.
#  1. The deploy build (SBPFv3, platform tools v1.57, devnet feature) must have no stack-frame warnings.
#  2. Compute units against the client's budgets: scripts/check-zk-compute.sh. The program verifies BLS12-381 proofs with
#     Solana's BLS12-381 syscalls (SIMD-0388), which program-test 2.3 does not have, so tests/tests/zk_sbf.rs can no longer run
#     the proof paths; the compute check runs the SBPFv3 build on a local solana-test-validator 4.3.0 instead.
# Usage: scripts/check-zk-sbf.sh   (from anywhere; needs cargo-build-sbf)
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
. "$root/scripts/sbf-common.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

cd "$root/programs/ringside_zk_perps"
cargo-build-sbf --features devnet --arch v3 --tools-version v1.57 2>&1 | tee "$tmp/build-v3.log"
# The deploy build must be SBPFv3 (ELF e_flags 0x3).
require_sbpfv3 "$root/target/deploy/ringside_zk_perps.so"

if grep -qi "stack offset" "$tmp/build-v3.log"; then
  grep -i "stack offset" "$tmp/build-v3.log" | sort -u
  echo "error: a zk program function overflows the 4 KB SBF stack frame" >&2
  exit 1
fi

echo "zk SBF build checks passed; run scripts/check-zk-compute.sh for compute units"
