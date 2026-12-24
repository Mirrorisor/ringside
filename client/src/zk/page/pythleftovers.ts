/**
 * The two temporary accounts a Pyth self-fill creates (the price proof buffer and the posted price) hold the wallet's rent until they are closed.
 * Their public addresses are kept in the browser's storage from before the first prompt until both are gone, so that a closed tab or a
 * late-landing transaction can be cleaned up on the next visit. An entry is forgotten only once a finalized read, no older than the last
 * transaction seen confirmed for it, shows both gone (and, unless a close of both was confirmed, nothing of the attempt can still land).
 * Closing needs only the wallet's signature, and goes through the same simulate-check-sign path, which allows nothing but closing these two
 * back to the wallet. No DOM here.
 */
import { ComputeBudgetProgram, PublicKey, Transaction, TransactionInstruction, VersionedTransaction, type Connection, type Signer } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { PYTH_RECEIVER } from "../pythmark.js";
import { checkPythClose, PythFillStopped, WORMHOLE_ID } from "./pythcheck.js";
import { COPY } from "./copy.js";

export const CU_PRICE = 10_000;
const KEY = "ringside:pyth-leftovers";
const MAX_ENTRIES = 20;
/** Past this age no transaction of the attempt can still land, so an entry whose accounts are not there is finished with. */
export const LEFTOVER_SETTLE_MS = 5 * 60_000;

/** Which state a read is of. `minSlot`: the node must have reached it, so an answer from before a confirmed transaction is not accepted. */
export interface ReadAt { commitment?: "confirmed" | "finalized"; minSlot?: number }

export interface FillChain {
  latestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  simulate(tx: Transaction): Promise<{ err: unknown; logs?: string[] | null }>;
  /** Sends, waits for confirmation and returns the slot it was seen confirmed in; throws if the transaction failed. */
  send(signed: Uint8Array, blockhash: { blockhash: string; lastValidBlockHeight: number }): Promise<number>;
  /** Which of these are temporary accounts still on chain: owned by Wormhole or the Pyth receiver (lamports sent to an address are not one). */
  exists(keys: PublicKey[], at?: ReadAt): Promise<boolean[]>;
}

/** A node slightly behind the confirmed slot is asked again this many times. */
const READ_TRIES = 4;

/** The chain the page fills on. */
export function rpcFillChain(
  conn: Pick<Connection, "getLatestBlockhash" | "simulateTransaction" | "sendRawTransaction" | "confirmTransaction" | "getMultipleAccountsInfo">,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): FillChain {
  return {
    latestBlockhash: () => conn.getLatestBlockhash("confirmed"),
    simulate: async (tx) => (await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, commitment: "confirmed" })).value,
    send: async (bytes, bh) => {
      const signature = await conn.sendRawTransaction(bytes, { skipPreflight: false });
      const res = await conn.confirmTransaction({ signature, ...bh }, "confirmed");
      if (res.value.err) throw new Error("The transaction failed on chain.");
      return res.context.slot;
    },
    exists: async (keys, at = {}) => {
      const config = { commitment: at.commitment ?? "confirmed", ...(at.minSlot === undefined ? {} : { minContextSlot: at.minSlot }) };
      for (let i = 1; ; i++) {
        try {
          return (await conn.getMultipleAccountsInfo(keys, config)).map((a) => a !== null && (a.owner.equals(WORMHOLE_ID) || a.owner.equals(PYTH_RECEIVER)));
        } catch (e) {
          if (at.minSlot === undefined || i >= READ_TRIES) throw e;
          await sleep(500);
        }
      }
    },
  };
}

/** `window.localStorage`, or anything like it. */
export interface LeftoverStore { getItem(key: string): string | null; setItem(key: string, value: string): void }
/** `slot`: the latest slot a transaction of the attempt was seen confirmed in. `closed`: one confirmed transaction closed both. */
export interface Leftover { wallet: string; encodedVaa: string; priceUpdate: string; at: number; slot?: number; closed?: boolean }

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
export const updateLeftover = (store: LeftoverStore, encodedVaa: string, patch: Pick<Leftover, "slot" | "closed">): void =>
  writeAll(store, readAll(store).map((e) => (e.encodedVaa === encodedVaa ? { ...e, ...patch } : e)));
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
 * Simulate, check, let the wallet sign, check what it returned, add the fresh accounts' signatures, send; returns the confirmed slot. `still`
 * is asked right before the wallet and again before the send; `sending` is told right before the send.
 */
export async function submitChecked(
  o: FillWallet, tx: Transaction, signers: Signer[], check: (tx: Transaction) => void, sending: () => void = () => {},
): Promise<number> {
  const bh = await o.chain.latestBlockhash();
  tx.feePayer = o.wallet;
  tx.recentBlockhash = bh.blockhash;
  const sim = await o.chain.simulate(tx);
  if (sim.err) throw new PythFillStopped(COPY.pythCheckFailed);
  check(tx);
  o.still?.();
  const signed = await o.sign(tx);
  check(signed); // the page's own keys sign, and the page sends, only what it would have asked for
  if (signers.length) signed.partialSign(...signers);
  const bytes = signed.serialize();
  o.still?.();
  sending();
  return o.chain.send(bytes, bh);
}

/**
 * Closes whichever of the two accounts exists, in one transaction. Null when there was nothing to close; otherwise the confirmed slot, and
 * whether both were closed by it. Throws if it could not be read or sent.
 */
export async function closeLive(
  o: FillWallet, encodedVaa: PublicKey, priceUpdate: PublicKey, minSlot?: number,
): Promise<{ slot: number; both: boolean } | null> {
  const live = await o.chain.exists([encodedVaa, priceUpdate], { minSlot });
  const closes = closeInstructions(o.wallet, encodedVaa, priceUpdate, live);
  if (!closes.length) return null;
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CU_PRICE }), ...closes);
  const slot = await submitChecked(o, tx, [], (x) => checkPythClose(x, { wallet: o.wallet, encodedVaa, priceUpdate }));
  return { slot, both: closes.length === 2 };
}

const keysOf = (e: Leftover): [PublicKey, PublicKey] => [new PublicKey(e.encodedVaa), new PublicKey(e.priceUpdate)];

/** This wallet's entries whose accounts are on chain now; finished ones are dropped (see the file's head). One unreadable entry stops nothing. */
export async function liveLeftovers(o: { store: LeftoverStore; wallet: PublicKey; chain: Pick<FillChain, "exists">; now?: () => number }): Promise<Leftover[]> {
  const out: Leftover[] = [];
  for (const e of leftoversFor(o.store, o.wallet)) {
    try {
      if ((await o.chain.exists(keysOf(e), { commitment: "confirmed", minSlot: e.slot })).some(Boolean)) { out.push(e); continue; }
      if (!e.closed && (o.now ?? Date.now)() - e.at <= LEFTOVER_SETTLE_MS) continue;
      if (!(await o.chain.exists(keysOf(e), { commitment: "finalized", minSlot: e.slot })).some(Boolean)) forgetLeftover(o.store, e.encodedVaa);
    } catch { /* the node could not answer: the entry stays */ }
  }
  return out;
}

/**
 * Closes this wallet's leftovers, one prompt each; one that cannot be read or closed does not stop the rest. A declined prompt or a changed
 * wallet does. Returns how many are not recovered.
 */
export async function recoverLeftovers(o: FillWallet & { store: LeftoverStore; now?: () => number }): Promise<number> {
  let declined: { error: unknown } | null = null;
  const w: FillWallet = { ...o, sign: async (tx) => { try { return await o.sign(tx); } catch (error) { declined = { error }; throw error; } } };
  let stuck = 0;
  for (const e of leftoversFor(o.store, o.wallet)) {
    try {
      const done = await closeLive(w, ...keysOf(e), e.slot);
      const slot = done?.slot ?? e.slot;
      if (done) updateLeftover(o.store, e.encodedVaa, { slot, closed: done.both || e.closed });
      if ((await o.chain.exists(keysOf(e), { minSlot: slot })).some(Boolean)) stuck++;
    } catch (error) {
      o.still?.();
      if (declined) throw error;
      stuck++;
    }
  }
  await liveLeftovers(o);
  return stuck;
}
