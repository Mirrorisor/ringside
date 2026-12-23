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

# ringside_vaults is devnet only (docs/vaults.md): it is never built, checked or deployed here.
echo "▸ Building for mainnet (no devnet feature, SBPFv3)"
require_sbf_toolchain
(sbf_build -p ringside_launch && sbf_build -p ringside_perps) > /tmp/ringside-mainnet-build.log 2>&1 || { tail -30 /tmp/ringside-mainnet-build.log; exit 1; }
if grep -qi "stack offset" /tmp/ringside-mainnet-build.log; then
  grep -i "stack offset" /tmp/ringside-mainnet-build.log | sed -E 's/.*Function ([^ ]+) Stack/\1: Stack/' | sort -u
  echo "✗ A function overflows its 4 KB stack frame. Fix it before deploying."
  exit 1
fi
require_sbpfv3 target/deploy/ringside_launch.so target/deploy/ringside_perps.so

# CR-06: verified build. VERIFIABLE=1 rebuilds the programs with solana-verify build (Docker, pinned build image)
# from a tagged commit with a clean tree, as docs/ADMIN-MULTISIG-RUNBOOK.md asks for mainnet releases, and checks the
# result is SBPFv3. Without VERIFIABLE=1 the plain build above is kept, and the verified-build command is printed.
VERIFIABLE=${VERIFIABLE:-0}
case "$VERIFIABLE" in 1|true|yes) VERIFIABLE=1;; *) VERIFIABLE=0;; esac
RELEASE_TAG=$(git describe --tags --exact-match HEAD 2>/dev/null || true)
if [ "$VERIFIABLE" = 1 ]; then
  command -v solana-verify >/dev/null 2>&1 || { echo "✗ VERIFIABLE=1 needs solana-verify (cargo install solana-verify --locked) and Docker."; exit 1; }
  command -v docker >/dev/null 2>&1 || { echo "✗ VERIFIABLE=1 needs Docker for solana-verify build."; exit 1; }
  [ -n "$RELEASE_TAG" ] || { echo "✗ VERIFIABLE=1 builds from a tagged commit, and HEAD ($(git rev-parse --short HEAD)) has no tag. Tag the release commit first."; exit 1; }
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "✗ VERIFIABLE=1 needs a clean tree at tag $RELEASE_TAG (tracked files are modified)."
    exit 1
  fi
  echo "▸ Verified build of tag $RELEASE_TAG ($(git rev-parse HEAD)) with solana-verify"
  for p in ringside_launch ringside_perps; do
    solana-verify build --library-name "$p" --arch v3 --cargo-build-sbf-args="--tools-version $SBF_TOOLS_VERSION" > "/tmp/ringside-verify-$p.log" 2>&1 \
      || { tail -30 "/tmp/ringside-verify-$p.log"; echo "✗ solana-verify build failed for $p"; exit 1; }
  done
  require_sbpfv3 target/deploy/ringside_launch.so target/deploy/ringside_perps.so
fi

# CR-06: record the SHA-256 of every built program, so audits and multisig signers can compare bytes.
HASH_FILE=target/deploy/mainnet-sha256.txt
{
  echo "# commit $(git rev-parse HEAD) tag ${RELEASE_TAG:-none} mode $MODE build $([ "$VERIFIABLE" = 1 ] && echo solana-verify || echo anchor)"
  for p in "${PROGRAMS[@]}"; do sha256sum "target/deploy/$p.so"; done
} > "$HASH_FILE"
echo "▸ SHA-256 of the built programs (written to $HASH_FILE)"
sed 's/^/  /' "$HASH_FILE"
if [ "$VERIFIABLE" = 1 ]; then
  echo "  Verify later against the deployed programs:"
  for p in "${PROGRAMS[@]}"; do
    echo "    solana-verify verify-from-repo -u mainnet-beta --library-name $p --arch v3 --commit-hash $(git rev-parse HEAD) <PROGRAM_ID> https://github.com/Mirrorisor/ringside --cargo-build-sbf-args="--tools-version $SBF_TOOLS_VERSION""
  done
else
  echo "  For a verified build from a tagged commit: VERIFIABLE=1 bash scripts/mainnet.sh"
fi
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
