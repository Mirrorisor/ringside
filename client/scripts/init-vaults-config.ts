/**
 * Creates the vault program's config on devnet, once (src/vaults/config-init.ts has the checks).
 *   ANCHOR_WALLET=<upgrade authority keypair> [ANCHOR_PROVIDER_URL=<devnet RPC>] npx tsx scripts/init-vaults-config.ts <mock USDC mint>
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { runConfigInit } from "../src/vaults/config-init.js";

async function main() {
  const mintArg = process.argv[2];
  if (!mintArg) throw new Error("usage: init-vaults-config <mock USDC mint>");
  const walletPath = process.env.ANCHOR_WALLET ?? `${process.env.HOME}/.config/solana/id.json`;
  const wallet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(walletPath, "utf8"))));
  const connection = new Connection(process.env.ANCHOR_PROVIDER_URL ?? "https://api.devnet.solana.com", "confirmed");
  const ask = async (q: string) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return (await rl.question(q)).trim(); } finally { rl.close(); }
  };
  const result = await runConfigInit({
    connection, signer: wallet.publicKey, mint: new PublicKey(mintArg), log: (l) => console.log(l), ask,
    send: (ix) => sendAndConfirmTransaction(connection, new Transaction().add(ix), [wallet]),
  });
  process.exit(result === "sent" ? 0 : 1);
}

main().catch((e) => { console.error(e instanceof Error ? e.message.split("\n")[0] : String(e)); process.exit(1); });
