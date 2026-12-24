/**
 * The two temporary accounts a Pyth self-fill creates (the price proof buffer and the posted price) hold the wallet's rent until they are closed.
 * Their public addresses are kept in the browser's storage from before the first prompt until both are gone, so that a closed tab or a
 * late-landing transaction can be cleaned up on the next visit. Closing needs only the wallet's signature, and goes through the same
 * simulate-check-sign path, which allows nothing but closing these two back to the wallet. No DOM here.
 */
import { ComputeBudgetProgram, PublicKey, Transaction, TransactionInstruction, type Signer } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { PYTH_RECEIVER } from "../pythmark.js";
import { checkPythClose, PythFillStopped, WORMHOLE_ID } from "./pythcheck.js";
import { COPY } from "./copy.js";

export const CU_PRICE = 10_000;
const KEY = "ringside:pyth-leftovers";
const MAX_ENTRIES = 20;
/** Past this age no transaction of the attempt can still land, so an entry whose accounts are not there is finished with. */
export const LEFTOVER_SETTLE_MS = 5 * 60_000;

export interface FillChain {
  latestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  simulate(tx: Transaction): Promise<{ err: unknown; logs?: string[] | null }>;
  /** Sends and waits for confirmation; throws if the transaction failed. */
  send(signed: Uint8Array, blockhash: { blockhash: string; lastValidBlockHeight: number }): Promise<void>;
  exists(keys: PublicKey[]): Promise<boolean[]>;
}

/** `window.localStorage`, or anything like it. */
export interface LeftoverStore { getItem(key: string): string | null; setItem(key: string, value: string): void }
export interface Leftover { wallet: string; encodedVaa: string; priceUpdate: string; at: number }

const isKey = (s: unknown): boolean => { try { return typeof s === "string" && new PublicKey(s).toBase58() === s; } catch { return false; } };

function readAll(store: LeftoverStore): Leftover[] {
  try {
    const raw: unknown = JSON.parse(store.getItem(KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((e): e is Leftover => !!e && isKey(e.wallet) && isKey(e.encodedVaa) && isKey(e.priceUpdate) && typeof e.at === "number") : [];
  } catch { return []; }
}
/** Storage that is full or blocked only loses the reminder: it never stops a fill. */
function writeAll(store: LeftoverStore, all: Leftover[]): void {
  try { store.setItem(KEY, JSON.stringify(all.slice(-MAX_ENTRIES))); } catch { /* see above */ }
}
export const rememberLeftover = (store: LeftoverStore, l: Leftover): void => writeAll(store, [...readAll(store), l]);
export const forgetLeftover = (store: LeftoverStore, encodedVaa: string): void => writeAll(store, readAll(store).filter((e) => e.encodedVaa !== encodedVaa));
export const leftoversFor = (store: LeftoverStore, wallet: PublicKey): Leftover[] => readAll(store).filter((e) => e.wallet === wallet.toBase58());

/** Closes whichever of the two is `live`; the rent goes to `wallet`. The same instructions the receiver SDK builds. */
export function closeInstructions(wallet: PublicKey, encodedVaa: PublicKey, priceUpdate: PublicKey, live: boolean[]): TransactionInstruction[] {
  const ix = (programId: PublicKey, name: string, account: PublicKey) => new TransactionInstruction({
    programId,
    keys: [{ pubkey: wallet, isSigner: true, isWritable: true }, { pubkey: account, isSigner: false, isWritable: true }],
    data: Buffer.from(sha256(new TextEncoder().encode(`global:${name}`)).subarray(0, 8)),
  });
  return [...(live[0] ? [ix(WORMHOLE_ID, "close_encoded_vaa", encodedVaa)] : []), ...(live[1] ? [ix(PYTH_RECEIVER, "reclaim_rent", priceUpdate)] : [])];
}

/** Who is filling or closing. `still` throws once that wallet is no longer the connected one. */
export interface FillWallet { chain: FillChain; wallet: PublicKey; sign(tx: Transaction): Promise<Transaction>; still?: () => void }

/**
 * Simulate, check, let the wallet sign, add the fresh accounts' signatures, send. `still` is asked right before the wallet and again before the
 * send; `sending` is told right before the send.
 */
export async function submitChecked(
  o: FillWallet,
  tx: Transaction, signers: Signer[], check: (tx: Transaction) => void, sending: () => void = () => {},
): Promise<void> {
  const bh = await o.chain.latestBlockhash();
  tx.feePayer = o.wallet;
  tx.recentBlockhash = bh.blockhash;
  const sim = await o.chain.simulate(tx);
  if (sim.err) throw new PythFillStopped(COPY.pythCheckFailed);
  check(tx);
  o.still?.();
  const signed = await o.sign(tx);
  if (signers.length) signed.partialSign(...signers);
  const bytes = signed.serialize();
  o.still?.();
  sending();
  await o.chain.send(bytes, bh);
}

/** Closes whichever of the two accounts exists, in one transaction. Throws if it could not be sent. */
export async function closeLive(
  o: FillWallet, encodedVaa: PublicKey, priceUpdate: PublicKey,
): Promise<void> {
  const closes = closeInstructions(o.wallet, encodedVaa, priceUpdate, await o.chain.exists([encodedVaa, priceUpdate]));
  if (!closes.length) return;
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CU_PRICE }), ...closes);
  await submitChecked(o, tx, [], (x) => checkPythClose(x, { wallet: o.wallet, encodedVaa, priceUpdate }));
}

/** This wallet's entries whose accounts are on chain now. Entries with none, old enough that none can still appear, are dropped. */
export async function liveLeftovers(o: { store: LeftoverStore; wallet: PublicKey; chain: Pick<FillChain, "exists">; now?: () => number }): Promise<Leftover[]> {
  const out: Leftover[] = [];
  for (const e of leftoversFor(o.store, o.wallet)) {
    const live = await o.chain.exists([new PublicKey(e.encodedVaa), new PublicKey(e.priceUpdate)]);
    if (live.some(Boolean)) out.push(e);
    else if ((o.now ?? Date.now)() - e.at > LEFTOVER_SETTLE_MS) forgetLeftover(o.store, e.encodedVaa);
  }
  return out;
}

/** Closes this wallet's leftovers, one prompt each. Returns how many are still there. */
export async function recoverLeftovers(o: FillWallet & { store: LeftoverStore; now?: () => number }): Promise<number> {
  for (const e of await liveLeftovers(o)) {
    const encodedVaa = new PublicKey(e.encodedVaa), priceUpdate = new PublicKey(e.priceUpdate);
    await closeLive(o, encodedVaa, priceUpdate);
    if (!(await o.chain.exists([encodedVaa, priceUpdate])).some(Boolean)) forgetLeftover(o.store, e.encodedVaa);
  }
  return (await liveLeftovers(o)).length;
}
