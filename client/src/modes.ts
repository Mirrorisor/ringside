/**
 * Release modes. "Launchpad-only" ships the launch program to mainnet without the perps program.
 * Pure decisions only (no I/O) so they can be tested; keeper.ts and scripts/init-mainnet.ts call them.
 */

const OFF = new Set(["0", "false", "no", "off"]);
const ON = new Set(["1", "true", "yes", "on"]);

/** An env flag that defaults to `def`: "0"/"false"/"no"/"off" is off, "1"/"true"/"yes"/"on" is on, anything else is the default. */
export function flag(v: string | undefined, def: boolean): boolean {
  const s = v?.trim().toLowerCase();
  if (s === undefined || s === "") return def;
  if (OFF.has(s)) return false;
  if (ON.has(s)) return true;
  return def;
}

// ---------------------------------------------------------------------------
// Web app: paper-only mode
// ---------------------------------------------------------------------------

/** VITE_PAPER_ONLY=1 at build time: the app opens into paper perps only (no launch, spot, real perps or wallet transactions). Default off. */
export function paperOnly(envValue: string | undefined): boolean {
  return flag(envValue, false);
}

/**
 * Called before anything builds, signs or submits a transaction. In paper-only mode it always throws,
 * so no code path can move real funds even if a screen were reachable by mistake.
 */
export function assertTransactionsAllowed(paperOnlyMode: boolean, what = "transaction"): void {
  if (paperOnlyMode) throw new Error(`Paper trading only: ${what} is disabled. Nothing real can be sent from this app yet.`);
}

// ---------------------------------------------------------------------------
// init-mainnet.ts
// ---------------------------------------------------------------------------

export interface InitPlan {
  launchOnly: boolean;
  /** Programs whose IDL, keypair, upgrade authority and initialization this run looks at. */
  programs: ("launch" | "perps")[];
  /** Steps this run performs, in order. */
  steps: string[];
  /** Whether the deployer USDC account is read (seed deposit preflight). */
  needsUsdc: boolean;
  label: "launch-only" | "full";
}

const LAUNCH_STEPS = ["initialize_global", "propose_authority(launch)"];
const PERPS_STEPS = ["initialize_vault", "set_price_authority", "set_risk_params", "set_treasury", "seed_deposit", "propose_authority(perps)"];

/** LAUNCH_ONLY=1 initializes only the launch program; everything perps is skipped. Default: full. */
export function initPlan(env: Record<string, string | undefined>): InitPlan {
  const launchOnly = flag(env.LAUNCH_ONLY, false);
  if (launchOnly) return { launchOnly, programs: ["launch"], steps: [...LAUNCH_STEPS], needsUsdc: false, label: "launch-only" };
  return {
    launchOnly, programs: ["launch", "perps"], needsUsdc: true, label: "full",
    steps: ["initialize_global", ...PERPS_STEPS, "propose_authority(launch)"],
  };
}

// ---------------------------------------------------------------------------
// keeper.ts
// ---------------------------------------------------------------------------

export type KeeperStep =
  | "pyth" | "compound" | "orders" | "liquidate" | "adl" | "graduateMarket" | "retire" | "funding" | "forfeitMarkets" | "perpsAlerts" // perps
  | "migrate" | "forfeitCurves" | "opening" | "baseAlerts"; // launch

const PERPS_ONLY: KeeperStep[] = ["pyth", "compound", "orders", "liquidate", "adl", "graduateMarket", "retire", "funding", "forfeitMarkets", "perpsAlerts"];

/** Whether the keeper runs its perps cranks. PERPS_ENABLED=0 forces off; a missing perps program account turns them off too. */
export function perpsEnabled(envValue: string | undefined, perpsProgramExists: boolean | null): { enabled: boolean; reason: string } {
  if (!flag(envValue, true)) return { enabled: false, reason: "PERPS_ENABLED=0" };
  if (perpsProgramExists === false) return { enabled: false, reason: "the perps program account does not exist on this cluster" };
  return { enabled: true, reason: "" };
}

/** Which keeper steps run. COMPOUND_PROTOCOL_FEES=0 and FORFEIT_CRANK=0 keep their existing meaning. */
export function keeperSteps(opts: { perps: boolean; compoundEnv?: string; forfeitEnv?: string; openingEnv?: string }): Set<KeeperStep> {
  const s = new Set<KeeperStep>(["migrate", "forfeitCurves", "opening", "baseAlerts"]);
  if (opts.perps) for (const k of PERPS_ONLY) s.add(k);
  if (opts.compoundEnv === "0") s.delete("compound");
  if (opts.forfeitEnv === "0") { s.delete("forfeitCurves"); s.delete("forfeitMarkets"); }
  if (opts.openingEnv === "0") s.delete("opening");
  return s;
}
