#!/usr/bin/env bash
# Ringside: build, deploy to Solana devnet and run the smoke test.
# Run from the repo root in Linux, macOS or WSL (Ubuntu) on Windows:
#   bash scripts/devnet.sh [--strand-accounts] [--no-markets-yet]
# If the ZK program is already deployed, `anchor deploy` below upgrades it, so the drain check (scripts/zk-gate.sh) must pass first.
# It asks for a drain only when the verifying keys change, or it cannot tell. The local zk/build keys are needed for that, and for a first
# deploy, which is checked too: the build must hold vk.rs's keys and those must be the local keys'.
# --strand-accounts goes ahead although ZK accounts are not Done, after printing how many would be stranded.
# --no-markets-yet: the ZK program is already deployed but has no market yet (e.g. a re-run before the first one is created).
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/sbf-common.sh
. scripts/zk-gate.sh
STRAND= NOMARKETS=
for a in "$@"; do
  case "$a" in
    --strand-accounts) STRAND=--strand-accounts ;;
    --no-markets-yet) NOMARKETS=--no-markets-yet ;;
    *) echo "usage: bash scripts/devnet.sh [--strand-accounts] [--no-markets-yet]" >&2; exit 2 ;;
  esac
done

ANCHOR_VERSION=0.31.1
NEED_SOL=9   # the least to start with: program deploys at ~3 SOL or more each, plus test transactions
RPC=${RPC_URL:-https://api.devnet.solana.com}

say() { printf '\n\033[1m▸ %s\033[0m\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

# --- Toolchain ---------------------------------------------------------------
if [ "$(uname -s)" = Linux ] && have apt-get && ! dpkg -s libudev-dev >/dev/null 2>&1; then
  say "Installing build packages (needs sudo)"
  sudo apt-get update -y && sudo apt-get install -y build-essential pkg-config libudev-dev libssl-dev curl git
fi
if ! have cargo; then
  say "Installing Rust"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
fi
# shellcheck disable=SC1091
. "$HOME/.cargo/env"
if ! have solana; then
  say "Installing the Solana CLI (Agave stable)"
  sh -c "$(curl -sSfL https://release.anza.xyz/stable/install)"
fi
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
# Never ask avm's `anchor` anything when the pinned binary is there: the proxy also switches the Solana release (scripts/sbf-common.sh).
if ! have "$(sbf_anchor_bin)" || ! "$(sbf_anchor_bin)" --version | grep -q "$ANCHOR_VERSION"; then
  say "Installing Anchor $ANCHOR_VERSION (compiles once, takes a few minutes)"
  have avm || cargo install --git https://github.com/solana-foundation/anchor avm --force
  avm install "$ANCHOR_VERSION" && avm use "$ANCHOR_VERSION"
fi
if ! have node || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  say "Installing Node.js 22 (needs sudo)"
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
solana --version; "$(sbf_anchor_bin)" --version

# --- Wallet and SOL ------------------------------------------------------------
# Global CLI default: the public devnet moniker, never $RPC (it may carry an API key, which would
# then sit in ~/.config/solana/cli/config.yml and show in every `solana config get`).
solana config set --url devnet >/dev/null
WALLET="$HOME/.config/solana/id.json"
if [ ! -f "$WALLET" ]; then
  say "Creating a devnet wallet at $WALLET"
  solana-keygen new --no-bip39-passphrase -o "$WALLET"
fi
ADDR=$(solana address)
balance() { solana balance --lamports | awk '{print int($1/1000000000)}'; }
say "Wallet $ADDR has $(balance) SOL on devnet"
tries=0
while [ "$(balance)" -lt "$NEED_SOL" ] && [ $tries -lt 5 ]; do
  solana airdrop 2 >/dev/null 2>&1 && echo "  airdropped 2 SOL" || { echo "  airdrop refused (rate limit)"; sleep 8; }
  tries=$((tries + 1))
done
if [ "$(balance)" -lt "$NEED_SOL" ]; then
  echo
  echo "Need about $NEED_SOL devnet SOL and have $(balance)."
  echo "Get more at https://faucet.solana.com for address: $ADDR"
  echo "Then run this script again; it picks up where it left off."
  exit 1
fi

# --- Build and deploy ------------------------------------------------------------
say "Generating program keys (first run) and syncing program IDs"
sbf_anchor keys sync
# The vault id has one source, the program's declare_id!: the SDK, the IDL and Anchor.toml follow it, or nothing is built.
node client/scripts/vaults-id.mjs sync
node client/scripts/vaults-id.mjs check
say "Building (SBF, SBPFv3)"
# Every program with the devnet feature: devnet program ids and constants, and opening windows allowed.
# The zk program has dev verifying keys, so it only builds with --features devnet (CIR-1). `anchor deploy` below
# also deploys it, so it is built here, with the feature, rather than left out (a stale .so must never be deployed).
# The same goes for the vault program, which is devnet only: without the feature it refuses to create a vault.
require_sbf_toolchain
sbf_build -p ringside_launch -- --features devnet
sbf_build -p ringside_perps -- --features devnet
sbf_build -p ringside_zk_perps -- --features devnet
sbf_build -p ringside_vaults -- --features devnet
require_sbpfv3 target/deploy/ringside_launch.so target/deploy/ringside_perps.so target/deploy/ringside_zk_perps.so target/deploy/ringside_vaults.so
say "Running unit and integration tests"
cargo test --quiet --workspace --exclude ringside_zk_perps
cargo test --quiet -p ringside_zk_perps --features devnet   # the zk program needs the feature (CIR-1)
say "Checking that no ZK position would be stranded"
# The same public devnet that `--provider.cluster devnet` deploys to, whatever RPC_URL says.
zk_drain_gate . https://api.devnet.solana.com "$(solana address -k target/deploy/ringside_zk_perps-keypair.json)" --so "$PWD/target/deploy/ringside_zk_perps.so" --allow-new $STRAND $NOMARKETS \
  || { echo "Not deploying: the drain check did not pass (see docs/zk-bls12381-cutover.md)." >&2; exit 1; }
say "Checking that every launch curve is at the current size"
# No program id here, unlike zk-upgrade.sh: `anchor deploy` also upgrades the launch program, which needs its curves resized anyway.
zk_curve_gate . https://api.devnet.solana.com \
  || { echo "Not deploying: resize the curves first (bash scripts/upgrade.sh)." >&2; exit 1; }
say "Deploying to devnet"
sbf_anchor deploy --provider.cluster devnet

LAUNCH_ID=$(solana address -k target/deploy/ringside_launch-keypair.json)
PERPS_ID=$(solana address -k target/deploy/ringside_perps-keypair.json)
echo "  ringside_launch  $LAUNCH_ID"
echo "  ringside_perps   $PERPS_ID"

# --- Smoke test on devnet ------------------------------------------------------------
say "Bootstrapping and running the devnet smoke test"
cd client
npm install --silent
ANCHOR_PROVIDER_URL="$RPC" ANCHOR_WALLET="$WALLET" npx tsx scripts/bootstrap-devnet.ts

cat <<MSG

Deployed. Vaults need their config once before anyone can create one (it asks before sending):
  cd client && npx tsx scripts/init-vaults-config.ts <mock USDC mint from devnet-deployment.json>

To run the services against devnet:
  cd client
  PERPS_PROGRAM_ID=$PERPS_ID RPC_URL=$RPC KEEPER_KEY=<base58 secret> USDC_MINT=<from devnet-deployment.json> npm run keeper
  PERPS_PROGRAM_ID=$PERPS_ID RPC_URL=$RPC RELAYER_KEY=<base58 secret> npm run relayer
MSG
