/**
 * The postman key (docs/clean-funds.md, section 15; C PR6): the only key that can post a root. On mainnet it lives in a cloud key
 * store that signs without exporting it (decided in section 7); this module defines the interface the operator signs through, and a
 * devnet file key with the same checks the keeper uses: outside the repository and readable by its owner only.
 */
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import { Keypair, type PublicKey, type Transaction, type VersionedTransaction } from "@solana/web3.js";
import { STATEMENT_PREFIX } from "./statement.js";

export interface PostmanKey {
  publicKey: PublicKey;
  /** Signs a transaction. It does not look inside: the caller passes a `post_root` transaction and nothing else. */
  signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T>;
  /** Signs a list statement (statement.ts); any other message is refused. */
  signMessage(message: Uint8Array): Promise<Uint8Array>;
}

const repoRoot = (from: string): string | null => {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(resolve(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
};

/** The PKCS#8 header of a raw ed25519 seed. */
const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

/** A parse error quotes what it read, so none is passed on. */
function readKeypair(p: string): Keypair {
  try {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8")) as number[]));
  } catch {
    throw new Error("cannot use the postman key file: it is not a Solana keypair file");
  }
}

/** Devnet only: a keypair file outside any repository with no group or other access. There is no default path or key. */
export function fileKey(path: string, cluster: string): PostmanKey {
  if (cluster !== "devnet") throw new Error("a file key is for devnet only; use the cloud key store elsewhere");
  const p = realpathSync(resolve(path));
  if (repoRoot(dirname(p))) throw new Error("the postman key is inside the repository; keep it outside");
  if (process.platform !== "win32" && (statSync(p).mode & 0o077) !== 0) throw new Error("the postman key file is readable by others; chmod 600 it");
  const kp = readKeypair(p);
  return {
    publicKey: kp.publicKey,
    async signTransaction(tx) {
      if ("version" in tx) tx.sign([kp]);
      else tx.partialSign(kp);
      return tx;
    },
    async signMessage(message) {
      if (message.length <= STATEMENT_PREFIX.length || !STATEMENT_PREFIX.every((x, i) => message[i] === x)) throw new Error("only a list statement is signed");
      const key = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, Buffer.from(kp.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
      return new Uint8Array(sign(null, message, key));
    },
  };
}
