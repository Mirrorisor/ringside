#!/usr/bin/env bash
# Upgrades an already deployed ringside_zk_perps program with target/deploy/ringside_zk_perps.so.
#   bash scripts/zk-upgrade.sh --program <program id> --keypair <upgrade authority keypair> [--url <rpc url>] [--strand-accounts] [--no-markets-yet]
# Order: the .so must be SBPFv3; the drain check must pass against that program on that cluster; every launch curve on that cluster must
# be at the current size (run scripts/upgrade.sh first), unless every ZkMarket of the program was read and none is PerpsMarket-priced,
# the only kind that reads a curve; then `solana program deploy`.
# The check asks for a drain only when the verifying keys change (or it cannot tell); otherwise it says so and passes.
# --strand-accounts goes ahead although accounts are not Done, after printing how many would be stranded. It overrides nothing else.
# --no-markets-yet: the program is deployed but has no market and no account yet (otherwise a program with no market is refused).
# Build first (docs/zk-devnet.md step 2). This never does a first deploy.
set -euo pipefail
usage() { echo "usage: bash scripts/zk-upgrade.sh --program <id> --keypair <path> [--url <rpc url>] [--strand-accounts] [--no-markets-yet]" >&2; exit 2; }

ID= KEYPAIR= URL=https://api.devnet.solana.com STRAND= NOMARKETS=
while [ $# -gt 0 ]; do
  case "$1" in
    --program) ID=${2:-}; shift 2 || usage ;;
    --keypair) KEYPAIR=${2:-}; shift 2 || usage ;;
    --url) URL=${2:-}; shift 2 || usage ;;
    --strand-accounts) STRAND=--strand-accounts; shift ;;
    --no-markets-yet) NOMARKETS=--no-markets-yet; shift ;;
    *) usage ;;
  esac
done
[ -n "$ID" ] && [ -n "$KEYPAIR" ] || usage
# The check and the deploy must talk to the same cluster, so a CLI moniker ("devnet") is not accepted.
case "$URL" in http://*|https://*) ;; *) echo "--url must be a full http(s) RPC URL" >&2; exit 2 ;; esac
case "$KEYPAIR" in /*) ;; *) KEYPAIR="$PWD/$KEYPAIR" ;; esac

cd "$(dirname "$0")/.."
. scripts/sbf-common.sh
. scripts/zk-gate.sh
SO=target/deploy/ringside_zk_perps.so

require_sbpfv3 "$SO"
zk_drain_gate . "$URL" "$ID" --so "$PWD/$SO" $STRAND $NOMARKETS || { echo "Not deploying: the drain check did not pass." >&2; exit 1; }
zk_curve_gate . "$URL" "$ID" || { echo "Not deploying: resize the launch curves first (bash scripts/upgrade.sh)." >&2; exit 1; }
solana program deploy "$SO" --program-id "$ID" --keypair "$KEYPAIR" --url "$URL"
