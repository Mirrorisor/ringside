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
const keysAre = (ix: TransactionInstruction, keys: PublicKey[]) => ix.keys.length === keys.length && ix.keys.every((k, i) => k.pubkey.equals(keys[i]));

/** The instructions of the transactions as their bytes say, without the compute budget ones (which are checked here). */
function decode(txs: Transaction[], wallet: PublicKey, mayAlsoSign: PublicKey[]): TransactionInstruction[] {
  const out: TransactionInstruction[] = [];
  for (const built of txs) {
    const tx = Transaction.from(built.serialize({ requireAllSignatures: false, verifySignatures: false }));
    if (!tx.feePayer?.equals(wallet)) refuse("the fee payer is not your wallet");
    const allowed = [wallet, ...mayAlsoSign];
    if (!tx.signatures.every((s) => allowed.some((a) => a.equals(s.publicKey)))) refuse("it asks for an unexpected signer");
    const budget = new Set<number>();
    for (const ix of tx.instructions) {
      if (!ix.programId.equals(ComputeBudgetProgram.programId)) { out.push(ix); continue; }
      const d = Buffer.from(ix.data), kind = d[0];
      if (ix.keys.length || budget.has(kind)) refuse("unexpected compute budget instruction");
      budget.add(kind);
      if (!((kind === 2 && d.length === 5 && d.readUInt32LE(1) <= MAX_CU_LIMIT) || (kind === 3 && d.length === 9 && d.readBigUInt64LE(1) <= MAX_CU_PRICE)))
        refuse("unexpected compute budget instruction");
    }
  }
  return out;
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
  const ixs = decode(txs, p.wallet, [p.encodedVaa, p.priceUpdate]);
  let at = 0;
  const next = (program: PublicKey, what: string): TransactionInstruction => {
    const ix = ixs[at++];
    if (!ix || !ix.programId.equals(program)) refuse(`expected ${what}`);
    return ix;
  };
  const vaa = Buffer.from(p.vaa);

  const create = next(SystemProgram.programId, "the price proof buffer");
  const c = Buffer.from(create.data);
  if (!keysAre(create, [p.wallet, p.encodedVaa]) || c.length !== 52 || c.readUInt32LE(0) !== 0 || c.readBigUInt64LE(4) > MAX_BUFFER_LAMPORTS
    || c.readBigUInt64LE(12) !== BigInt(vaa.length + VAA_HEADER) || !new PublicKey(c.subarray(20, 52)).equals(WORMHOLE_ID))
    refuse("the price proof buffer is not the expected one");

  const init = next(WORMHOLE_ID, "the buffer setup");
  if (!keysAre(init, [p.wallet, p.encodedVaa]) || !Buffer.from(init.data).equals(disc("init_encoded_vaa"))) refuse("the buffer setup is not the expected one");

  let written = 0;
  while (written < vaa.length) {
    const w = next(WORMHOLE_ID, "the price proof");
    const d = Buffer.from(w.data);
    const chunk = d.subarray(16);
    if (!keysAre(w, [p.wallet, p.encodedVaa]) || chunk.length === 0
      || !d.equals(Buffer.concat([disc("write_encoded_vaa"), u32(written), u32(chunk.length), vaa.subarray(written, written + chunk.length)])))
      refuse("the price proof does not match");
    written += chunk.length;
  }

  const verify = next(WORMHOLE_ID, "the proof check");
  const guardians = Buffer.alloc(4);
  guardians.writeUInt32BE(vaa.readUInt32BE(1));
  if (!keysAre(verify, [p.wallet, p.encodedVaa, pda(WORMHOLE_ID, "GuardianSet", guardians)]) || !Buffer.from(verify.data).equals(disc("verify_encoded_vaa_v1")))
    refuse("the proof check is not the expected one");

  const post = next(PYTH_RECEIVER, "the price post");
  const treasury = post.data[post.data.length - 1];
  const data = Buffer.concat([disc("post_update"), u32(p.message.length), Buffer.from(p.message), u32(p.proof.length), ...p.proof.map((x) => Buffer.from(Uint8Array.from(x))), Buffer.from([treasury])]);
  if (!Buffer.from(post.data).equals(data) || !keysAre(post, [p.wallet, p.encodedVaa, pda(PYTH_RECEIVER, "config"), pda(PYTH_RECEIVER, "treasury", Uint8Array.of(treasury)), p.priceUpdate, SystemProgram.programId, p.wallet]))
    refuse("the price post is not the expected one");

  const fill = next(p.zkProgramId, "the fill");
  if (!p.fill.programId.equals(p.zkProgramId) || !Buffer.from(fill.data).equals(disc(p.kind === "open" ? "fill_open" : "fill_close"))
    || !keysAre(fill, p.fill.keys.map((k) => k.pubkey)) || !fill.keys.some((k) => k.pubkey.equals(p.priceUpdate))
    || p.fill.keys.some((k) => k.isSigner && !k.pubkey.equals(p.wallet)))
    refuse("the fill is not the expected one");

  if (at !== ixs.length) refuse("it holds an extra instruction");
}

/** Refuses unless `tx` only closes these accounts, each at most once, with the rent going back to the wallet. */
export function checkPythClose(tx: Transaction, p: { wallet: PublicKey; encodedVaa: PublicKey; priceUpdate: PublicKey }): void {
  const left = [
    { program: WORMHOLE_ID, data: disc("close_encoded_vaa"), keys: [p.wallet, p.encodedVaa] },
    { program: PYTH_RECEIVER, data: disc("reclaim_rent"), keys: [p.wallet, p.priceUpdate] },
  ];
  const ixs = decode([tx], p.wallet, []);
  for (const ix of ixs) {
    const i = left.findIndex((e) => ix.programId.equals(e.program) && Buffer.from(ix.data).equals(e.data) && keysAre(ix, e.keys));
    if (i < 0) refuse("the clean-up holds an unexpected instruction");
    left.splice(i, 1);
  }
  if (!ixs.length) refuse("the clean-up is empty");
}
