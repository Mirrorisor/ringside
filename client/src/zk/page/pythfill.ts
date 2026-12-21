/**
 * The /private page filling its owner's own pending open or close on a Pyth-priced market. Same fill-target rule as the keeper
 * (filltarget.ts), with Hermes reached through this site's /hermes proxy. The wallet pays; each transaction is simulated, checked
 * (pythcheck.ts) and only then signed; the two accounts the post creates are closed afterwards, also when something failed. No DOM here.
 */
import { PublicKey, Transaction, TransactionInstruction, type Signer } from "@solana/web3.js";
import { parseAccumulatorUpdateData } from "@pythnetwork/price-service-sdk";
import { pythTarget, pythUsableQ64, type HermesHistory } from "../filltarget.js";
import { bindToBinary } from "../pythbind.js";
import { checkPythClose, checkPythTransactions, PythFillStopped, WORMHOLE_ID, type PythPlan } from "./pythcheck.js";
import { closeLive, CU_PRICE, forgetLeftover, rememberLeftover, submitChecked, type FillChain, type LeftoverStore } from "./pythleftovers.js";
import { COPY } from "./copy.js";

export { checkPythClose, checkPythTransactions, PythFillStopped, WORMHOLE_ID, type FillChain };

const FILL_CU = 200_000;

/** Hermes' price history through the proxy at `base` (e.g. `https://site/hermes`). The reply is bound to its signed binary, as the keeper's is. */
export function proxyHermes(base: string, fetchFn: typeof fetch = (...a) => fetch(...a)): HermesHistory {
  return {
    async getPriceUpdatesAtTimestamp(ts, ids) {
      const q = new URLSearchParams();
      for (const id of ids) q.append("ids[]", id);
      q.append("encoding", "base64");
      q.append("parsed", "true");
      const r = await fetchFn(`${base}/v2/updates/price/${ts}?${q}`, { signal: AbortSignal.timeout(8_000) });
      if (!r.ok) throw new Error(`price history unavailable (${r.status})`);
      return bindToBinary(await r.json(), ids[0]);
    },
  };
}

/** The part of `PythSolanaReceiver` used here (the SDK the keeper posts with). */
export interface ReceiverLike {
  newTransactionBuilder(config: { closeUpdateAccounts: boolean }): {
    addPostPriceUpdates(updates: string[]): Promise<void>;
    addPriceConsumerInstructions(get: (priceUpdateAccount: (feedId: string) => PublicKey) => Promise<{ instruction: TransactionInstruction; signers: Signer[]; computeUnits?: number }[]>): Promise<void>;
    buildLegacyTransactions(o: { computeUnitPriceMicroLamports: number; tightComputeBudget: boolean }): { tx: Transaction; signers: Signer[] }[];
  };
}

export interface PythSelfFill {
  kind: "open" | "close";
  hermes: HermesHistory;
  feedHex: string;
  /** filltarget.ts `requestTime` of the account. */
  tReq: number;
  receiver: ReceiverLike;
  chain: FillChain;
  wallet: PublicKey;
  sign(tx: Transaction): Promise<Transaction>;
  zkProgramId: PublicKey;
  /** The fill instruction reading the posted price account. */
  consumer(priceUpdate: PublicKey): Promise<TransactionInstruction>;
  sleep?: (ms: number) => Promise<void>;
  /** Where the temporary accounts are noted until they are closed (pythleftovers.ts). */
  store?: LeftoverStore;
}

/**
 * Fills the request, or throws PythFillStopped with what to tell the user. `closed` is false when the fill went through but the posted
 * accounts, and so their rent, are still there.
 */
export async function pythSelfFill(o: PythSelfFill): Promise<{ closed: boolean }> {
  const t = await pythTarget(o.hermes, o.feedHex, o.tReq, 3, { sleep: o.sleep });
  if (t.kind === "wait") throw new PythFillStopped(COPY.selfFillNotYet);
  if (t.kind !== "update") throw new PythFillStopped(COPY.pythKeeperWillFill);
  // An unusable price cannot fill a close (the program would reopen or hold it): the keeper's close logic decides that case.
  if (o.kind === "close" && pythUsableQ64(t.update.info) === null) throw new PythFillStopped(COPY.pythKeeperWillFill);
  const acc = parseAccumulatorUpdateData(Buffer.from(t.update.binary, "base64"));
  if (acc.updates.length !== 1) throw new PythFillStopped(COPY.pythKeeperWillFill);

  const builder = o.receiver.newTransactionBuilder({ closeUpdateAccounts: false });
  await builder.addPostPriceUpdates([t.update.binary]);
  let priceUpdate: PublicKey | null = null, fill: TransactionInstruction | null = null;
  await builder.addPriceConsumerInstructions(async (account) => {
    priceUpdate = account(`0x${o.feedHex.replace(/^0x/, "")}`);
    const ix = await o.consumer(priceUpdate);
    fill = new TransactionInstruction({ programId: ix.programId, keys: ix.keys.map((k) => ({ ...k })), data: Buffer.from(ix.data) });
    return [{ instruction: ix, signers: [], computeUnits: FILL_CU }];
  });
  const built = builder.buildLegacyTransactions({ computeUnitPriceMicroLamports: CU_PRICE, tightComputeBudget: true });
  const fresh = built.flatMap((b) => b.signers).map((s) => s.publicKey);
  const encodedVaa = fresh.find((k) => !k.equals(priceUpdate!));
  if (!encodedVaa || fresh.length !== 2) throw new PythFillStopped(COPY.pythKeeperWillFill);
  const plan: PythPlan = {
    wallet: o.wallet, encodedVaa, priceUpdate: priceUpdate!, vaa: acc.vaa, message: acc.updates[0].message, proof: acc.updates[0].proof,
    fill: fill!, kind: o.kind, zkProgramId: o.zkProgramId,
  };
  for (const b of built) { b.tx.feePayer = o.wallet; b.tx.recentBlockhash = "11111111111111111111111111111111"; }
  checkPythTransactions(built.map((b) => b.tx), plan); // all of it, before the first wallet prompt

  const left = { wallet: o.wallet.toBase58(), encodedVaa: encodedVaa.toBase58(), priceUpdate: priceUpdate!.toBase58(), at: Date.now() };
  if (o.store) rememberLeftover(o.store, left);

  let closed = false, unsure = false;
  try {
    for (let i = 0; i < built.length; i++) {
      // Checked as a whole set each time, with the bytes about to be signed in their place.
      let sending = false;
      try { await submitChecked(o, built[i].tx, built[i].signers, () => checkPythTransactions(built.map((b) => b.tx), plan), () => { sending = true; }); }
      catch (e) { unsure = sending; throw e; } // a send that failed may still land
    }
  } finally {
    try {
      await closeLive(o, encodedVaa, priceUpdate!);
      closed = !(await o.chain.exists([encodedVaa, priceUpdate!])).some(Boolean);
    } catch { /* still there, or unknown: the entry stays for the next visit */ }
    if (closed && !unsure && o.store) forgetLeftover(o.store, left.encodedVaa);
  }
  return { closed };
}
