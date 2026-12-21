/**
 * Posts fresh Pyth updates to the sponsored feed accounts (push oracle, shard 0) that Pyth-priced ZK markets pin. The push oracle only takes
 * an update newer than the one it holds, so a push can only move the price forward. Needs a Hermes API key (PYTH_API_KEY).
 */
import { PublicKey, type Connection, type Keypair } from "@solana/web3.js";
import type { PythSolanaReceiver as Receiver } from "@pythnetwork/pyth-solana-receiver";
import { HermesClient } from "@pythnetwork/hermes-client";
import { Wallet } from "@coral-xyz/anchor";
import { createRequire } from "node:module";
import type { HermesHistory, PostAndRun } from "./filltarget.js";

// Pyth's ESM build imports jito-ts without file extensions, which Node's ESM loader rejects; the CommonJS build works (as in ../pyth.ts).
const require_ = createRequire(import.meta.url);
const { PythSolanaReceiver } = require_("@pythnetwork/pyth-solana-receiver") as { PythSolanaReceiver: typeof Receiver };
type BnLike = { toString(): string };
const { parseAccumulatorUpdateData, parsePriceFeedMessage } = require_("@pythnetwork/price-service-sdk") as {
  parseAccumulatorUpdateData(data: Buffer): { updates: { message: Buffer }[] };
  parsePriceFeedMessage(message: Buffer): { feedId: Buffer; price: BnLike; confidence: BnLike; exponent: number; publishTime: BnLike; prevPublishTime: BnLike };
};

type HermesReply = Awaited<ReturnType<HermesHistory["getPriceUpdatesAtTimestamp"]>>;

/**
 * Replaces a Hermes reply's `parsed` with what its binary (the Wormhole-signed accumulator update that gets posted) says for `feedHex`, so a
 * filler or defender decides on exactly the bytes it posts. Throws when the binary does not decode or carries no message for the feed.
 */
export function bindToBinary(reply: HermesReply, feedHex: string): HermesReply {
  const want = feedHex.toLowerCase().replace(/^0x/, "");
  const b64 = reply.binary?.data?.[0];
  if (!b64) throw new Error("Hermes reply without binary data");
  const { updates } = parseAccumulatorUpdateData(Buffer.from(b64, "base64"));
  for (const u of updates) {
    let m;
    try { m = parsePriceFeedMessage(u.message); } catch { continue; } // another message type
    if (m.feedId.toString("hex") !== want) continue;
    return {
      binary: { data: [b64] },
      parsed: [{
        id: want,
        price: { price: m.price.toString(), conf: m.confidence.toString(), expo: m.exponent, publish_time: Number(m.publishTime.toString()) },
        metadata: { prev_publish_time: Number(m.prevPublishTime.toString()) },
      }],
    };
  }
  throw new Error("Hermes binary has no price message for the feed");
}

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
  const client = new HermesClient(o.hermesUrl ?? "https://hermes.pyth.network", { accessToken: o.apiKey }) as unknown as HermesHistory;
  return {
    async getPriceUpdatesAtTimestamp(ts, ids, options) {
      return bindToBinary(await client.getPriceUpdatesAtTimestamp(ts, ids, { ...options, encoding: "base64", parsed: true }), ids[0]);
    },
  };
}

/**
 * OC-07 / ZKP-05: posts a (historical) update to a fresh receiver account with Full verification and runs the consumer's instructions against
 * that account. The update and VAA accounts are then closed in their own transaction, also when posting or the consumer failed, so their
 * rent always comes back to `payer` (a close of an account that was never created fails alone and is ignored). Anything left over from an
 * interrupted run is closed by `closeLeftoverPythAccounts`.
 */
export function historicalPoster(conn: Connection, payer: Keypair, log: (m: string) => void = () => {}): PostAndRun {
  const receiver = new PythSolanaReceiver({ connection: conn, wallet: new Wallet(payer) as never });
  return async (update, feedHex, consumer) => {
    const builder = receiver.newTransactionBuilder({ closeUpdateAccounts: false });
    await builder.addPostPriceUpdates([update.binary]);
    await builder.addPriceConsumerInstructions(async (getPriceUpdateAccount: (feedId: string) => PublicKey) =>
      (await consumer(getPriceUpdateAccount(feedHex.startsWith("0x") ? feedHex : `0x${feedHex}`))).map((instruction) => ({ instruction, signers: [] })));
    await runThenClose(
      async () => receiver.provider.sendAll(await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: 10_000, tightComputeBudget: true }), { skipPreflight: false, commitment: "confirmed" }),
      [...builder.closeInstructions].map((c) => async () => {
        const b = receiver.newTransactionBuilder({ closeUpdateAccounts: false });
        b.addInstructions([c]);
        await receiver.provider.sendAll(await b.buildVersionedTransactions({ computeUnitPriceMicroLamports: 10_000 }), { skipPreflight: false, commitment: "confirmed" });
      }),
      log,
    );
  };
}

/**
 * Runs `run`, then every close, each on its own, whether `run` succeeded or threw; `run`'s error is rethrown after the closes. A close that
 * fails is logged and left to `closeLeftoverPythAccounts`.
 */
export async function runThenClose(run: () => Promise<unknown>, closes: (() => Promise<unknown>)[], log: (m: string) => void = () => {}): Promise<void> {
  try { await run(); }
  finally {
    for (const close of closes) {
      try { await close(); }
      catch (e) { log(`pyth: close of a posted account did not land (${e instanceof Error ? e.message.split("\n")[0] : "error"}); closeLeftoverPythAccounts recovers it`); }
    }
  }
}

/** PriceUpdateV2: discriminator (8) then write_authority (32). */
const WRITE_AUTHORITY_OFFSET = 8;

/**
 * Recovers the rent of receiver accounts `payer` left open (a close that did not land, an interrupted run): closes its encoded VAA accounts
 * (the SDK's `addClosePreviousEncodedVaasInstructions`) and every PriceUpdateV2 account whose write authority is `payer`. Never touches the
 * sponsored feed accounts (their write authority is the push oracle). Returns how many price update accounts it closed.
 */
export async function closeLeftoverPythAccounts(conn: Connection, payer: Keypair, log: (m: string) => void = () => {}): Promise<number> {
  const receiver = new PythSolanaReceiver({ connection: conn, wallet: new Wallet(payer) as never });
  const vaas = receiver.newTransactionBuilder({ closeUpdateAccounts: false });
  await vaas.addClosePreviousEncodedVaasInstructions();
  const vaaTxs = await vaas.buildVersionedTransactions({ computeUnitPriceMicroLamports: 10_000 });
  if (vaaTxs.length) await receiver.provider.sendAll(vaaTxs, { skipPreflight: false, commitment: "confirmed" });
  const programId = (receiver as unknown as { receiver: { programId: PublicKey } }).receiver.programId;
  const accs = await conn.getProgramAccounts(programId, { filters: [{ memcmp: { offset: WRITE_AUTHORITY_OFFSET, bytes: payer.publicKey.toBase58() } }], dataSlice: { offset: 0, length: 0 } });
  let closed = 0;
  for (const { pubkey } of accs) {
    try {
      const b = receiver.newTransactionBuilder({ closeUpdateAccounts: false });
      b.addInstructions([await receiver.buildClosePriceUpdateInstruction(pubkey)]);
      await receiver.provider.sendAll(await b.buildVersionedTransactions({ computeUnitPriceMicroLamports: 10_000 }), { skipPreflight: false, commitment: "confirmed" });
      closed++;
    } catch (e) { log(`pyth: could not close ${pubkey.toBase58()} (${e instanceof Error ? e.message.split("\n")[0] : "error"})`); }
  }
  if (closed || vaaTxs.length) log(`pyth: closed ${closed} leftover price update account(s) and ${vaaTxs.length} encoded VAA batch(es)`);
  return closed;
}
