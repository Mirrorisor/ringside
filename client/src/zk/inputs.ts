import { PublicKey } from "@solana/web3.js";
import { commitment } from "./commit.js";
import { splitKey } from "./keys.js";

/** Circuit input object: every value a decimal string, with the exact signal names of zk/circuits/*.circom. */
export type Witness = Record<string, string>;

const str = (o: Record<string, bigint>): Witness => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.toString()]));

export interface Position {
  /** `positionSecret` (keys.ts); the circuits call it `ownerSecret`. Never leaves the device. */
  posSecret: bigint;
  /** `commitSalt` of the position's memo (opening.ts). */
  salt: bigint;
  side: bigint | number;
  N: bigint;
  /** Collateral after the open fee, in USDC base units. */
  C: bigint;
  account: PublicKey;
  owner: PublicKey;
  seq: bigint;
  paramsVersion: bigint;
}

async function base(p: Position) {
  const side = BigInt(p.side);
  const [accountHi, accountLo] = splitKey(p.account);
  const [ownerHi, ownerLo] = splitKey(p.owner);
  return {
    commitment: await commitment(p.posSecret, side, p.N, p.salt),
    C: p.C, accountHi, accountLo, ownerHi, ownerLo, seq: p.seq, paramsVersion: p.paramsVersion,
    ownerSecret: p.posSecret, side, N: p.N, salt: p.salt,
  };
}

export interface OpenParams extends Position {
  bandLo: bigint; bandHi: bigint; lo: bigint; hi: bigint; Fmax: bigint;
  maintBps: bigint; maxLev: bigint; maxNotional: bigint;
}
export async function openWitness(p: OpenParams): Promise<Witness> {
  const b = await base(p);
  return str({ ...b, bandLo: p.bandLo, bandHi: p.bandHi, lo: p.lo, hi: p.hi, Fmax: p.Fmax, maintBps: p.maintBps, maxLev: p.maxLev, maxNotional: p.maxNotional });
}

export interface RefreshParams extends Position {
  /** Entry price (Q64). */
  E: bigint;
  /** Funding index at open / at proving time (read just before proving). */
  Isnap: bigint; Inow: bigint;
  Fmax: bigint; lo: bigint; hi: bigint; maintBps: bigint;
}
export async function refreshWitness(p: RefreshParams): Promise<Witness> {
  const b = await base(p);
  return str({ ...b, E: p.E, Isnap: p.Isnap, Inow: p.Inow, Fmax: p.Fmax, lo: p.lo, hi: p.hi, maintBps: p.maintBps });
}

export interface SettleParams extends Position {
  E: bigint; M: bigint; Isnap: bigint; Iclose: bigint;
  /** Payout in USDC base units (the circuit proves it equals the payout formula). */
  P: bigint;
  maxPayoutMult: bigint;
  dest: PublicKey;
}
export async function settleWitness(p: SettleParams): Promise<Witness> {
  const b = await base(p);
  const [destHi, destLo] = splitKey(p.dest);
  return str({ ...b, E: p.E, M: p.M, Isnap: p.Isnap, Iclose: p.Iclose, P: p.P, maxPayoutMult: p.maxPayoutMult, destHi, destLo });
}
