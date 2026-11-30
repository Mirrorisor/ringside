/**
 * Ringside program IDs per network. The committed IDLs (target/idl/*.json) are
 * the MAINNET build, so their `address` is the mainnet ID; anything on devnet
 * must override it (`withProgramAddress`) or it would talk to the wrong program.
 * Never hard-code an ID anywhere else: resolve it here.
 */
export type Network = "mainnet" | "devnet";

export interface RingsideProgramIds {
  launch: string;
  perps: string;
}

export const PROGRAM_IDS: Readonly<Record<Network, Readonly<RingsideProgramIds>>> = {
  devnet: {
    launch: "AfZWCTaDQEC9CVTwXkH7pFtDXs4RtLWCK5godexWQDVH",
    perps: "DsZ69w3q25nRmAzJCRBMLbwZWN6NyVbYipTWsCAUsg1F",
  },
  // Fresh keypairs generated offline on 2026-11-30; the keypair files never touch this repo.
  mainnet: {
    launch: "93SNU1SHESDHoMkHqyd24wy7NMnRSxJvvpvHWj3UEf7w",
    perps: "FdgkU8W4pGfMHSxbL3ZAfAVmuKkP7vRogdZuF3NzRnLw",
  },
};

export function programIds(network: Network): RingsideProgramIds {
  const ids = PROGRAM_IDS[network];
  if (!ids) throw new Error(`unknown network "${network}" (expected "mainnet" or "devnet")`);
  return { ...ids };
}

/** NETWORK env as a Network. Unset means devnet (the same default graduation.ts has always used); anything else but "mainnet"/"devnet" throws. */
export function networkFromEnv(env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {}): Network {
  const v = env.NETWORK?.trim().toLowerCase();
  if (v === undefined || v === "") return "devnet";
  if (v === "mainnet" || v === "devnet") return v;
  throw new Error(`NETWORK must be "mainnet" or "devnet", not "${env.NETWORK}"`);
}

/** IDs for the NETWORK env; LAUNCH_PROGRAM_ID / PERPS_PROGRAM_ID still override (e.g. a localnet deploy). */
export function programIdsFromEnv(env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {}): RingsideProgramIds {
  const ids = programIds(networkFromEnv(env));
  return { launch: env.LAUNCH_PROGRAM_ID || ids.launch, perps: env.PERPS_PROGRAM_ID || ids.perps };
}

/** A copy of an Anchor IDL with its program address replaced: `new Program(withProgramAddress(idl, ids.perps), provider)`. */
export function withProgramAddress<T extends { address: string }>(idl: T, address: string): T {
  return { ...idl, address };
}

/** Throws when the declared (env) network differs from the cluster the RPC really serves. "unknown" passes. */
export function assertNetworkMatches(declared: Network, detected: "mainnet" | "devnet" | "unknown", who: string): void {
  if (detected !== "unknown" && detected !== declared) {
    throw new Error(`${who}: program IDs resolved for NETWORK=${declared} but the RPC serves ${detected}. Set NETWORK=${detected}.`);
  }
}
