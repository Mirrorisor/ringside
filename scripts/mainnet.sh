#!/usr/bin/env bash
# Ringside mainnet build. Builds WITHOUT the devnet feature (30 SOL virtual
# curves, mainnet Raydium program/config/fee receiver, 10% max cap), stops on
# any SBF stack-frame warning, and prints the deploy and configuration steps.
# It does not deploy on its own: mainnet deploys go through a multisig.
set -euo pipefail
. "$HOME/.cargo/env" 2>/dev/null || true
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
cd "$(dirname "$0")/.."
. scripts/sbf-common.sh

# LAUNCH_ONLY=1: launchpad-only release. Only ringside_launch is checked and deployed; the perps program is not.
# The build still covers both programs (`anchor build -p` for each; the zk program is excluded, its dev keys only build with devnet), so the audited launch .so is byte-for-byte what
# the full release builds and nothing else changes; the perps .so is simply never deployed.
LAUNCH_ONLY=${LAUNCH_ONLY:-0}
case "$LAUNCH_ONLY" in 1|true|yes) PROGRAMS=(ringside_launch); MODE="launch-only";; *) PROGRAMS=(ringside_launch ringside_perps); MODE="full";; esac
echo "▸ Release mode: $MODE (${PROGRAMS[*]})"

echo "▸ Building for mainnet (no devnet feature, SBPFv3)"
require_sbf_toolchain
(anchor build -p ringside_launch --tools-version "$SBF_TOOLS_VERSION" && anchor build -p ringside_perps --tools-version "$SBF_TOOLS_VERSION") > /tmp/ringside-mainnet-build.log 2>&1 || { tail -30 /tmp/ringside-mainnet-build.log; exit 1; }
if grep -qi "stack offset" /tmp/ringside-mainnet-build.log; then
  grep -i "stack offset" /tmp/ringside-mainnet-build.log | sed -E 's/.*Function ([^ ]+) Stack/\1: Stack/' | sort -u
  echo "✗ A function overflows its 4 KB stack frame. Fix it before deploying."
  exit 1
fi
require_sbpfv3 target/deploy/ringside_launch.so target/deploy/ringside_perps.so
# Program binaries hold addresses as raw bytes, so decode the devnet Raydium ID and search for those.
if python3 - target/deploy/ringside_launch.so <<'PY'
import sys
A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
n = 0
for ch in "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb":
    n = n * 58 + A.index(ch)
devnet_raydium = n.to_bytes(32, "big")
sys.exit(0 if devnet_raydium in open(sys.argv[1], "rb").read() else 1)
PY
then
  echo "✗ The launch program still references Raydium's DEVNET program. Was the devnet feature left on?"
  exit 1
fi
# The mainnet program IDs. The keypair files live offline: copy them from the offline backup into target/deploy/
# (never commit them) only for the mainnet deploy; the deploy commands below use them.
declare -A MAINNET_ID=(
  [ringside_launch]=93SNU1SHESDHoMkHqyd24wy7NMnRSxJvvpvHWj3UEf7w
  [ringside_perps]=FdgkU8W4pGfMHSxbL3ZAfAVmuKkP7vRogdZuF3NzRnLw
)
for p in "${PROGRAMS[@]}"; do
  have=$(solana address -k "target/deploy/$p-keypair.json" 2>/dev/null || true)
  if [ "$have" != "${MAINNET_ID[$p]}" ]; then
    echo "✗ target/deploy/$p-keypair.json is '${have:-missing}', expected ${MAINNET_ID[$p]}."
    echo "  Copy the offline backups to target/deploy/ringside_launch-keypair.json and target/deploy/ringside_perps-keypair.json"
    echo "  (never commit them), then re-run. anchor build creates a random keypair when none exists: delete that one first."
    exit 1
  fi
done
for p in "${PROGRAMS[@]}"; do
  printf "  %-16s %s  %s bytes\n" "$p" "$(solana address -k target/deploy/$p-keypair.json)" "$(stat -c%s target/deploy/$p.so)"
done

if [ "$MODE" = "launch-only" ]; then
cat <<'MSG'

✓ Mainnet build is clean (launch-only: ringside_perps is NOT deployed). Remaining steps:

  1. Audit sign-off on exactly this build of the launch program (sha256sum target/deploy/ringside_launch.so).
  2. Deploy with a funded deployer (the deployer key is the upgrade authority until step 4):
       solana program deploy target/deploy/ringside_launch.so --program-id target/deploy/ringside_launch-keypair.json -u mainnet-beta
  3. Configure FIRST (dry run, then CONFIRM=yes) with the deployer key; no USDC or perps IDL needed:
       cd client && LAUNCH_ONLY=1 ANCHOR_PROVIDER_URL=<mainnet RPC> FEE_RECIPIENT=<treasury> INSURANCE_RECIPIENT=<insurance> \
         MULTISIG=<SQUADS_VAULT> npx tsx scripts/init-mainnet.ts
  4. Then move the upgrade authority to the Squads multisig:
       solana program set-upgrade-authority <LAUNCH_PROGRAM_ID> --new-upgrade-authority <SQUADS_VAULT> -u mainnet-beta
  5. Start the keeper with PERPS_ENABLED=0 (NETWORK=mainnet) and the relayer; build the app with VITE_PERPS=0 VITE_NETWORK=mainnet.
MSG
exit 0
fi
cat <<'MSG'

✓ Mainnet build is clean. Remaining steps (see the spec's Mainnet launch checklist):

  1. Audits signed off on exactly this build (compare the .so hashes: sha256sum target/deploy/*.so).
  2. Deploy each program with a funded deployer (the deployer key is the upgrade authority until step 4):
       solana program deploy target/deploy/ringside_launch.so --program-id target/deploy/ringside_launch-keypair.json -u mainnet-beta
       solana program deploy target/deploy/ringside_perps.so  --program-id target/deploy/ringside_perps-keypair.json  -u mainnet-beta
  3. Configure FIRST (dry run, then CONFIRM=yes), with the deployer key: initialize_global and
     initialize_vault accept only the programs' upgrade authority, and the script checks every field
     of anything that already exists. The same run makes the SEED DEPOSIT (deposit_to_treasury,
     SEED_DEPOSIT_USDC, default 1000; LP shares owned by the multisig) right after the vault and
     treasury exist and before the admin handover, so fund the deployer wallet's USDC account first
     (the script refuses to start otherwise). Do not announce the vault before it prints "seed deposit":
       cd client && ANCHOR_PROVIDER_URL=<mainnet RPC> FEE_RECIPIENT=<treasury> INSURANCE_RECIPIENT=<insurance> \
         MULTISIG=<SQUADS_VAULT> [SEED_DEPOSIT_USDC=1000] npx tsx scripts/init-mainnet.ts
  4. Then move both upgrade authorities to the Squads multisig:
       solana program set-upgrade-authority <PROGRAM_ID> --new-upgrade-authority <SQUADS_VAULT> -u mainnet-beta
  5. Start two keepers (PYTH_API_KEY, NETWORK=mainnet) and the relayer, then open the beta.
MSG
