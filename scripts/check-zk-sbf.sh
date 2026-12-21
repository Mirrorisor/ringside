#!/usr/bin/env bash
# M5: SBF-level checks for the zk program.
#  1. The deploy build (SBPFv3, platform tools v1.57, devnet feature) must have no stack-frame warnings.
#  2. A default-arch build of the same source (program-test 2.3 cannot load SBPFv3) runs tests/tests/zk_sbf.rs, which checks the
#     compute units of the heaviest paths against the client's budgets and fails on any run-time SBF stack overflow.
# Usage: scripts/check-zk-sbf.sh   (from anywhere; needs cargo-build-sbf)
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
. "$root/scripts/sbf-common.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

cd "$root/programs/ringside_zk_perps"
cargo-build-sbf --features devnet --arch v3 --tools-version v1.57 2>&1 | tee "$tmp/build-v3.log"
cargo-build-sbf --features devnet --tools-version v1.57 --sbf-out-dir "$tmp/so" 2>&1 | tee "$tmp/build-test.log"
# The deploy build must be SBPFv3 (ELF e_flags 0x3).
require_sbpfv3 "$root/target/deploy/ringside_zk_perps.so"

if grep -qi "stack offset" "$tmp/build-v3.log" "$tmp/build-test.log"; then
  grep -i "stack offset" "$tmp/build-v3.log" "$tmp/build-test.log" | sort -u
  echo "error: a zk program function overflows the 4 KB SBF stack frame" >&2
  exit 1
fi

cd "$root/tests"
SBF_OUT_DIR="$tmp/so" cargo test --test zk_sbf -- --ignored --nocapture 2>&1 | grep -E "^CU |^test |test result|panicked|error" 
test "${PIPESTATUS[0]}" -eq 0
echo "zk SBF checks passed"
