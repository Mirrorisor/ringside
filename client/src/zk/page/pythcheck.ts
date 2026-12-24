/**
 * Decode-and-check before signing, for the Pyth fill the /private page sends itself. Every transaction is decoded from the bytes the wallet
 * would get and must be exactly the expected steps: a buffer for the price proof, the proof written and verified by Wormhole, the price posted
 * by the Pyth receiver, and this program's fill reading it (later: closing the two accounts). Anything else is refused. No DOM here.
 */
import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { PYTH_RECEIVER } from "../pythmark.js";

export const WORMHOLE_ID = new PublicKey("HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ");
/** The VAA buffer's header, before the VAA itself (the receiver SDK's VAA_START). */
const VAA_HEADER = 46;
/** Rent for the VAA buffer is well under this. */
const MAX_BUFFER_LAMPORTS = 20_000_000n;
const MAX_CU_PRICE = 100_000n;
const MAX_CU_LIMIT = 1_400_000;

/** A fill the page will not send; the message is plain copy for the user. */
export class PythFillStopped extends Error {}

const enc = (s: string) => new TextEncoder().encode(s);
const disc = (name: string) => Buffer.from(sha256(enc(`global:${name}`)).subarray(0, 8));
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const pda = (program: PublicKey, ...seeds: (string | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === "string" ? enc(s) : s)), program)[0];
const refuse = (why: string): never => { throw new PythFillStopped(`Refusing to sign: ${why}.`); };
/** An expected account of an instruction: "s" signs, "w" is written. */
type Want = { pubkey: PublicKey; isSigner: boolean; isWritable: boolean };
const want = (pubkey: PublicKey, flags = ""): Want => ({ pubkey, isSigner: flags.includes("s"), isWritable: flags.includes("w") });
type Matched = [TransactionInstruction, Want[]][];
/** The same accounts in the same order; their flags are checked afterwards (`checkFlags`), from the instructions noted here. */
function keysAre(matched: Matched, ix: TransactionInstruction, keys: Want[]): boolean {
  if (ix.keys.length !== keys.length || !ix.keys.every((k, i) => k.pubkey.equals(keys[i].pubkey))) return false;
  matched.push([ix, keys]);
  return true;
}

/**
 * In a transaction's bytes an account's flags are the union of what every instruction in it asks of the account, and the fee payer signs and
 * pays. Each decoded account must be flagged exactly as the union of the expected ones: nothing more writable or signing, nothing less.
 */
function checkFlags(wallet: PublicKey, matched: Matched, txOf: Map<TransactionInstruction, number>): void {
  const union = new Map<string, Want>();
  const id = (ix: TransactionInstruction, k: PublicKey) => `${txOf.get(ix)}:${k.toBase58()}`;
  for (const [ix, keys] of matched) {
    for (const k of keys) {
      const had = union.get(id(ix, k.pubkey));
      union.set(id(ix, k.pubkey), { pubkey: k.pubkey, isSigner: k.isSigner || !!had?.isSigner, isWritable: k.isWritable || !!had?.isWritable });
    }
  }
  for (const [ix] of matched) {
    for (const k of ix.keys) {
      const u = union.get(id(ix, k.pubkey))!, payer = k.pubkey.equals(wallet);
      if (k.isSigner !== (u.isSigner || payer) || k.isWritable !== (u.isWritable || payer)) refuse("an account is not marked as expected");
    }
  }
}

/** The instructions of the transactions as their bytes say, without the compute budget ones (which are checked here). */
function decode(txs: Transaction[], wallet: PublicKey, mayAlsoSign: PublicKey[]): { ixs: TransactionInstruction[]; txOf: Map<TransactionInstruction, number> } {
  const out: TransactionInstruction[] = [];
  const txOf = new Map<TransactionInstruction, number>();
  for (const [n, built] of txs.entries()) {
    const tx = Transaction.from(built.serialize({ requireAllSignatures: false, verifySignatures: false }));
    if (!tx.feePayer?.equals(wallet)) refuse("the fee payer is not your wallet");
    const allowed = [wallet, ...mayAlsoSign];
    if (!tx.signatures.every((s) => allowed.some((a) => a.equals(s.publicKey)))) refuse("it asks for an unexpected signer");
    const budget = new Set<number>();
    for (const ix of tx.instructions) {
      if (!ix.programId.equals(ComputeBudgetProgram.programId)) { out.push(ix); txOf.set(ix, n); continue; }
      const d = Buffer.from(ix.data), kind = d[0];
      if (ix.keys.length || budget.has(kind)) refuse("unexpected compute budget instruction");
      budget.add(kind);
      if (!((kind === 2 && d.length === 5 && d.readUInt32LE(1) <= MAX_CU_LIMIT) || (kind === 3 && d.length === 9 && d.readBigUInt64LE(1) <= MAX_CU_PRICE)))
        refuse("unexpected compute budget instruction");
    }
  }
  return { ixs: out, txOf };
}

export interface PythPlan {
  wallet: PublicKey;
  /** The two fresh accounts this page made the keys of. */
  encodedVaa: PublicKey;
  priceUpdate: PublicKey;
  /** From the checked Hermes binary: the signed VAA, and the price message with its merkle proof. */
  vaa: Uint8Array;
  message: Uint8Array;
  proof: ArrayLike<number>[];
  /** The fill as built from the program's IDL (a copy, not the object handed to the transaction builder). */
  fill: TransactionInstruction;
  kind: "open" | "close";
  zkProgramId: PublicKey;
}

/** Refuses unless the transactions are exactly: create, init, write..., verify (Wormhole), post (receiver), fill (this program). */
export function checkPythTransactions(txs: Transaction[], p: PythPlan): void {
  const { ixs, txOf } = decode(txs, p.wallet, [p.encodedVaa, p.priceUpdate]);
  const matched: Matched = [];
  let at = 0;
  const next = (program: PublicKey, what: string): TransactionInstruction => {
    const ix = ixs[at++];
    if (!ix || !ix.programId.equals(program)) refuse(`expected ${what}`);
    return ix;
  };
  const vaa = Buffer.from(p.vaa);

  const create = next(SystemProgram.programId, "the price proof buffer");
  const c = Buffer.from(create.data);
  if (!keysAre(matched, create, [want(p.wallet, "sw"), want(p.encodedVaa, "sw")]) || c.length !== 52 || c.readUInt32LE(0) !== 0 || c.readBigUInt64LE(4) > MAX_BUFFER_LAMPORTS
    || c.readBigUInt64LE(12) !== BigInt(vaa.length + VAA_HEADER) || !new PublicKey(c.subarray(20, 52)).equals(WORMHOLE_ID))
    refuse("the price proof buffer is not the expected one");

  const init = next(WORMHOLE_ID, "the buffer setup");
  const draft = [want(p.wallet, "s"), want(p.encodedVaa, "w")];
  if (!keysAre(matched, init, draft) || !Buffer.from(init.data).equals(disc("init_encoded_vaa"))) refuse("the buffer setup is not the expected one");

  let written = 0;
  while (written < vaa.length) {
    const w = next(WORMHOLE_ID, "the price proof");
    const d = Buffer.from(w.data);
    const chunk = d.subarray(16);
    if (!keysAre(matched, w, draft) || chunk.length === 0
      || !d.equals(Buffer.concat([disc("write_encoded_vaa"), u32(written), u32(chunk.length), vaa.subarray(written, written + chunk.length)])))
      refuse("the price proof does not match");
    written += chunk.length;
  }

  const verify = next(WORMHOLE_ID, "the proof check");
  const guardians = Buffer.alloc(4);
  guardians.writeUInt32BE(vaa.readUInt32BE(1));
  if (!keysAre(matched, verify, [...draft, want(pda(WORMHOLE_ID, "GuardianSet", guardians))]) || !Buffer.from(verify.data).equals(disc("verify_encoded_vaa_v1")))
    refuse("the proof check is not the expected one");

  const post = next(PYTH_RECEIVER, "the price post");
  const treasury = post.data[post.data.length - 1];
  const data = Buffer.concat([disc("post_update"), u32(p.message.length), Buffer.from(p.message), u32(p.proof.length), ...p.proof.map((x) => Buffer.from(Uint8Array.from(x))), Buffer.from([treasury])]);
  if (!Buffer.from(post.data).equals(data) || !keysAre(matched, post, [want(p.wallet, "sw"), want(p.encodedVaa), want(pda(PYTH_RECEIVER, "config")), want(pda(PYTH_RECEIVER, "treasury", Uint8Array.of(treasury)), "w"), want(p.priceUpdate, "sw"), want(SystemProgram.programId), want(p.wallet, "s")]))
    refuse("the price post is not the expected one");

  const fill = next(p.zkProgramId, "the fill");
  if (!p.fill.programId.equals(p.zkProgramId) || !Buffer.from(fill.data).equals(disc(p.kind === "open" ? "fill_open" : "fill_close"))
    || !keysAre(matched, fill, p.fill.keys) || !fill.keys.some((k) => k.pubkey.equals(p.priceUpdate))
    || p.fill.keys.some((k) => k.isSigner && !k.pubkey.equals(p.wallet)))
    refuse("the fill is not the expected one");

  if (at !== ixs.length) refuse("it holds an extra instruction");
  checkFlags(p.wallet, matched, txOf);
}

/** Refuses unless `tx` only closes these accounts, each at most once, with the rent going back to the wallet. */
export function checkPythClose(tx: Transaction, p: { wallet: PublicKey; encodedVaa: PublicKey; priceUpdate: PublicKey }): void {
  const left = [
    { program: WORMHOLE_ID, data: disc("close_encoded_vaa"), keys: [want(p.wallet, "sw"), want(p.encodedVaa, "w")] },
    { program: PYTH_RECEIVER, data: disc("reclaim_rent"), keys: [want(p.wallet, "sw"), want(p.priceUpdate, "w")] },
  ];
  const { ixs, txOf } = decode([tx], p.wallet, []);
  const matched: Matched = [];
  for (const ix of ixs) {
    const i = left.findIndex((e) => ix.programId.equals(e.program) && Buffer.from(ix.data).equals(e.data) && keysAre(matched, ix, e.keys));
    if (i < 0) refuse("the clean-up holds an unexpected instruction");
    left.splice(i, 1);
  }
  if (!ixs.length) refuse("the clean-up is empty");
  checkFlags(p.wallet, matched, txOf);
}
