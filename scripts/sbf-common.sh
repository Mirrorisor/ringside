# Shared by the build/deploy scripts (source it, don't run it). CR-02: every deploy build is SBPFv3.
#
# Since SIMD-0500 (testnet 23 Nov, devnet early Dec, mainnet 10 Dec 2026) the upgradeable loader refuses to
# deploy, upgrade or finalize any program that is not SBPFv3 ("Detected sbpf_version required by the executable
# which are not enabled ... invalid account data for instruction"). Running programs are unaffected; only new
# binaries are checked. So every build here is SBPFv3, and nothing is deployed until each .so says so.
#
# Toolchain: Anchor.toml pins anchor-cli 0.31.1, whose `anchor build` emits SBPFv0 and whose own --arch flag only
# takes bpf/sbf. cargo-build-sbf (Agave 2.3.13 and later) does take `--arch v3`, so builds pass it, with
# platform-tools v1.57, through to cargo build-sbf after `--`. Anchor 0.31.1 also forwards those arguments to its
# IDL step (`cargo test`), which rejects --arch, so the programs are built with --no-idl and the IDLs are
# generated separately where they are needed (CI compares them with the committed ones).

# An `anchor` installed by avm is a proxy: on every call it also activates the Solana release it maps to the anchor version (0.31.1 to
# 2.1.0), replacing the one installed. That release cannot build SBPFv3 and its validator lacks the BLS12-381 syscalls. So the pinned
# binary avm keeps is run directly, and the Solana version is checked before a build and compared after it.

SBF_TOOLS_VERSION=${SBF_TOOLS_VERSION:-v1.57}
SBF_ARCH=${SBF_ARCH:-v3}
# The least Solana CLI a build is made with. CI alone lowers it: it builds with 2.3.13 and runs its validator separately.
SBF_MIN_SOLANA=${SBF_MIN_SOLANA:-4.3.0}
SBF_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

# The anchor to run: avm's binary of the version Anchor.toml pins when it is there, otherwise `anchor` on PATH.
sbf_anchor_bin() {
  local v bin
  v=$(sed -n 's/^anchor_version *= *"\([^"]*\)".*/\1/p' "$SBF_ROOT/Anchor.toml" 2>/dev/null)
  bin=${AVM_HOME:-$HOME/.avm}/bin/anchor-$v
  if [ -n "$v" ] && [ -x "$bin" ]; then echo "$bin"; else echo anchor; fi
}

# The active Solana CLI version, as x.y.z; empty when there is none.
sbf_solana_version() { solana --version 2>/dev/null | sed -n 's/^solana-cli \([0-9][0-9.]*\).*/\1/p'; }

sbf_solana_stop() {
  echo "STOP: $1 Install Solana 4.4.1 with:  sh -c \"\$(curl -sSfL https://release.anza.xyz/v4.4.1/install)\"  and run this again."
}

# Stops unless the Solana CLI is new enough and cargo-build-sbf accepts --arch (older releases cannot build SBPFv3).
require_sbf_toolchain() {
  local v
  v=$(sbf_solana_version)
  if [ -z "$v" ] || [ "$(printf '%s\n' "$SBF_MIN_SOLANA" "$v" | sort -V | head -n 1)" != "$SBF_MIN_SOLANA" ]; then
    sbf_solana_stop "Solana CLI ${v:-(none)} is active, and building needs $SBF_MIN_SOLANA or later."
    exit 1
  fi
  if ! cargo-build-sbf --help 2>/dev/null | grep -q -- '--arch'; then
    sbf_solana_stop "cargo-build-sbf is missing or has no --arch option, and SBPFv3 builds need one."
    exit 1
  fi
}

# sbf_anchor <anchor arguments>... : runs the pinned anchor, and fails if the Solana version changed under it.
sbf_anchor() {
  local before after rc=0
  before=$(sbf_solana_version)
  "$(sbf_anchor_bin)" "$@" || rc=$?
  after=$(sbf_solana_version)
  if [ "$before" != "$after" ]; then
    sbf_solana_stop "anchor switched the Solana CLI from ${before:-(none)} to ${after:-(none)}."
    return 1
  fi
  return "$rc"
}

# sbf_build [anchor build options] [-- [cargo build-sbf args]...]
# `anchor build --no-idl` for SBPFv3: appends --arch/--tools-version to the cargo build-sbf arguments.
sbf_build() {
  local opts=() extra=() seen_sep=0 a
  for a in "$@"; do
    if [ "$seen_sep" = 0 ] && [ "$a" = "--" ]; then seen_sep=1; continue; fi
    if [ "$seen_sep" = 1 ]; then extra+=("$a"); else opts+=("$a"); fi
  done
  sbf_anchor build --no-idl "${opts[@]}" -- "${extra[@]}" --arch "$SBF_ARCH" --tools-version "$SBF_TOOLS_VERSION"
}

# require_sbpfv3 <file.so>... : stops unless every file is an SBPFv3 ELF (e_flags == 3).
require_sbpfv3() {
  local so flags
  for so in "$@"; do
    flags=$(python3 -c 'import struct,sys; d=open(sys.argv[1],"rb").read(64); print(struct.unpack_from("<I", d, 48)[0] if d[:4]==b"\x7fELF" else "not-elf")' "$so" 2>/dev/null || echo missing)
    if [ "$flags" != "3" ]; then
      echo "Not deploying: $so is not SBPFv3 (ELF flags: $flags). Devnet and mainnet refuse it since SIMD-0500."
      echo "Rebuild with sbf_build from scripts/sbf-common.sh (anchor build --no-idl -- --arch v3 --tools-version $SBF_TOOLS_VERSION)"
      exit 1
    fi
  done
}
