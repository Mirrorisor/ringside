/**
 * The postman key (docs/clean-funds.md, section 15; C PR6): the only key that can post a root. On mainnet it lives in a cloud key
 * store that signs without exporting it (decided in section 7); this module defines the interface the operator signs through, and a
 * devnet file key with the same checks the keeper uses: outside the repository and readable by its owner only.
 */
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { existsSync } from "node:fs";
import { Keypair, type PublicKey, type Transaction, type VersionedTransaction } from "@solana/web3.js";

export interface PostmanKey {
  publicKey: PublicKey;
  /** Signs a transaction that holds `post_root` and nothing that moves funds. */
  signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T>;
}

const repoRoot = (from: string): string | null => {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(resolve(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
};

/** Devnet only: a keypair file outside the repository with no group or other access. */
export function fileKey(path: string, cluster: string): PostmanKey {
  if (cluster !== "devnet") throw new Error("a file key is for devnet only; use the cloud key store elsewhere");
  const p = resolve(path);
  const root = repoRoot(process.cwd());
  if (root && (p === root || p.startsWith(root + sep))) throw new Error("the postman key is inside the repository; keep it outside");
  if (process.platform !== "win32" && (statSync(p).mode & 0o077) !== 0) throw new Error("the postman key file is readable by others; chmod 600 it");
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8")) as number[]));
  return {
    publicKey: kp.publicKey,
    async signTransaction(tx) {
      if ("version" in tx) tx.sign([kp]);
      else tx.partialSign(kp);
      return tx;
    },
  };
}
