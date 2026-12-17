/**
 * Posts fresh Pyth updates to the sponsored feed accounts (push oracle, shard 0) that Pyth-priced ZK markets pin. The push oracle only takes
 * an update newer than the one it holds, so a push can only move the price forward. Needs a Hermes API key (PYTH_API_KEY).
 */
import type { Connection, Keypair, PublicKey } from "@solana/web3.js";
import type { PythSolanaReceiver as Receiver } from "@pythnetwork/pyth-solana-receiver";
import { HermesClient } from "@pythnetwork/hermes-client";
import { Wallet } from "@coral-xyz/anchor";
import { createRequire } from "node:module";
import type { HermesHistory, PostAndRun } from "./filltarget.js";

// Pyth's ESM build imports jito-ts without file extensions, which Node's ESM loader rejects; the CommonJS build works (as in ../pyth.ts).
const { PythSolanaReceiver } = createRequire(import.meta.url)("@pythnetwork/pyth-solana-receiver") as { PythSolanaReceiver: typeof Receiver };

/** A `post` for PythFeedPusher: fetches the latest updates of the feeds from Hermes and writes them to their shard-0 accounts, paid by `payer`. */
export function hermesFeedPoster(conn: Connection, payer: Keypair, o: { apiKey: string; hermesUrl?: string }): (feedIds: string[]) => Promise<void> {
  const receiver = new PythSolanaReceiver({ connection: conn, wallet: new Wallet(payer) as never });
  const hermes = new HermesClient(o.hermesUrl ?? "https://hermes.pyth.network", { accessToken: o.apiKey });
  return async (feedIds) => {
    const update = await hermes.getLatestPriceUpdates(feedIds, { encoding: "base64" });
    const builder = receiver.newTransactionBuilder({});
    await builder.addUpdatePriceFeed(update.binary.data, 0);
    const txs = await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: 10_000, tightComputeBudget: true });
    await receiver.provider.sendAll(txs, { skipPreflight: false, commitment: "confirmed" });
  };
}

/** Hermes with its price history (`getPriceUpdatesAtTimestamp`), for fill targets and in-range evidence (filltarget.ts). */
export function hermesHistory(o: { apiKey: string; hermesUrl?: string }): HermesHistory {
  return new HermesClient(o.hermesUrl ?? "https://hermes.pyth.network", { accessToken: o.apiKey }) as unknown as HermesHistory;
}

/**
 * OC-07 / ZKP-05: posts a (historical) update to a fresh receiver account with Full verification, runs the consumer's instructions against
 * that account in the same bundle, then closes the update and VAA accounts so their rent comes back (`closeUpdateAccounts`). Paid by `payer`.
 */
export function historicalPoster(conn: Connection, payer: Keypair): PostAndRun {
  const receiver = new PythSolanaReceiver({ connection: conn, wallet: new Wallet(payer) as never });
  return async (update, feedHex, consumer) => {
    const builder = receiver.newTransactionBuilder({ closeUpdateAccounts: true });
    await builder.addPostPriceUpdates([update.binary]);
    await builder.addPriceConsumerInstructions(async (getPriceUpdateAccount: (feedId: string) => PublicKey) =>
      (await consumer(getPriceUpdateAccount(feedHex.startsWith("0x") ? feedHex : `0x${feedHex}`))).map((instruction) => ({ instruction, signers: [] })));
    const txs = await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: 10_000, tightComputeBudget: true });
    await receiver.provider.sendAll(txs, { skipPreflight: false, commitment: "confirmed" });
  };
}
