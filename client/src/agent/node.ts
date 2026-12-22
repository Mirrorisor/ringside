/**
 * The kit on a Node machine: the secrets file, the real chain port and the Node prover (agent access plan PR 1).
 *
 * The secrets file holds the kit's wallet key. It must be mode 600 and must sit outside the model's working
 * folder, so the model can never read it as a file. The sign-in signature (and so the position secrets) is
 * made here from that key and held in memory only.
 */
import { readFileSync, statSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction, type TransactionInstruction } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { signInMessage, deriveKeys, zkProgram, marketPda, prove, proofOfIdl, type Circuit, type Witness } from "../zk/index.js";
import { pagePriceSource, pageMark, priceRemaining, closePriceAccess } from "../zk/page/price.js";
import { LiveProof } from "../zk/watchtower-live.js";
import { detectCluster } from "../cluster.js";
import { programIds } from "../programids.js";
import type { ChainPort, KitProver } from "./kit.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface KitSecrets { cluster: "devnet" | "localnet" | "mainnet"; rpc: string; programId: string; keypair: number[] }

/** Reads the secrets file, refusing one the model could read: inside `workDir`, or readable by group or others. */
export function loadSecrets(path: string, workDir: string = process.cwd()): KitSecrets {
  const abs = resolve(path);
  const rel = relative(resolve(workDir), abs);
  if (!rel.startsWith("..") && !isAbsolute(rel)) throw new Error("Keep the kit's secrets file outside the working folder the model can read.");
  if (process.platform !== "win32" && (statSync(abs).mode & 0o077) !== 0) throw new Error("The kit's secrets file must be readable by its owner only (chmod 600).");
  const s = JSON.parse(readFileSync(abs, "utf8")) as KitSecrets;
  if (!["devnet", "localnet", "mainnet"].includes(s.cluster)) throw new Error("Unknown cluster in the secrets file.");
  if (!Array.isArray(s.keypair) || s.keypair.length !== 64) throw new Error("The secrets file has no 64-byte keypair.");
  return s;
}

/** Refuses to run against mainnet, or against a cluster other than the one the secrets file names. A failed lookup is not devnet. */
export async function assertKitCluster(declared: KitSecrets["cluster"], getGenesisHash: () => Promise<string>): Promise<void> {
  const actual = await detectCluster(getGenesisHash);
  if (declared === "mainnet" || actual === "mainnet") throw new Error("The agent kit is devnet only until the outside audit.");
  if (declared === "devnet" && actual !== "devnet") throw new Error("The secrets file says devnet, but the RPC could not be confirmed as devnet.");
}

/** Signs the page's own sign-in message with the kit's key, so the kit finds the same positions the page would. */
export async function kitKeys(kp: Keypair, programId: PublicKey, cluster: KitSecrets["cluster"]) {
  const msg = signInMessage(programId, cluster === "mainnet" ? "mainnet" : "devnet");
  return deriveKeys(ed25519.sign(msg, kp.secretKey.slice(0, 32)));
}

export function anchorChain(connection: Connection, program: any, signer: Keypair): ChainPort {
  const programId: PublicKey = program.programId;
  const proofs = proofOfIdl(program.idl);
  const live = proofs ? new LiveProof(connection, programId, proofs) : undefined;
  const build = async (ixs: TransactionInstruction[]) => {
    const tx = new Transaction().add(...ixs);
    tx.feePayer = signer.publicKey;
    const bh = await connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = bh.blockhash;
    tx.sign(signer);
    return { tx, bh };
  };
  // Whatever the caller declared, nothing is signed for mainnet.
  let cluster: Promise<string> | undefined;
  const notMainnet = async () => {
    cluster ??= connection.getGenesisHash();
    if ((await detectCluster(() => cluster!)) === "mainnet") throw new Error("The agent kit is devnet only until the outside audit.");
  };
  return {
    async proofStatus() { return live ? live.check() : { status: "unreadable" as const, why: "the IDL names no proofs" }; },
    async simulate(ixs) {
      await notMainnet();
      const { tx } = await build(ixs);
      const r = await connection.simulateTransaction(tx);
      return { err: r.value.err, logs: r.value.logs };
    },
    async closeAccess(raw) {
      return closePriceAccess(raw, new PublicKey(programIds("devnet").perps), async (k) => (await connection.getAccountInfo(k, "confirmed"))?.data ?? null);
    },
    async market(id) {
      const raw = await program.account.zkMarket.fetch(marketPda(programId, id));
      const source = pagePriceSource(raw);
      const remaining = priceRemaining(source);
      const feeds = remaining.length ? await connection.getMultipleAccountsInfo(remaining, "confirmed") : [];
      const slot = await connection.getSlot("confirmed");
      let now = Math.floor(Date.now() / 1000);
      try { const t = await connection.getBlockTime(slot); if (t) now = t; } catch { /* newest slot may have no time yet */ }
      const mark = pageMark(source, BigInt(raw.markQ64.toString()), feeds[0] as any, now);
      return { raw, markQ64: mark.ok ? mark.markQ64 : null, markMessage: mark.ok ? undefined : mark.message, now, remaining };
    },
    async account(pk) { return program.account.zkAccount.fetchNullable(pk); },
    async marketIdOf(market) {
      try { return Number((await program.account.zkMarket.fetch(market)).id); } catch { return null; }
    },
    async owned(owner) { return program.account.zkAccount.all([{ memcmp: { offset: 8 + 32, bytes: owner.toBase58() } }]); },
    async spendOf(ixs, tokenAccount) {
      await notMainnet();
      const amount = (data: Uint8Array | undefined) => (data && data.length >= 72 ? Buffer.from(data).readBigUInt64LE(64) : undefined);
      const { tx } = await build(ixs);
      const before = amount((await connection.getAccountInfo(tokenAccount, "confirmed"))?.data);
      const r = await connection.simulateTransaction(new VersionedTransaction(tx.compileMessage() as never), { sigVerify: false, commitment: "confirmed", accounts: { encoding: "base64", addresses: [tokenAccount.toBase58()] } });
      const data = r.value.accounts?.[0]?.data?.[0];
      const after = amount(data ? Buffer.from(data, "base64") : undefined);
      // Without both balances there is no answer, and no answer is not an approval.
      if (before === undefined || after === undefined) return { err: r.value.err ?? "the token balance could not be read", spent: 0n };
      return { err: r.value.err, spent: before - after };
    },
    async expired(lastValid) { return (await connection.getBlockHeight("finalized")) > lastValid; },
    async send(ixs: TransactionInstruction[], built?: (tx: { lastValid: number }) => void) {
      await notMainnet();
      const { tx, bh } = await build(ixs);
      built?.({ lastValid: bh.lastValidBlockHeight });
      const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false });
      const res = await connection.confirmTransaction({ signature: sig, ...bh }, "confirmed");
      if (res.value.err) throw new Error("The transaction failed on chain.");
      return sig;
    },
  };
}

/** Proves with the circuit files in a folder (`<circuit>.wasm`, `<circuit>_final.zkey`). */
export function nodeProver(dir: string): KitProver {
  return { prove: (c: Circuit, w: Witness) => prove(c, w, { wasm: `${dir}/${c}.wasm`, zkey: `${dir}/${c}_final.zkey` }) };
}

export function nodeProgram(connection: Connection, programId: PublicKey, idl: object, signer: Keypair) {
  return zkProgram({ connection, publicKey: signer.publicKey, wallet: { publicKey: signer.publicKey } } as any, programId, idl);
}
