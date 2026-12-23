/**
 * The operator's signed statement about a list (docs/clean-funds.md, section 15): it binds the format version, the network, the
 * pool and set, a sequence number that only grows, the list's hash and root, and an expiry. A verifier takes the signer from
 * the chain (the `postman`), never from the statement, and keeps the highest sequence it has seen.
 */
import { createPublicKey, verify } from "node:crypto";
import type { PublicKey } from "@solana/web3.js";
import { isTime } from "./listfile.js";

export interface ListStatement {
  version: 1; cluster: string; pool: string; setId: number; sequence: number; listHash: string; root: string;
  /** The statement says which list is current until this time; the hash posted on chain has no expiry. */
  expiresAt: string;
}

/**
 * What every signed message starts with. 0xff is not the first byte of any transaction message, so a signature over a
 * statement can never be one over a transaction.
 */
export const STATEMENT_PREFIX = Uint8Array.from([0xff, ...new TextEncoder().encode("ringside/clean-funds/list/v1\n")]);

const ordered = (s: ListStatement): ListStatement => ({
  version: s.version, cluster: s.cluster, pool: s.pool, setId: s.setId, sequence: s.sequence, listHash: s.listHash, root: s.root, expiresAt: s.expiresAt,
});

/** The bytes the key signs. */
export function statementBytes(s: ListStatement): Uint8Array {
  return Uint8Array.from([...STATEMENT_PREFIX, ...new TextEncoder().encode(JSON.stringify(ordered(s)))]);
}

const encode = (s: ListStatement, signature: string) => new TextEncoder().encode(JSON.stringify({ ...ordered(s), signature }));

export async function signStatement(s: ListStatement, key: { signMessage(message: Uint8Array): Promise<Uint8Array> }): Promise<Uint8Array> {
  return encode(s, Buffer.from(await key.signMessage(statementBytes(s))).toString("hex"));
}

export interface Expected {
  signer: PublicKey; cluster: string; pool: string; setId: number;
  /** Unix seconds. */
  now: number;
  /** The lowest sequence to accept: one above the last one acted on, to refuse going back. */
  minSequence?: number;
  /** The `list_hash` read from the chain. */
  listHash?: Uint8Array;
}

const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

export function verifyStatement(bytes: Uint8Array, want: Expected): { ok: boolean; problem?: string; statement?: ListStatement } {
  const no = (problem: string) => ({ ok: false, problem });
  let s: ListStatement, signature: string;
  try {
    ({ signature, ...s } = JSON.parse(new TextDecoder().decode(bytes)) as ListStatement & { signature: string });
  } catch { return no("format"); }
  const well = s.version === 1 && Number.isSafeInteger(s.sequence) && s.sequence >= 0 && /^[0-9a-f]{64}$/.test(s.listHash) && /^[0-9a-f]{64}$/.test(s.root) &&
    isTime(s.expiresAt) && typeof signature === "string" && /^[0-9a-f]{128}$/.test(signature);
  if (!well || !Buffer.from(encode(s, signature)).equals(Buffer.from(bytes))) return no("format");
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, want.signer.toBuffer()]), format: "der", type: "spki" });
  if (!verify(null, statementBytes(s), key, Buffer.from(signature, "hex"))) return no("signature");
  if (s.cluster !== want.cluster) return no("cluster");
  if (s.pool !== want.pool) return no("pool");
  if (s.setId !== want.setId) return no("set");
  if (want.now >= Date.parse(s.expiresAt) / 1000) return no("expired");
  if (want.minSequence !== undefined && s.sequence < want.minSequence) return no("older");
  if (want.listHash && s.listHash !== Buffer.from(want.listHash).toString("hex")) return no("list hash");
  return { ok: true, statement: s };
}
