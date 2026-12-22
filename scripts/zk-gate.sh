# Sourced by the scripts that deploy ringside_zk_perps (don't run it). No upgrade of a deployed program goes ahead unless
# client/scripts/zk-cutover-check.mjs passes against that program: a failed check or a failed RPC read stops the deploy.

# zk_drain_gate <repo root> <rpc url> <program id> [check flags...]
zk_drain_gate() {
  local repo="$1" rpc="$2" id="$3"
  shift 3
  (cd "$repo/client" && { [ -d node_modules ] || npm ci --silent; } && npm run --silent build \
    && node scripts/zk-cutover-check.mjs --rpc "$rpc" --program "$id" "$@")
}
