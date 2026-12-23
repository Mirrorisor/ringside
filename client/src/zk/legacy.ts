/**
 * Recognising positions opened before the proof upgrade. Keys and commitments were then worked out on BN254 (circomlib's Poseidon), so the same
 * sign-in gives a different position secret today and the stored commitment no longer matches. Recomputing it the old way tells such a
 * position apart from one that another sign-in made. Read-only: nothing here proves or signs.
 */
import { PublicKey } from "@solana/web3.js";
import { buildPoseidon } from "circomlibjs";
import { commitment } from "./commit.js";
import { ZK_CURVES } from "./curve.js";
import { masterOfSeed, masterSeed, splitKey } from "./keys.js";
import { positionOpening, type OpeningKeys } from "./opening.js";

/** The master secret the pre-upgrade page derived from this unlock signature. Never log or transmit it. */
export const legacyMasterSecret = (signature: Uint8Array): bigint => masterSeed(signature) % ZK_CURVES.bn254.r;
/** The same from the stored seed of that sign-in (keys.ts `legacySeed`), which is what a passkey keyring carries. */
export const legacyMasterFromSeed = (seed: Uint8Array): bigint => masterOfSeed(seed) % ZK_CURVES.bn254.r;

let bn254: ReturnType<typeof buildPoseidon> | null = null;
export async function legacyCommitment(master: bigint, account: PublicKey, side: number, N: bigint): Promise<bigint> {
  bn254 ??= buildPoseidon();
  const p = await bn254;
  const hash = (xs: bigint[]): bigint => p.F.toObject(p(xs));
  const posSecret = hash([master, ...splitKey(account)]);
  return hash([posSecret, BigInt(side), N, hash([posSecret, 1n])]);
}

export type Opening = "current" | "preUpgrade" | "foreign";

const same = (x: bigint, stored: Uint8Array) => x.toString(16).padStart(64, "0") === Buffer.from(stored).toString("hex");

/** Which sign-in and proof system made the on-chain `stored` commitment of a position whose memo bytes `bytes` read `memo`. */
export async function classifyOpening(
  keys: OpeningKeys & { legacyMasterSecret?: bigint }, account: PublicKey, memo: { side: number; N: bigint }, bytes: Uint8Array, stored: Uint8Array,
): Promise<Opening> {
  const { posSecret, salt } = await positionOpening(keys, account, bytes);
  if (same(await commitment(posSecret, memo.side, memo.N, salt), stored)) return "current";
  if (keys.legacyMasterSecret === undefined) return "foreign"; // keys that never existed under the previous proof system
  return same(await legacyCommitment(keys.legacyMasterSecret, account, memo.side, memo.N), stored) ? "preUpgrade" : "foreign";
}
