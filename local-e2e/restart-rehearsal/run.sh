#!/usr/bin/env bash
# Rehearses the devnet restart of the private program at a NEW address (docs/zk-bls12381-cutover.md, path B) on this machine only:
# the old program beside the new one on a local validator, with throwaway keys. Nothing is sent to devnet or mainnet.
#
#   bash local-e2e/restart-rehearsal/run.sh
#
# What it needs: Agave 4.3.0+ (solana, solana-test-validator, spl-token) and cargo-build-sbf on PATH, anchor, node 22, Chrome, the kept
# BLS12-381 proving files (KEYS) and, for the old side, the deployed build's BN254 proving files (OLD_KEYS). README.md has the settings.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
WORK=${WORK:-/tmp/ringside-restart-rehearsal}
# The defaults are where the founder steps keep them on the laptop.
KEYS=${KEYS:-$HOME/zk-devnet/circuit-freeze-v1}
OLD_KEYS=${OLD_KEYS:-$HOME/zk-devnet/old-proving-files/zk-build}
OLD_REF=${OLD_REF:-f66a7f3}
NEW_REF=${NEW_REF:-HEAD}
CARGO_LOCK=${CARGO_LOCK:-/tmp/ringside-cargo.lock}
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$WORK/target}
OLD_ID=5W81v1LjznaK8m4cbxLVeFUgzF1w8hjRwze2fzPpPbUM
RPC=http://127.0.0.1:8899
PAGE=http://localhost:8443
PORTS="8899 8900 8901 8443 8898 8791 8792"
K=$WORK/keys L=$WORK/logs
B=$WORK/built # what a full run built, for PAGES_ONLY

say() { printf '\n== %s (%ss since start)\n' "$*" "$SECONDS"; }
die() { echo "STOP: $*" >&2; exit 1; }
mask() { sed "s/${NEW_ID:-no-id-yet}/<NEW_ID>/g"; }
quiet() { grep -vE '^bigint: Failed to load bindings' || true; }
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
free_gb() { df -Pk /tmp | awk 'NR==2 { printf "%d", $4 / 1048576 }'; }

# ---- processes: each is started directly (so the saved PID is the program's own), stopped by PID, and its port checked ------------
declare -A PIDS=()
start() { local name=$1; shift; "$@" >>"$L/$name.log" 2>&1 & PIDS[$name]=$!; }
stop() {
  local name=$1 pid=${PIDS[$1]:-}
  [ -n "$pid" ] || return 0
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 100); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
  kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null || true
  unset "PIDS[$name]"
}
cleanup() {
  local rc=$? name port
  for name in "${!PIDS[@]}"; do stop "$name"; done
  sleep 1
  for port in $PORTS; do listening "$port" && echo "WARNING: port $port is still open" >&2; done
  rm -rf "${WORK:?}/ledger"
  echo "stopped every process started here; logs in $L (exit $rc)"
}

# ---- preflight ----------------------------------------------------------------------------------------------------------------
for c in solana solana-keygen solana-test-validator spl-token cargo-build-sbf anchor node npm git python3 sha256sum flock; do
  command -v "$c" >/dev/null || die "$c is not on PATH"
done
for port in $PORTS; do listening "$port" && die "port $port is in use; stop what holds it first"; done
[ -d "$REPO/client/node_modules" ] || die "run npm ci in $REPO/client first (the browser harness uses it)"
[ "$(free_gb)" -ge 3 ] || die "less than 3 GB free in /tmp"
[ -f "$KEYS/SHA256SUMS" ] || die "no kept proving files at KEYS=$KEYS"
(cd "$KEYS" && sha256sum --quiet -c SHA256SUMS) || die "the kept proving files do not match SHA256SUMS"
program_trees() { git -C "$REPO" rev-parse "$1:programs"; }
if [ -n "${PAGES_ONLY:-}" ]; then
  [ -f "$B/trees" ] || die "PAGES_ONLY needs a full run in this WORK first"
  [ "$(program_trees "$NEW_REF")" = "$(cat "$B/trees")" ] || die "the programs changed since the full run; run it again without PAGES_ONLY"
  OLD_SO=$B/old.so NEW_SO=$B/new.so NEW_PROGRAM_KEYPAIR=$B/new-program.json SKIP_IDL=1 SKIP_TESTS=1
fi
rm -rf "${WORK:?}/site" "${WORK:?}/ledger" "${WORK:?}/pages" "${WORK:?}/continue"
rm -f "${WORK:?}"/*.db* "${WORK:?}/faucet-claims.json"
mkdir -p "$L" "$WORK/site/srv" "$WORK/site/zk-pilot" && mkdir -p -m 700 "$K"
trap cleanup EXIT
trap 'exit 130' INT TERM

# ---- throwaway keys (never printed: --silent) ---------------------------------------------------------------------------------
keygen() { [ -f "$K/$1.json" ] || solana-keygen new --no-bip39-passphrase --silent -o "$K/$1.json" >/dev/null; }
pub() { solana-keygen pubkey "$K/$1.json"; }
TRADERS="alice bob carol eve nina omar pia"
for n in deploy-wallet authority faucet new-program buffer upgrade-buffer $TRADERS; do keygen "$n"; done
[ -n "${NEW_PROGRAM_KEYPAIR:-}" ] && cp "$NEW_PROGRAM_KEYPAIR" "$K/new-program.json"
NEW_ID=$(pub new-program)

# ---- copies of the two trees (the throwaway id is written only into the copy) ---------------------------------------------------
say "copies of $OLD_REF and $NEW_REF"
for t in old new; do
  ref=$OLD_REF; [ $t = new ] && ref=$NEW_REF
  mkdir -p "$WORK/$t"
  git -C "$REPO" archive "$ref" | tar -x -C "$WORK/$t"
done
for d in old/client new/client new/zk; do # reinstalled when a later run brings other dependencies
  cmp -s "$WORK/$d/package-lock.json" "$WORK/$d/node_modules/.from-lock" || (cd "$WORK/$d" && npm ci --silent && cp package-lock.json node_modules/.from-lock)
done
mkdir -p "$WORK/old/zk/build" && cp -R "$OLD_KEYS"/*_js "$OLD_KEYS"/*_final.zkey "$WORK/old/zk/build/"

# avm's pinned binary when there is one: its `anchor` proxy also switches the Solana release (scripts/sbf-common.sh).
ANCHOR=$(. "$REPO/scripts/sbf-common.sh" && sbf_anchor_bin)

say "old program"
if [ -z "${OLD_SO:-}" ]; then
  # The deployed branch pins anchor 0.31.3; this builds with the installed anchor instead.
  sed -i "s/anchor_version = \"0.31.3\"/anchor_version = \"$("$ANCHOR" --version | awk '{print $2}')\"/" "$WORK/old/Anchor.toml"
  (cd "$WORK/old" && CARGO_TARGET_DIR="$WORK/old-target" flock "$CARGO_LOCK" "$ANCHOR" build --no-idl -p ringside_zk_perps -- --features devnet --arch v3 --tools-version v1.57) >"$L/old-build.log" 2>&1
  cp "$WORK/old-target/deploy/ringside_zk_perps.so" "$WORK/old.so"
  rm -rf "${WORK:?}/old-target"
  OLD_SO=$WORK/old.so
fi
(cd "$WORK/old/client" && npm run --silent build)

say "new tree at a throwaway id: keys, check-vk"
N=$WORK/new
sed -i "s/^declare_id!(\"[A-Za-z0-9]*\");/declare_id!(\"$NEW_ID\");/" "$N/programs/ringside_zk_perps/src/lib.rs"
python3 - "$N/Anchor.toml" "$NEW_ID" <<'EOF'
import re, sys
path, pid = sys.argv[1:]
head, devnet = open(path).read().split("[programs.devnet]")
devnet = re.sub(r'(ringside_zk_perps = ")[^"]+(")', lambda m: m[1] + pid + m[2], devnet, count=1)
open(path, "w").write(head + "[programs.devnet]" + devnet)
EOF
grep -q "$NEW_ID" "$N/programs/ringside_zk_perps/src/lib.rs" && grep -q "$NEW_ID" "$N/Anchor.toml" || die "the new id was not set"
mkdir -p "$N/zk/build" && cp -R "$KEYS"/. "$N/zk/build/"
(cd "$N/zk" && npm run --silent check-vk)
(cd "$N/client" && npm run --silent build)

say "new program: SBPFv3, devnet feature"
# A target dir shared with other work gets its own zk build back afterwards (copies only; nothing is removed from it).
# The sources are touched first: cargo would otherwise take another tree's newer output for this one's.
sbf_zk() { # <tree> <log> : builds the zk program of <tree> into <tree>/target/deploy
  mkdir -p "$WORK/kept"
  flock "$CARGO_LOCK" bash -c '
    set -e
    out=$CARGO_TARGET_DIR/deploy
    for f in ringside_zk_perps.so ringside_zk_perps-keypair.json; do [ -f "$out/$f" ] && cp -p "$out/$f" "'"$WORK"'/kept/$f"; done
    restore() { for f in ringside_zk_perps.so ringside_zk_perps-keypair.json; do if [ -f "'"$WORK"'/kept/$f" ]; then cp -p "'"$WORK"'/kept/$f" "$out/$f"; fi; done; }
    trap restore EXIT
    cd "'"$1"'" && find programs -name "*.rs" -exec touch {} + && . scripts/sbf-common.sh && require_sbf_toolchain && sbf_build -p ringside_zk_perps -- --features devnet
    mkdir -p target/deploy && cp "$out/ringside_zk_perps.so" target/deploy/' >"$2" 2>&1
}
idl_zk() { # <tree> <out.json> <log> : anchor 0.31.1 wants nightly for the IDL; RUSTC_BOOTSTRAP lets an installed stable one do it.
  (cd "$1" && flock "$CARGO_LOCK" bash -c 'find programs -name "*.rs" -exec touch {} + && RUSTC_BOOTSTRAP=1 RUSTUP_TOOLCHAIN='"${IDL_TOOLCHAIN:-stable}"' "'"$ANCHOR"'" idl build -p ringside_zk_perps -o "'"$2"'" -- --features devnet') >"$3" 2>&1
}
if [ -z "${NEW_SO:-}" ]; then
  sbf_zk "$N" "$L/new-build.log" || die "the build failed, see $L/new-build.log"
else
  mkdir -p "$N/target/deploy" && cp "$NEW_SO" "$N/target/deploy/ringside_zk_perps.so"
fi
SO=$N/target/deploy/ringside_zk_perps.so
(cd "$N" && . scripts/sbf-common.sh && require_sbpfv3 "$SO")
python3 - "$SO" "$NEW_ID" <<'EOF' || die "the build does not carry the new id"
import sys
A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
n = 0
for c in sys.argv[2]:
    n = n * 58 + A.index(c)
sys.exit(0 if n.to_bytes(32, "big") in open(sys.argv[1], "rb").read() else 1)
EOF

# The target dir may be shared, so say exactly which binary the run goes on with: its hash, size and the id built into it.
record() { # <label> <.so>
  python3 - "$2" "$NEW_ID" "$N/target/idl/ringside_zk_perps.json" "$OLD_ID" <<'EOF' || die "$1: not a build of this run's program id"
import hashlib, json, sys
A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
def raw(s):
    n = 0
    for c in s:
        n = n * 58 + A.index(c)
    return n.to_bytes(32, "big")
so, new, idl, old = sys.argv[1:]
b = open(so, "rb").read()
others = [json.load(open(idl))["address"], old]
print(f"sha256 {hashlib.sha256(b).hexdigest()}, {len(b)} bytes, declares the run's throwaway id and neither the repository's nor the old one")
sys.exit(0 if raw(new) in b and not any(raw(o) in b for o in others) else 1)
EOF
}
record "new program" "$SO"

if [ -z "${SKIP_IDL:-}" ]; then
  say "IDL check"
  idl_zk "$N" "$WORK/built-idl.json" "$L/idl-build.log" || die "the IDL build failed, see $L/idl-build.log"
  python3 - "$WORK/built-idl.json" "$N/target/idl/ringside_zk_perps.json" <<'EOF' || die "the committed IDL is stale"
import json, sys
A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
def raw(s):
    n = 0
    for c in s:
        n = n * 58 + A.index(c)
    return list(n.to_bytes(32, "big"))
built, committed = (json.load(open(p)) for p in sys.argv[1:])
new, old = raw(built["address"]), raw(committed["address"])
def walk(x):  # the id is also a constant PDA seed (program_data)
    if isinstance(x, dict):
        if x.get("kind") == "const" and x.get("value") == new:
            x["value"] = old
        for v in x.values():
            walk(v)
    elif isinstance(x, list):
        for v in x:
            walk(v)
walk(built)
built["address"] = committed["address"]
print("IDL identical apart from the program id" if built == committed else "IDL DIFFERS")
sys.exit(0 if built == committed else 1)
EOF
fi

if [ -z "${SKIP_TESTS:-}" ]; then
  say "local validator tests at the new id (real proofs)"
  (cd "$N/client" && ZK_LOCALNET_PROGRAM_ID=$NEW_ID npm run --silent test:zk-int) >"$L/zk-int.log" 2>&1 || die "test:zk-int failed, see $L/zk-int.log"
  grep PASS "$L/zk-int.log" | tail -1 | cut -c1-60
  (cd "$N/client" && ZK_LOCALNET_PROGRAM_ID=$NEW_ID npm run --silent test:zk-int-multi) >"$L/zk-int-multi.log" 2>&1 || die "test:zk-int-multi failed"
  grep PASS "$L/zk-int-multi.log" | tail -1 | cut -c1-60
  say "compute of every action, on Authority-priced and Pyth-priced markets (local receiver stand-in)"
  flock "$CARGO_LOCK" cargo-build-sbf --arch v3 --tools-version v1.57 --manifest-path "$N/local-e2e/mock-pyth-receiver/Cargo.toml" --sbf-out-dir "$WORK/mock-pyth" >"$L/mock-pyth.log" 2>&1
  (cd "$N/client" && ZK_LOCALNET_PROGRAM_ID=$NEW_ID node scripts/measure-compute.mjs --mock-pyth "$WORK/mock-pyth/mock_pyth_receiver.so" --out "$L/measure.json") >"$L/measure.log" 2>&1 || die "the compute measurement failed, see $L/measure.log"
  (cd "$N/client" && node scripts/check-compute-budgets.mjs "$L/measure.json") >"$L/budgets.log" 2>&1 || die "over a compute budget, see $L/budgets.log"
  tail -1 "$L/budgets.log"
  (cd "$N/client" && node scripts/zk-vk-in-binary.mjs "$SO" 2>&1 | quiet | tail -1)
fi

# A second build of the new program at the next proof version (same keys), for the refund of outdated positions.
X=$WORK/outdated
if [ -z "${PAGES_ONLY:-}" ]; then
  say "second build at the next proof version (for refund_outdated)"
  mkdir -p "$X" && (cd "$N" && tar -c --exclude=node_modules --exclude=target/deploy --exclude=zk/build --exclude=client/dist --exclude=client/dist-app .) | tar -x -C "$X"
  ln -sfn "$N/zk/node_modules" "$X/zk/node_modules" && ln -sfn "$N/client/node_modules" "$X/client/node_modules" && ln -sfn "$N/zk/build" "$X/zk/build"
  (cd "$X/zk" && node scripts/new-proof-version.mjs --same-keys "restart rehearsal" && node scripts/export-vk.mjs) >"$L/outdated-vk.log" 2>&1 || die "no second proof version, see $L/outdated-vk.log"
  idl_zk "$X" "$X/target/idl/ringside_zk_perps.json" "$L/outdated-idl.log" || die "the IDL build failed, see $L/outdated-idl.log"
  sbf_zk "$X" "$L/outdated-build.log" || die "the build failed, see $L/outdated-build.log"
  mkdir -p "$B" && cp "$SO" "$B/new.so" && cp "$OLD_SO" "$B/old.so" && cp "$K/new-program.json" "$B/new-program.json"
  record "second proof version" "$X/target/deploy/ringside_zk_perps.so"
  cp "$X/target/deploy/ringside_zk_perps.so" "$B/outdated.so" && cp "$X/target/idl/ringside_zk_perps.json" "$B/outdated-idl.json"
  cp "$X/programs/ringside_zk_perps/src/vk.rs" "$B/outdated-vk.rs"
  program_trees "$NEW_REF" >"$B/trees"
fi

# ---- the local cluster: the old program at its real address, then the new one deployed beside it --------------------------------
say "local validator with the old program"
start validator solana-test-validator --reset --quiet --ledger "$WORK/ledger" --rpc-port 8899 --faucet-port 8901 --bind-address 127.0.0.1 \
  --limit-blockstore-size 10000 --gossip-port "${GOSSIP_PORT:-18650}" --upgradeable-program "$OLD_ID" "$OLD_SO" "$(pub deploy-wallet)"
up=
for _ in $(seq 90); do
  kill -0 "${PIDS[validator]}" 2>/dev/null || die "the validator exited: $(grep -h -A1 panicked "$WORK"/ledger/validator*.log | tail -1)"
  solana -u $RPC slot >/dev/null 2>&1 && { up=1; break; }
  sleep 1
done
[ -n "$up" ] || die "the validator did not answer"
sleep 3
fund() { solana -u $RPC airdrop "$2" "$(pub "$1")" -k "$K/$1.json" >/dev/null; }
fund deploy-wallet 50; fund authority 30; fund faucet 10
for n in $TRADERS; do fund "$n" 3; done
A="--fee-payer $K/authority.json --url $RPC"
MINT=$(spl-token create-token --decimals 6 --mint-authority "$K/authority.json" $A --output json-compact 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["commandOutput"]["address"])')
usdc_account() { spl-token address --token "$MINT" --owner "$(pub "$1")" --verbose --url $RPC | awk '/[Aa]ssociated/ { print $NF }'; }
mint_to() { spl-token create-account "$MINT" --owner "$(pub "$1")" $A >/dev/null 2>&1; spl-token mint "$MINT" "$2" "$(usdc_account "$1")" --mint-authority "$K/authority.json" $A >/dev/null; }
mint_to authority 40000000; mint_to faucet 200000
for n in alice bob carol eve; do mint_to "$n" 5000; done
AUTH_PUB=$(pub authority)
INIT="--rpc $RPC --keypair $K/authority.json --admin-keypair $K/deploy-wallet.json --mint $MINT"
markets() { # <client dir> <program id> : prints "<address1> <address2>"
  local d=$1 id=$2 spec out=()
  for spec in "1 major SOL 1000000" "2 memecoin MEME 300000"; do
    set -- $spec
    out+=("$(cd "$d" && node scripts/zk-devnet-init.mjs $INIT --program "$id" --market-id "$1" --tier "$2" --coin "$3" --lp-amount "$4" | awk -F': ' '/^market address/ { print $2 }')")
  done
  echo "${out[@]}"
}
read -r OLD_M1 OLD_M2 <<<"$(markets "$WORK/old/client" $OLD_ID)"

# The pilot build the live site will have: passkeys off (no RP id) and no price proxy, whatever a .env file says.
page_env() { echo "VITE_ZK_OLD_PAGE=1 VITE_ZK_PASSKEY_RP_ID= VITE_ZK_HERMES_PROXY= VITE_PAPER_ONLY=1 VITE_ZK_PILOT=1 VITE_NETWORK=mainnet VITE_RINGSIDE_DOMAIN=localhost:8443 VITE_ZK_RPC=$RPC VITE_ZK_MARKET=1 VITE_ZK_AUTHORITY=$AUTH_PUB VITE_ZK_PROGRAM_ID=$1"; }
build_page() { (cd "$1" && npm run --silent zk:artifacts >/dev/null && env $(page_env "$2") npx vite build) >"$L/page-build.log" 2>&1 || die "the page build in $1 failed, see $L/page-build.log"; }
build_page "$WORK/old/client" $OLD_ID
cp -R "$WORK/old/client/dist-app/." "$WORK/site/zk-pilot/"
cp "$WORK/old/client/dist-app/index.html" "$WORK/site/srv/"

SECRET=$(head -c 48 /dev/urandom | base64 | tr -d '=+/\n')
social() { # <name> <client dir> <program id> <markets>
  start "$1" env -C "$2" ZK_ENABLED=1 ZK_RPC_URL=$RPC ZK_PROGRAM_ID="$3" ZK_CLUSTER=devnet ZK_MARKETS="$4" SESSION_SECRET="$SECRET" SOCIAL_PORT=8791 \
    SOCIAL_HOST=127.0.0.1 SOCIAL_DB="$WORK/$1.db" SOCIAL_DOMAIN=localhost:8443 PAPER_HYPERLIQUID=0 node dist/social/main.js
}
keeper() { # <name> <client dir> <program id>
  start "$1" env -C "$2" HL_API_URL=http://127.0.0.1:8898 node dist/zk/keeper-cli.js --rpc $RPC --program "$3" --keypair "$K/authority.json" --sources 1:hl:SOL,2:fixed:0.01 --interval 3
}
start mocks node "$HERE/mocks.mjs" 8898
start static node "$HERE/static.mjs" "$REPO/deploy/Caddyfile" "$WORK/site" 8443 "$RPC ws://127.0.0.1:8900"
social old-social "$WORK/old/client" $OLD_ID "$OLD_M1:SOL,$OLD_M2:MEME"
keeper old-keeper "$WORK/old/client" $OLD_ID
sleep 6

TICK=0
price() { TICK=$((TICK + 1)); curl -fsS --noproxy '*' "http://127.0.0.1:8898/set?SOL=150.0$((TICK % 9 + 1))" >/dev/null; }
ui() { # <path> <trader> <steps>
  price
  node "$HERE/ui.mjs" "$PAGE$1" "$K/$2.json" "goto; connect; signin; $3" >"$L/ui.log" 2>&1 || { sed -n '1,60p' "$L/ui.log" >&2; { [ -z "${KEEP_ON_FAIL:-}" ] || { echo "services left running for $KEEP_ON_FAIL s"; sleep "$KEEP_ON_FAIL"; }; die "browser step failed for $2 on $1: $3"; }; }
  cat "$L/ui.log" >>"$L/ui-all.log"
  echo "  $2 $1: ok"
}
# HOLD=<point> stops there with every service up, until $WORK/continue exists (to look around by hand).
hold() { [ "${HOLD:-}" = "$1" ] || return 0; echo "holding at $1; touch $WORK/continue"; while [ ! -e "$WORK/continue" ]; do sleep 5; done; rm -f "$WORK/continue"; }
# Serve another build at /private, and put the current one back.
put_page() { rm -rf "${WORK:?}/site/zk-pilot/private.html" "${WORK:?}/site/zk-pilot/zk" "${WORK:?}/site/zk-pilot/assets"; cp -R "$1/private.html" "$1/zk" "$1/assets" "$WORK/site/zk-pilot/"; }
save_page() { mkdir -p "$1" && cp -R "$2/private.html" "$2/zk" "$2/assets" "$1/"; }
# A page that does not match its program may never reach "Your positions": sign in, wait, and keep the whole text.
look() { # <path> <trader> <log name>
  price
  node "$HERE/ui.mjs" "$PAGE$1" "$K/$2.json" "goto; connect; sleep:8; click:Sign in; sleep:25; page" >"$L/$3.log" 2>&1 || { sed -n '1,60p' "$L/$3.log" >&2; die "could not look at $1 as $2"; }
}
shows() { grep -qaE "$2" "$L/$1.log" || die "$1: expected: $2"; }
hides() { if grep -aE "$2" "$L/$1.log" | grep -v '^console' >/dev/null; then die "$1: must not show: $2"; fi; }
counts() { (cd "$N/client" && node scripts/zk-cutover-check.mjs --rpc $RPC --program $OLD_ID --skip-local --idl "$WORK/live-idl.json" 2>&1 | quiet | grep -E 'by status' || true); }
OPEN="click:Open long; waitfor:Refresh range"
CLOSE="click:Close…; click:Yes, close it"
SETTLE="click:Settle and collect; waitfor:reclaim rent"
# The previous pilot's page can keep showing the card it had when Settle was tapped (the tapped button holds focus), so reload it.
SETTLE_OLD="click:Settle and collect; sleep:45; goto; connect; signin; waitfor:reclaim rent"

say "old side: positions in several states"
git -C "$REPO" show "$OLD_REF:target/idl/ringside_zk_perps.json" >"$WORK/live-idl.json"
ui /private alice "$OPEN"
ui /private bob "$OPEN; $CLOSE; waitfor:Settle and collect"
ui /private carol "$OPEN"
price; sleep 5; stop old-keeper
ui /private carol "$CLOSE; waitfor:Closing"
ui /private eve "click:Open long; waitfor:Opening"

say "path B step 1: save the old markets, block their opens, try the way back (new tool, old IDL)"
restart() { (cd "$N/client" && node scripts/zk-restart-markets.mjs "$@" 2>&1) | quiet; }
old_flags="--rpc $RPC --program $OLD_ID --idl $WORK/live-idl.json"
restart save $old_flags --labels "$OLD_M1:SOL,$OLD_M2:MEME" --out "$WORK/old-markets.json"
for c in block restore block; do restart $c $old_flags --keypair "$K/authority.json" --from "$WORK/old-markets.json" | grep set_params | cut -c1-40; done
keeper old-keeper "$WORK/old/client" $OLD_ID
sleep 15
counts

say "mismatch 1: the new page set to the OLD program"
build_page "$N/client" $OLD_ID
save_page "$WORK/pages/new-on-old" "$N/client/dist-app"
save_page "$WORK/pages/old" "$WORK/site/zk-pilot"
put_page "$WORK/pages/new-on-old"
look /private alice mm-new-on-old
shows mm-new-on-old "This page and the program don.t match"
hides mm-new-on-old "Open long|Open short|No positions on this wallet|beyond buffer"
hold mismatch1
put_page "$WORK/pages/old"

# ---- first deploy of the new program ------------------------------------------------------------------------------------------
say "gates before the first deploy"
(cd "$N/client" && node scripts/zk-cutover-check.mjs --rpc $RPC --program "$NEW_ID" --so "$SO" --allow-new 2>&1 | quiet | mask)
(cd "$N" && node client/scripts/zk-curve-size-check.mjs --rpc $RPC 2>&1 | tail -1)

say "deploy"
size=$(stat -c %s "$SO")
rent() { solana -u $RPC rent "$1" | grep -oE '[0-9.]+ SOL'; }
balance() { solana -u $RPC balance "$(pub "$1")" | cut -d' ' -f1; }
spent() { python3 -c "print(f'{$1 - $(balance "$2"):.6f}')"; }
before=$(balance deploy-wallet); t=$SECONDS
solana program deploy "$SO" --program-id "$K/new-program.json" --buffer "$K/buffer.json" --keypair "$K/deploy-wallet.json" --url $RPC >"$L/deploy.log" 2>&1 || die "deploy failed, see $L/deploy.log"
cost_deploy=$(spent "$before" deploy-wallet)
echo "binary $size bytes; program data rent $(rent $((size + 45))); program account rent $(rent 36)"
echo "deploy wallet paid $cost_deploy SOL in $((SECONDS - t))s (the buffer's rent moves into the program data)"

say "markets, extensions and LP"
before_d=$(balance deploy-wallet); before_a=$(balance authority)
restart create --rpc $RPC --program "$NEW_ID" --keypair "$K/authority.json" --admin-keypair "$K/deploy-wallet.json" --from "$WORK/old-markets.json" --out "$WORK/new-markets.env" >"$L/new-markets.log"
NEW_MARKETS=$(sed -n 's/^ZK_MARKETS=//p' "$WORK/new-markets.env")
NEW_M1=${NEW_MARKETS%%:*} NEW_M2=${NEW_MARKETS#*,} && NEW_M2=${NEW_M2%%:*}
echo "$(grep -c 'init_market ok' "$L/new-markets.log") markets created with the old markets' parameters"
echo "init: deploy wallet paid $(spent "$before_d" deploy-wallet) SOL, authority paid $(spent "$before_a" authority) SOL (2 markets)"

say "switch: old page kept at /private-old/, new page at /private, new services"
mkdir -p "$WORK/site/zk-pilot-old"
[ -e "$WORK/site/zk-pilot-old/private.html" ] || cp -a "$WORK/site/zk-pilot/." "$WORK/site/zk-pilot-old/"
build_page "$N/client" "$NEW_ID"
cp -R "$N/client/dist-app/private.html" "$N/client/dist-app/zk" "$N/client/dist-app/assets" "$WORK/site/zk-pilot/"
stop old-social
social new-social "$N/client" "$NEW_ID" "$NEW_M1:SOL,$NEW_M2:MEME"
keeper new-keeper "$N/client" "$NEW_ID"
start faucet env -C "$N/client" ZK_FAUCET=1 ZK_FAUCET_KEYPAIR="$K/faucet.json" ZK_FAUCET_CLAIMS="$WORK/faucet-claims.json" ZK_FAUCET_PORT=8792 \
  node dist/zk/faucet-cli.js --rpc $RPC --program "$NEW_ID" --sources 1:hl:SOL,2:fixed:0.01
sleep 8

say "new side in the browser: faucet, open, refresh, close, settle"
ui /private nina "waitfor:Opened a position before the restart. Use the old page; click:Get test USDC and SOL; sleep:8; $OPEN; click:Refresh range; sleep:25; $CLOSE; waitfor:Settle and collect; $SETTLE"

say "new side: an open that is not filled in time is refunded"
mint_to omar 5000
price; sleep 5; stop new-keeper
ui /private omar "click:Open long; waitfor:Opening"
sleep 150
keeper new-keeper "$N/client" "$NEW_ID"
ui /private omar "waitfor:reclaim rent; dump"
grep -a 'positions:' "$L/ui.log" | cut -c1-120

say "mismatch 2: the old page set to the NEW program"
mint_to pia 5000
ui /private pia "$OPEN"
save_page "$WORK/pages/new" "$WORK/site/zk-pilot"
build_page "$WORK/old/client" "$NEW_ID"
save_page "$WORK/pages/old-on-new" "$WORK/old/client/dist-app"
put_page "$WORK/pages/old-on-new"
look /private pia mm-old-on-new
# The old page cannot open a position the new page made: it must say so and offer nothing on it.
shows mm-old-on-new "1 not yours"
hides mm-old-on-new "Settle and collect|Close…|Closed: settle|Refresh range|Reclaim rent"
hold mismatch2
put_page "$WORK/pages/new"

say "old positions at /private-old/ (the social service now lists only the new markets)"
ui /private-old/ alice "$CLOSE; waitfor:Settle and collect; $SETTLE_OLD"
grep -a 'proving files requested' "$L/ui.log" | cut -c1-300
grep -a 'proving files requested' "$L/ui.log" | grep -q ' /private-old/zk/' && ! grep -a 'proving files requested' "$L/ui.log" | grep -qE ' /zk/' || die "/private-old/ did not use its own proving files"
ui /private-old/ bob "$SETTLE_OLD"
ui /private-old/ carol "$SETTLE_OLD"
counts

say "refund_outdated: the new program is upgraded to the next proof version under an open position"
P=$WORK/outdated-page
mkdir -p "$P" && (cd "$N" && tar -c --exclude=node_modules --exclude=target/deploy --exclude=zk/build --exclude=client/dist --exclude=client/dist-app .) | tar -x -C "$P"
ln -sfn "$N/client/node_modules" "$P/client/node_modules" && ln -sfn "$N/zk/node_modules" "$P/zk/node_modules" && ln -sfn "$N/zk/build" "$P/zk/build"
cp "$B/outdated-idl.json" "$P/target/idl/ringside_zk_perps.json" && cp "$B/outdated-vk.rs" "$P/programs/ringside_zk_perps/src/vk.rs"
solana program deploy "$B/outdated.so" --program-id "$K/new-program.json" --buffer "$K/upgrade-buffer.json" --keypair "$K/deploy-wallet.json" --url $RPC >"$L/upgrade.log" 2>&1 || die "the upgrade failed, see $L/upgrade.log"
build_page "$P/client" "$NEW_ID"
save_page "$WORK/pages/outdated" "$P/client/dist-app"
put_page "$WORK/pages/outdated"
usdc() { spl-token balance "$MINT" --owner "$(pub "$1")" --url $RPC; }
had=$(usdc pia)
ui /private pia "waitfor:Refund to this wallet; dump; click:Refund to this wallet; gone:Refund to this wallet; sleep:8; dump"
grep -a 'positions:' "$L/ui.log" | cut -c1-400
echo "pia's USDC before the refund $had, after $(usdc pia)"
python3 -c "import sys; sys.exit(0 if float(sys.argv[2]) > float(sys.argv[1]) else 1)" "$had" "$(usdc pia)" || die "no collateral came back"

say "rehearsal finished"
