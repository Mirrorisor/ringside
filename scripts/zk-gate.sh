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
