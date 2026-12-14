/**
 * Transaction size check for the private balance (docs/payouts.md, section 9).
 *
 * Solana packets hold 1,232 bytes, so every transaction the note pool sends must fit before anyone writes the circuit or the
 * program. This module counts bytes exactly the way a legacy or v0 message serialises, and models each pool transaction from the
 * account lists and instruction data the spec fixes. `test/zk-txsize.test.mjs` checks the counter against `@solana/web3.js`
 * serialisation, so the table in the spec is computed, not guessed. Compute cost is not modelled here: it needs the circuit.
 */

/** The packet limit every transaction must fit in (the same number keeper.ts batches against). */
export const PACKET_BYTES = 1232;

/** Bytes a compact-u16 length takes: 1 below 128, 2 below 16,384, else 3. */
export function compactU16Bytes(n: number): number {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new RangeError(`compact-u16 out of range: ${n}`);
  return n < 0x80 ? 1 : n < 0x4000 ? 2 : 3;
}

export interface IxShape {
  /** Account indexes the instruction lists (repeats count each time). */
  accounts: number;
  /** Instruction data bytes, Anchor's 8-byte discriminator included. */
  data: number;
}

export interface LookupShape {
  /** Writable keys loaded from this table. */
  writable: number;
  /** Read-only keys loaded from this table. */
  readonly: number;
}

export interface TxShape {
  /** Required signatures (fee payer first). */
  signers: number;
  /** Distinct keys in the message's static list: signers, program ids and every key not loaded from a table. */
  staticKeys: number;
  instructions: IxShape[];
  /** v0 only: address lookup tables used. Leave out for a legacy transaction. */
  lookups?: LookupShape[];
}

function ixBytes(ix: IxShape): number {
  return 1 + compactU16Bytes(ix.accounts) + ix.accounts + compactU16Bytes(ix.data) + ix.data;
}

/** Bytes of the signed transaction: signatures, then the message (legacy, or v0 when `lookups` is set). */
export function txBytes(t: TxShape): number {
  if (t.signers < 1 || t.signers > t.staticKeys) throw new RangeError("a transaction needs 1 to staticKeys signers");
  const sigs = compactU16Bytes(t.signers) + 64 * t.signers;
  let msg = 3 + compactU16Bytes(t.staticKeys) + 32 * t.staticKeys + 32 + compactU16Bytes(t.instructions.length);
  for (const ix of t.instructions) msg += ixBytes(ix);
  if (t.lookups) {
    msg += 1 + compactU16Bytes(t.lookups.length);
    for (const l of t.lookups) msg += 32 + compactU16Bytes(l.writable) + l.writable + compactU16Bytes(l.readonly) + l.readonly;
  }
  return sigs + msg;
}

// ---- the pool's transactions -----------------------------------------------------------------------------------------------------

/**
 * Groth16 proof encodings the program could take. BN254 is today's 256-byte groth16-solana layout. On BLS12-381 (decided 13 Dec
 * 2026) G1 is 96 bytes and G2 192 uncompressed, or 48 and 96 compressed; Solana has decompression syscalls for both, at a compute
 * cost. Which one the program takes is open (spec, open question 1).
 */
export const PROOF_ENCODINGS = {
  "bn254": 256,
  "bls12-381": 384,
  "bls12-381-compressed": 192,
} as const;
export type ProofEncoding = keyof typeof PROOF_ENCODINGS;

/** One sealed note opening: 24-byte nonce, amount u64, blinding 32, label 32 (clean-funds), 16-byte tag. */
export const SEALED_NOTE_BYTES = 24 + 8 + 32 + 32 + 16;
const DISC = 8;
const FIELD = 32;
/** Two setComputeUnitLimit/Price instructions: 5 and 9 data bytes, no accounts. */
const BUDGET: IxShape[] = [{ accounts: 0, data: 5 }, { accounts: 0, data: 9 }];

export interface PoolOptions {
  proof: ProofEncoding;
  /** Sealed outputs carried in the transaction (2), or posted elsewhere (0): spec section 9, open question 2. */
  sealedOutputs?: 0 | 1 | 2;
  /** Carry the clean-funds approved root as a public input (docs/clean-funds.md). Default true. */
  approvedRoot?: boolean;
}

/**
 * `transact` instruction data: discriminator, proof, note root, new root (tree insert proven in the circuit), two nullifiers,
 * two output commitments, public amount (i64), mode (u8), approved root, sealed outputs.
 */
export function transactDataBytes(o: PoolOptions): number {
  const outs = o.sealedOutputs ?? 2;
  return DISC + PROOF_ENCODINGS[o.proof] + FIELD + FIELD + 2 * FIELD + 2 * FIELD + 8 + 1 + ((o.approvedRoot ?? true) ? FIELD : 0)
    + outs * SEALED_NOTE_BYTES;
}

/** `request_open_from_ticket` data: today's request_open fields plus the hidden home-tag and label copies. */
export function openFromTicketDataBytes(o: PoolOptions): number {
  return DISC + 8 + FIELD + 1 + 4 * 16 + PROOF_ENCODINGS[o.proof] + 64 + FIELD + ((o.approvedRoot ?? true) ? FIELD : 0);
}

/** Today's `request_open` data (account_id, commitment, tier_index, band and range as u128, proof, 64-byte memo). */
export function requestOpenDataBytes(proof: ProofEncoding): number {
  return DISC + 8 + FIELD + 1 + 4 * 16 + PROOF_ENCODINGS[proof] + 64;
}

/** Today's `settle` data (p u64, proof); settling into the pool keeps it. */
export function settleDataBytes(proof: ProofEncoding): number {
  return DISC + 8 + PROOF_ENCODINGS[proof];
}

export type PoolTx = "deposit" | "transact" | "withdraw" | "fund-ticket" | "open-from-ticket" | "settle-to-pool" | "mint-payout" | "request-open-today";

/** The accounts each transaction lists, fee payer first. Program ids: the zk program and the compute-budget program. */
export const POOL_TX_ACCOUNTS: Record<PoolTx, { signers: string[]; accounts: string[]; programs: string[] }> = {
  // The depositing wallet signs and pays its own fee: its deposit is public anyway.
  "deposit": {
    signers: ["depositor"],
    accounts: ["pool", "noteTree", "nullifier0", "nullifier1", "approvedSet", "depositorUsdc", "poolVault", "tokenProgram", "systemProgram"],
    programs: ["zkProgram", "computeBudget"],
  },
  // Private split or merge: only the relayer signs; it pays the fee and the nullifier rent.
  "transact": {
    signers: ["relayer"],
    accounts: ["pool", "noteTree", "nullifier0", "nullifier1", "approvedSet", "systemProgram"],
    programs: ["zkProgram", "computeBudget"],
  },
  // Home mode: the proof binds the home wallet's token account; the relayer submits.
  "withdraw": {
    signers: ["relayer"],
    accounts: ["pool", "noteTree", "nullifier0", "nullifier1", "approvedSet", "homeUsdc", "poolVault", "tokenProgram", "systemProgram"],
    programs: ["zkProgram", "computeBudget"],
  },
  // Ticket mode: the second output is a funding ticket account, not a note.
  "fund-ticket": {
    signers: ["relayer"],
    accounts: ["pool", "noteTree", "nullifier0", "nullifier1", "approvedSet", "fundingTicket", "systemProgram"],
    programs: ["zkProgram", "computeBudget"],
  },
  // The fresh key signs as owner; the relayer pays the fee and the account rent (payouts PR 3).
  "open-from-ticket": {
    signers: ["relayer", "freshOwner"],
    accounts: ["market", "account", "fundingTicket", "vault", "poolVault", "tokenProgram", "systemProgram", "pythFeed"],
    programs: ["zkProgram", "computeBudget"],
  },
  // Pays into the pool vault and leaves a payout ticket; the relayer pays the ticket's rent.
  "settle-to-pool": {
    signers: ["relayer", "freshOwner"],
    accounts: ["market", "account", "vault", "poolVault", "payoutTicket", "tokenProgram", "systemProgram"],
    programs: ["zkProgram", "computeBudget"],
  },
  // Turns a payout ticket into a note with the position's home tag and label.
  "mint-payout": {
    signers: ["relayer"],
    accounts: ["pool", "noteTree", "nullifier0", "nullifier1", "approvedSet", "payoutTicket", "systemProgram"],
    programs: ["zkProgram", "computeBudget"],
  },
  // Today's request_open with a Pyth market, for comparison.
  "request-open-today": {
    signers: ["owner"],
    accounts: ["market", "account", "vault", "ownerUsdc", "tokenProgram", "systemProgram", "pythFeed"],
    programs: ["zkProgram", "computeBudget"],
  },
};

function dataBytes(kind: PoolTx, o: PoolOptions): number {
  switch (kind) {
    case "deposit": case "transact": case "withdraw": case "fund-ticket": case "mint-payout":
      return transactDataBytes(kind === "fund-ticket" || kind === "mint-payout" ? { ...o, sealedOutputs: Math.min(o.sealedOutputs ?? 2, 1) as 0 | 1 } : o);
    case "open-from-ticket": return openFromTicketDataBytes(o);
    case "settle-to-pool": return settleDataBytes(o.proof);
    case "request-open-today": return requestOpenDataBytes(o.proof);
  }
}

/** Keys that are the same for every transaction and so can live in one address lookup table. */
export const TABLE_KEYS = new Set(["pool", "noteTree", "approvedSet", "poolVault", "market", "vault", "tokenProgram", "systemProgram", "pythFeed"]);
const WRITABLE = new Set(["pool", "noteTree", "nullifier0", "nullifier1", "depositorUsdc", "poolVault", "homeUsdc", "fundingTicket", "payoutTicket",
  "market", "account", "vault", "ownerUsdc"]);

/** The shape of one pool transaction, legacy or (with `table`) v0 loading every `TABLE_KEYS` account from one lookup table. */
export function poolTxShape(kind: PoolTx, o: PoolOptions, table = false): TxShape {
  const t = POOL_TX_ACCOUNTS[kind];
  const listed = [...t.signers, ...t.accounts];
  const loaded = table ? t.accounts.filter((k) => TABLE_KEYS.has(k)) : [];
  const instructions = [...BUDGET, { accounts: listed.length, data: dataBytes(kind, o) }];
  const shape: TxShape = { signers: t.signers.length, staticKeys: listed.length - loaded.length + t.programs.length, instructions };
  if (table) shape.lookups = [{ writable: loaded.filter((k) => WRITABLE.has(k)).length, readonly: loaded.filter((k) => !WRITABLE.has(k)).length }];
  return shape;
}

export interface SizeRow { kind: PoolTx; proof: ProofEncoding; sealedOutputs: number; legacy: number; v0: number; legacyFits: boolean; v0Fits: boolean }

/** The table in docs/payouts.md section 9: every pool transaction for each proof encoding, with and without sealed outputs. */
export function poolSizeTable(kinds: PoolTx[] = Object.keys(POOL_TX_ACCOUNTS) as PoolTx[]): SizeRow[] {
  const rows: SizeRow[] = [];
  for (const proof of Object.keys(PROOF_ENCODINGS) as ProofEncoding[]) {
    for (const sealedOutputs of [2, 0] as const) {
      for (const kind of kinds) {
        const o = { proof, sealedOutputs };
        const legacy = txBytes(poolTxShape(kind, o));
        const v0 = txBytes(poolTxShape(kind, o, true));
        rows.push({ kind, proof, sealedOutputs, legacy, v0, legacyFits: legacy <= PACKET_BYTES, v0Fits: v0 <= PACKET_BYTES });
      }
    }
  }
  return rows;
}
