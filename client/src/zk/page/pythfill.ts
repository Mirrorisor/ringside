/**
 * The /private page filling its owner's own pending open or close on a Pyth-priced market. Same fill-target rule as the keeper
 * (filltarget.ts), with Hermes reached through this site's /hermes proxy. The wallet pays; each transaction is simulated, checked
 * (pythcheck.ts) and only then signed; the two accounts the post creates are closed afterwards, also when something failed. No DOM here.
 */
import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction, TransactionInstruction, type Signer } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { parseAccumulatorUpdateData } from "@pythnetwork/price-service-sdk";
import { pythTarget, pythUsableQ64, type HermesHistory } from "../filltarget.js";
import { bindToBinary } from "../pythbind.js";
import { PYTH_RECEIVER } from "../pythmark.js";
import { ZK_FILL_CU_LIMITS } from "../program.js";
import { checkPythClose, checkPythTransactions, PythFillStopped, WORMHOLE_ID, type PythPlan } from "./pythcheck.js";
import { closeLive, CU_PRICE, forgetLeftover, rememberLeftover, submitChecked, updateLeftover, type FillChain, type LeftoverStore } from "./pythleftovers.js";
import { COPY } from "./copy.js";

export { checkPythClose, checkPythTransactions, PythFillStopped, WORMHOLE_ID, type FillChain };

/**
 * Compute limit of one of the fill's transactions, from what it holds. The receiver SDK's own figure for Wormhole's signature check does not
 * depend on how many signatures the VAA carries, and each one costs a secp256k1 recovery (25,000 units), so the limit is set here: that per
 * signature of this VAA, room for the check itself, for the small Wormhole steps and for the receiver's post, and the measured fill.
 */
const SIGNATURE_CU = 25_000, VERIFY_BASE_CU = 40_000, POST_CU = 60_000, SMALL_STEP_CU = 5_000;
const VERIFY_DISC = Buffer.from(sha256(new TextEncoder().encode("global:verify_encoded_vaa_v1")).subarray(0, 8));
function cuLimit(tx: Transaction, signatures: number, fillCu: number, zkProgramId: PublicKey): number {
  let units = 0;
  for (const ix of tx.instructions) {
    if (ix.programId.equals(zkProgramId)) units += fillCu;
    else if (ix.programId.equals(PYTH_RECEIVER)) units += POST_CU;
    else if (ix.programId.equals(WORMHOLE_ID) && Buffer.from(ix.data).subarray(0, 8).equals(VERIFY_DISC)) units += VERIFY_BASE_CU + SIGNATURE_CU * signatures;
    else if (ix.programId.equals(WORMHOLE_ID) || ix.programId.equals(SystemProgram.programId)) units += SMALL_STEP_CU;
  }
  return Math.min(units + SMALL_STEP_CU, 1_400_000);
}
const isCuLimit = (ix: TransactionInstruction): boolean => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 2;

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
  /** Throws once the wallet is no longer the one this fill is for: asked before every prompt and again before every send. */
  still?: () => void;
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
  const fillCu = ZK_FILL_CU_LIMITS[o.kind === "open" ? "fillOpen" : "fillClose"];
  let priceUpdate: PublicKey | null = null, fill: TransactionInstruction | null = null;
  await builder.addPriceConsumerInstructions(async (account) => {
    priceUpdate = account(`0x${o.feedHex.replace(/^0x/, "")}`);
    const ix = await o.consumer(priceUpdate);
    fill = new TransactionInstruction({ programId: ix.programId, keys: ix.keys.map((k) => ({ ...k })), data: Buffer.from(ix.data) });
    return [{ instruction: ix, signers: [], computeUnits: fillCu }];
  });
  const built = builder.buildLegacyTransactions({ computeUnitPriceMicroLamports: CU_PRICE, tightComputeBudget: true });
  const fresh = built.flatMap((b) => b.signers).map((s) => s.publicKey);
  const encodedVaa = fresh.find((k) => !k.equals(priceUpdate!));
  if (!encodedVaa || fresh.length !== 2) throw new PythFillStopped(COPY.pythKeeperWillFill);
  const plan: PythPlan = {
    wallet: o.wallet, encodedVaa, priceUpdate: priceUpdate!, vaa: acc.vaa, message: acc.updates[0].message, proof: acc.updates[0].proof,
    fill: fill!, kind: o.kind, zkProgramId: o.zkProgramId,
  };
  const signatures = acc.vaa[5]; // the VAA header: version, guardian set index, signature count
  for (const b of built) {
    b.tx.instructions = b.tx.instructions.map((ix) => (isCuLimit(ix) ? ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit(b.tx, signatures, fillCu, o.zkProgramId) }) : ix));
    b.tx.feePayer = o.wallet;
    b.tx.recentBlockhash = "11111111111111111111111111111111";
  }
  checkPythTransactions(built.map((b) => b.tx), plan); // all of it, before the first wallet prompt

  const left = { wallet: o.wallet.toBase58(), encodedVaa: encodedVaa.toBase58(), priceUpdate: priceUpdate!.toBase58(), at: Date.now() };
  if (o.store) rememberLeftover(o.store, left);

  let closed = false, sent = false, slot: number | undefined;
  const seen = (at: number) => { slot = at; if (o.store) updateLeftover(o.store, left.encodedVaa, { slot: at }); };
  try {
    for (let i = 0; i < built.length; i++) {
      // Checked as a whole set each time, with the transaction about to be signed or sent in its place.
      const check = (tx: Transaction) => checkPythTransactions(built.map((b, j) => (j === i ? tx : b.tx)), plan);
      seen(await submitChecked(o, built[i].tx, built[i].signers, check, () => { sent = true; }));
    }
  } finally {
    try {
      const done = await closeLive(o, encodedVaa, priceUpdate!, slot);
      if (done) {
        seen(done.slot);
        if (done.both && o.store) updateLeftover(o.store, left.encodedVaa, { closed: true });
        closed = !(await o.chain.exists([encodedVaa, priceUpdate!], { minSlot: done.slot })).some(Boolean);
      }
    } catch { /* still there, or unknown: the entry stays for the next visit */ }
    // Nothing was sent, so nothing can exist or land. Otherwise the entry goes only once a finalized read shows both gone (liveLeftovers).
    if (!sent && o.store) forgetLeftover(o.store, left.encodedVaa);
  }
  return { closed };
}
