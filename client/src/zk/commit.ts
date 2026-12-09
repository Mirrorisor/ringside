import { poseidon } from "./field.js";

/** Poseidon4(posSecret, side, N, salt); posSecret is the circuit's `ownerSecret`. */
export function commitment(posSecret: bigint, side: bigint | number, N: bigint, salt: bigint): Promise<bigint> {
  return poseidon([posSecret, BigInt(side), N, salt]);
}
