import { poseidon } from "./field.js";

/** The position commitment: Poseidon(posSecret, side, N, salt) in the commit domain; posSecret is the circuit's `ownerSecret`. */
export function commitment(posSecret: bigint, side: bigint | number, N: bigint, salt: bigint): Promise<bigint> {
  return poseidon("ringside/zk/commit/v1", [posSecret, BigInt(side), N, salt]);
}
