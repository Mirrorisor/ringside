# Sourced by the scripts that deploy ringside_zk_perps (don't run it). No upgrade of a deployed program goes ahead unless
# client/scripts/zk-cutover-check.mjs passes against that program: a failed check or a failed RPC read stops the deploy.

# A pass is exit 0 AND a last line starting READY or OVERRIDE, so a check that did not run cannot count as one.
# zk_drain_gate <repo root> <rpc url> <program id> [check flags...]
zk_drain_gate() {
  local repo="$1" rpc="$2" id="$3" out rc=0
  shift 3
  out=$(cd "$repo/client" && { [ -d node_modules ] || npm ci --silent; } && npm run --silent build \
    && node scripts/zk-cutover-check.mjs --rpc "$rpc" --program "$id" "$@") || rc=$?
  printf '%s\n' "$out"
  [ "$rc" -eq 0 ] && printf '%s\n' "$out" | tail -n 1 | grep -Eq '^(READY:|OVERRIDE )'
}

# The zk program reads launch curves behind a perps market at their current size only: a build from this tree must not be deployed while
# a curve is still the old size, unless the program it goes to cannot read one. client/scripts/zk-curve-size-check.mjs decides that from
# the chain: nothing deployed at the id (a first deploy), or every ZkMarket of the deployed program read and none PerpsMarket-priced.
# Without a program id it asks for every curve at the current size (devnet.sh, which upgrades the launch program too).
# zk_curve_gate <repo root> <rpc url> [zk program id]
zk_curve_gate() {
  local repo="$1" rpc="$2" out rc=0 target=()
  [ $# -lt 3 ] || target=(--zk-program "$3")
  out=$(node "$repo/client/scripts/zk-curve-size-check.mjs" --rpc "$rpc" "${target[@]}") || rc=$?
  printf '%s\n' "$out"
  [ "$rc" -eq 0 ] && printf '%s\n' "$out" | tail -n 1 | grep -q '^READY:'
}
