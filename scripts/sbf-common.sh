# Shared by the build/deploy scripts (source it, don't run it).
#
# Since SIMD-0500 (testnet 23 Nov, devnet early Dec, mainnet 10 Dec 2026) the upgradeable loader refuses to
# deploy, upgrade or finalize any program that is not SBPFv3 ("Detected sbpf_version required by the executable
# which are not enabled ... invalid account data for instruction"). Running programs are unaffected; only new
# binaries are checked. So every build here is SBPFv3, and nothing is deployed until each .so says so.
#
# Toolchain: Agave (solana-cli) >= 4.3.0 and anchor-cli 0.31.3. Anchor 0.31.3 passes `--arch v3` to
# cargo build-sbf by default, but also defaults to platform-tools v1.46.1, which is too old for the
# crates here (rustc 1.84+), so builds pass the platform-tools version explicitly.

SBF_TOOLS_VERSION=${SBF_TOOLS_VERSION:-v1.57}

# Stops unless solana-cli is Agave 4.3.0 or later (older cargo-build-sbf cannot build v3 reliably).
require_sbf_toolchain() {
  local v
  v=$(solana --version 2>/dev/null | awk '{print $2}')
  if ! python3 -c 'import sys; v=tuple(int(x) for x in sys.argv[1].split(".")[:3]); sys.exit(0 if v >= (4,3,0) else 1)' "${v:-0.0.0}" 2>/dev/null; then
    echo "Not building: solana-cli is ${v:-missing}, and SBPFv3 builds need Agave 4.3.0 or later."
    echo "Install it with:  sh -c \"\$(curl -sSfL https://release.anza.xyz/v4.3.0/install)\""
    exit 1
  fi
  if ! anchor --version 2>/dev/null | grep -q '0\.31\.3'; then
    echo "Not building: anchor-cli is $(anchor --version 2>/dev/null || echo missing); Anchor.toml pins 0.31.3."
    echo "Install it with:  avm install 0.31.3 && avm use 0.31.3"
    exit 1
  fi
}

# require_sbpfv3 <file.so>... : stops unless every file is an SBPFv3 ELF (e_flags == 3).
require_sbpfv3() {
  local so flags
  for so in "$@"; do
    flags=$(python3 -c 'import struct,sys; d=open(sys.argv[1],"rb").read(64); print(struct.unpack_from("<I", d, 48)[0] if d[:4]==b"\x7fELF" else "not-elf")' "$so" 2>/dev/null || echo missing)
    if [ "$flags" != "3" ]; then
      echo "Not deploying: $so is not SBPFv3 (ELF flags: $flags). Devnet and mainnet refuse it since SIMD-0500."
      echo "Rebuild with Agave 4.3.0+ and: anchor build --tools-version $SBF_TOOLS_VERSION"
      exit 1
    fi
  done
}
