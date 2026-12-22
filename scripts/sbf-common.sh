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

SBF_TOOLS_VERSION=${SBF_TOOLS_VERSION:-v1.57}
SBF_ARCH=${SBF_ARCH:-v3}

# Stops unless cargo-build-sbf accepts --arch (older releases cannot build SBPFv3).
require_sbf_toolchain() {
  if ! cargo-build-sbf --help 2>/dev/null | grep -q -- '--arch'; then
    echo "Not building: cargo-build-sbf $(cargo-build-sbf --version 2>/dev/null || echo missing) has no --arch option, and SBPFv3 builds need one."
    echo "Install a newer Solana CLI with:  sh -c \"\$(curl -sSfL https://release.anza.xyz/stable/install)\""
    exit 1
  fi
}

# sbf_build [anchor build options] [-- [cargo build-sbf args]...]
# `anchor build --no-idl` for SBPFv3: appends --arch/--tools-version to the cargo build-sbf arguments.
sbf_build() {
  local opts=() extra=() seen_sep=0 a
  for a in "$@"; do
    if [ "$seen_sep" = 0 ] && [ "$a" = "--" ]; then seen_sep=1; continue; fi
    if [ "$seen_sep" = 1 ]; then extra+=("$a"); else opts+=("$a"); fi
  done
  anchor build --no-idl "${opts[@]}" -- "${extra[@]}" --arch "$SBF_ARCH" --tools-version "$SBF_TOOLS_VERSION"
}

# require_sbpfv3 <file.so>... : stops unless every file is an SBPFv3 ELF (e_flags == 3).
require_sbpfv3() {
  local so flags
  for so in "$@"; do
    flags=$(python3 -c 'import struct,sys; d=open(sys.argv[1],"rb").read(64); print(struct.unpack_from("<I", d, 48)[0] if d[:4]==b"\x7fELF" else "not-elf")' "$so" 2>/dev/null || echo missing)
    if [ "$flags" != "3" ]; then
      echo "Not deploying: $so is not SBPFv3 (ELF flags: $flags). Devnet and mainnet refuse it since SIMD-0500."
      echo "Rebuild with: anchor build --no-idl -- --arch v3 --tools-version $SBF_TOOLS_VERSION"
      exit 1
    fi
  done
}
