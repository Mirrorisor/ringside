/**
 * The watchtower's chain reads (docs/watchtower.md sections 8 to 10): for each covered position, its account, its refresher entry and its
 * market, in batched `getMultipleAccountsInfo` calls. Turns anchor-decoded accounts into the planner's and the upload checks' views.
 * Reads only; nothing here signs.
 */
import { ComputeBudgetProgram, PublicKey, Transaction, type Connection, type Keypair } from "@solana/web3.js";
import { marketView, withPythMarks, type ZkMarketView, type ZkStatus } from "./keeper.js";
import { refreshDelegatedIx, refresherPda, type ZkProgram } from "./program.js";
import { PYTH_MAX_AGE_SECS } from "./pythmark.js";
import type { ChainAccount, ChainState, UploadChain } from "./watchtower-api.js";
import type { RefreshAction, WatchEntry, WatchMarket } from "./watchtower.js";

const n = (x: { toString(): string }): number => Number(x.toString());
const b = (x: { toString(): string }): bigint => BigInt(x.toString());
const statusOf = (s: object): ZkStatus => Object.keys(s)[0].replace(/^./, (c) => c.toUpperCase()) as ZkStatus;
const accountName = (program: ZkProgram, lower: string): string =>
  ((program.idl as any).accounts as { name: string }[]).find((x) => x.name.toLowerCase() === lower)?.name ?? lower;

/** A position as the watchtower reads it, with the two numbers `refresh_delegated` needs to name it. */
export interface WatchedAccount extends ChainAccount {
  accountId: bigint;
  /** The position's memo as stored on chain: what a ladder builder takes the opening from. */
  memo: Uint8Array;
}

/** A market as the watchtower reads it. */
export interface WatchedMarket extends WatchMarket {
  id: number;
  /** The market's mark authority: the watchtower refuses to run with this key (section 10). */
  authority?: PublicKey;
  /** The price source ("authority", "pyth", "perps"): it decides the refresh's compute limit. */
  priceKind?: string;
}

export interface WatchedState extends ChainState {
  account?: WatchedAccount;
  market?: WatchedMarket;
  /** The context slot of the read that returned the account and its entry. */
  slot?: number;
}

/** Anchor-decoded `ZkAccount` -> the views the planner and the upload checks use. */
export function watchedAccount(address: PublicKey, raw: any): WatchedAccount {
  return {
    address, owner: raw.owner, market: raw.market, accountId: b(raw.accountId), status: statusOf(raw.status), seq: b(raw.seq), createdSlot: b(raw.createdSlot),
    proofVersion: n(raw.proofVersion), keysFingerprint: Uint8Array.from(raw.keysFingerprint as number[]), memo: Uint8Array.from(raw.memo as number[]),
    commitment: Uint8Array.from(raw.commitment as number[]), paramsVersion: n(raw.paramsVersion),
    rangeWidthsBps: (raw.rangeWidthsBps as { toString(): string }[]).map(n), lo: b(raw.lo), hi: b(raw.hi), rangeExpiry: n(raw.rangeExpiry),
    outOfRangeSince: n(raw.outOfRangeSince), rangeLifetimeSecs: n(raw.rangeLifetimeSecs), refreshSlackSecs: n(raw.refreshSlackSecs),
    collateral: b(raw.collateral), entryQ64: b(raw.entryQ64), fundingSnapshot: b(raw.fundingSnapshot), maintBps: n(raw.maintBps),
  };
}

/** Anchor-decoded `ZkRefresher` -> the entry the planner checks. */
export function watchedEntry(raw: any): WatchEntry {
  return { refresher: raw.refresher, commitment: Uint8Array.from(raw.commitment as number[]), accountCreatedSlot: b(raw.accountCreatedSlot ?? raw.account_created_slot) };
}

/**
 * The mark a refresh would land at, or undefined when the program would refuse it: an authority mark older than the market's
 * `max_mark_age_slots`, a Pyth price that is missing, refused, published more than 120 s ago or posted more than `max_mark_age_slots` ago,
 * or a perps-priced market (not served, as in the keeper).
 */
export function usableMark(v: ZkMarketView, slot: number, now: number): bigint | undefined {
  const mark = v.markQ64 ?? 0n;
  if (mark <= 0n) return undefined;
  if (v.priceSource?.kind === "pyth") {
    if (v.pythStatus !== "ok" || v.markTs === undefined || now - v.markTs > PYTH_MAX_AGE_SECS) return undefined;
  }
  if (v.priceSource?.kind === "perps") return undefined;
  const at = v.markSlot ?? 0;
  if (at > slot || slot - at > v.maxMarkAgeSlots) return undefined;
  return mark;
}

/** Anchor-decoded `ZkMarket` plus its view (Pyth mark filled in) -> the planner's market. */
export function watchedMarket(address: PublicKey, raw: any, view: ZkMarketView, slot: number, now: number, priceAccounts?: PublicKey[]): WatchedMarket {
  return {
    address, id: view.id, mark: usableMark(view, slot, now), ratePerHour: b(raw.ratePerHour), maxRatePerHour: b(raw.maxRatePerHour),
    fundingIndex: b(raw.fundingIndex), lastFundingTs: n(raw.lastFundingTs), priceAccounts, authority: view.authority, priceKind: view.priceSource?.kind,
  };
}

const BATCH = 100;
type Conn = Pick<Connection, "getMultipleAccountsInfo" | "getSlot" | "getBlockTime"> & Partial<Pick<Connection, "getMultipleAccountsInfoAndContext">>;

/** The accounts at `keys`, and the oldest context slot among the batches when the connection reports it. */
async function infos(conn: Conn, keys: PublicKey[]) {
  const out: ({ owner: PublicKey; data: Uint8Array } | null)[] = [];
  let slot: number | undefined;
  for (let i = 0; i < keys.length; i += BATCH) {
    const batch = keys.slice(i, i + BATCH);
    if (conn.getMultipleAccountsInfoAndContext) {
      const r = await conn.getMultipleAccountsInfoAndContext(batch, "confirmed");
      slot = Math.min(slot ?? r.context.slot, r.context.slot);
      out.push(...r.value);
    } else out.push(...(await conn.getMultipleAccountsInfo(batch, "confirmed")));
  }
  return Object.assign(out, { slot });
}

/**
 * Reads every position in `wanted` (account and market keys), its refresher entry and its market, plus the slot and time read after
 * them (so a fresh mark is never "from the future"). Positions whose account or entry is missing come back without them.
 */
export async function readWatched(conn: Conn, program: ZkProgram, wanted: readonly { account: PublicKey; market: PublicKey }[]): Promise<{ slot: number; now: number; states: Map<string, WatchedState> }> {
  const pid = program.programId;
  const coder = program.coder.accounts as any;
  const marketKeys = [...new Map(wanted.map((w) => [w.market.toBase58(), w.market])).values()];
  const [acctInfos, entryInfos, marketInfos] = await Promise.all([
    infos(conn, wanted.map((w) => w.account)),
    infos(conn, wanted.map((w) => refresherPda(pid, w.account))),
    infos(conn, marketKeys),
  ]);
  const rawMarkets = new Map<string, { raw: any; view: ZkMarketView }>();
  marketKeys.forEach((k, i) => {
    const info = marketInfos[i];
    if (!info || !info.owner.equals(pid)) return;
    try {
      const raw = coder.decode(accountName(program, "zkmarket"), info.data);
      rawMarkets.set(k.toBase58(), { raw, view: marketView(raw) });
    } catch { /* not a market */ }
  });
  // Pyth marks come from each market's feed account.
  const byId = new Map([...rawMarkets.values()].map((m) => [m.view.id, m.view]));
  const feeds = [...new Set([...byId.values()].flatMap((v) => (v.priceSource?.kind === "pyth" ? [v.priceSource.account.toBase58()] : [])))];
  const feedInfos = feeds.length ? await infos(conn, feeds.map((k) => new PublicKey(k))) : [];
  const withMarks = withPythMarks(byId, new Map(feeds.map((k, i) => [k, feedInfos[i]])));
  const slot = await conn.getSlot("confirmed");
  const now = (await conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);

  const markets = new Map<string, WatchedMarket>();
  for (const [key, m] of rawMarkets) {
    const view = withMarks.get(m.view.id) ?? m.view;
    const price = view.priceSource?.kind === "pyth" ? [view.priceSource.account] : undefined;
    markets.set(key, watchedMarket(new PublicKey(key), m.raw, view, slot, now, price));
  }
  const states = new Map<string, WatchedState>();
  wanted.forEach((w, i) => {
    const s: WatchedState = { entry: null, market: markets.get(w.market.toBase58()) };
    if (acctInfos.slot !== undefined && entryInfos.slot !== undefined) s.slot = Math.min(acctInfos.slot, entryInfos.slot);
    const ai = acctInfos[i];
    if (ai && ai.owner.equals(pid)) {
      try { s.account = watchedAccount(w.account, coder.decode(accountName(program, "zkaccount"), ai.data)); } catch { /* not an account */ }
    }
    const ei = entryInfos[i];
    if (ei && ei.owner.equals(pid)) {
      try { s.entry = watchedEntry(coder.decode(accountName(program, "zkrefresher"), ei.data)); } catch { /* not an entry */ }
    }
    states.set(w.account.toBase58(), s);
  });
  return { slot, now, states };
}

/** The upload checks' chain: one position at a time, read fresh. */
export function uploadChain(conn: Conn, program: ZkProgram): UploadChain {
  return {
    async load(account, market) {
      const { states } = await readWatched(conn, program, [{ account, market }]);
      return states.get(account.toBase58()) ?? { entry: null };
    },
  };
}

/** The `refresh_delegated` instructions for one planned refresh; throws when the pass's read lacks what names the position. */
export async function refreshInstructions(program: ZkProgram, refresher: PublicKey, a: RefreshAction, s: WatchedState) {
  if (!s.account || !s.market) throw new Error("position or market not read");
  if (!s.account.address.equals(a.account)) throw new Error("read is for another account");
  return refreshDelegatedIx(program, {
    marketId: s.market.id, owner: s.account.owner, accountId: s.account.accountId, refresher,
    lo: a.lo, hi: a.hi, iProof: a.iProof, proof: a.proof, remaining: a.remaining, priceKind: s.market.priceKind,
  });
}

/** Micro-lamports per compute unit: the default, and the most the setting may ask for (400,000 units at the cap is 0.0004 SOL). */
export const DEFAULT_PRIORITY_FEE = 10_000;
export const MAX_PRIORITY_FEE = 1_000_000;
/** The compute unit price from the setting's text: unset is the default, more than the cap is the cap. */
export function computeUnitPrice(setting: string | undefined): number {
  const raw = setting?.trim();
  if (!raw) return DEFAULT_PRIORITY_FEE;
  if (!/^[0-9]{1,15}$/.test(raw)) throw new Error("bad ZK_WATCHTOWER_PRIORITY_FEE (micro-lamports per compute unit)");
  return Math.min(Number(raw), MAX_PRIORITY_FEE);
}

/** How long one send waits for confirmation (ms) before the next pass's read is left to say whether it landed. */
export const CONFIRM_MS = 5_000;
/** A transaction that was sent and not confirmed in time. It may still land. */
export class Unconfirmed extends Error {
  constructor(message: string, readonly signature?: string) { super(message); }
}

const errorName = (program: { idl?: unknown }, err: unknown): string => {
  const code = /"Custom":\s*(\d+)/.exec(JSON.stringify(err))?.[1];
  const known = ((program.idl as { errors?: { name: string; code: number }[] } | undefined)?.errors ?? []).find((x) => String(x.code) === code);
  return known ? `Error Code: ${known.name}` : JSON.stringify(err);
};

/** Waits up to `ms` for `signature`: resolves with it once confirmed, throws the program's error, or `Unconfirmed`. */
export async function confirmFor(conn: Pick<Connection, "getSignatureStatuses">, signature: string, program: { idl?: unknown }, ms = CONFIRM_MS): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    const status = (await conn.getSignatureStatuses([signature])).value[0];
    if (status?.err) throw new Error(`transaction failed: ${errorName(program, status.err)}`);
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return signature;
    if (Date.now() >= end) throw new Unconfirmed("not confirmed in time", signature);
    await new Promise((r) => setTimeout(r, Math.min(400, ms)));
  }
}

/** Sends one planned refresh, signed only by the watchtower key the position delegated to, and waits a few seconds for it to confirm. */
export function refreshSender(conn: Connection, program: ZkProgram, signers: Keypair | readonly Keypair[], o: { priorityFee?: number; confirmMs?: number } = {}) {
  const byKey = new Map((Array.isArray(signers) ? signers : [signers as Keypair]).map((k) => [k.publicKey.toBase58(), k]));
  return async (a: RefreshAction, s: WatchedState): Promise<string> => {
    const signer = byKey.get(a.refresher.toBase58());
    if (!signer) throw new Error("no keypair for the position's watchtower key");
    const tx = new Transaction();
    const price = o.priorityFee ?? DEFAULT_PRIORITY_FEE;
    if (price > 0) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }));
    tx.add(...(await refreshInstructions(program, signer.publicKey, a, s)));
    tx.feePayer = signer.publicKey;
    tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
    tx.sign(signer);
    const signature = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
    return confirmFor(conn, signature, program, o.confirmMs);
  };
}

/** Markets among `states` whose mark authority is `key`. The watchtower must not hold a market authority key (section 10). */
export function authorityClash(states: Iterable<WatchedState>, key: PublicKey): PublicKey[] {
  const out = new Map<string, PublicKey>();
  for (const s of states) if (s.market?.authority?.equals(key)) out.set(s.market.address.toBase58(), s.market.address);
  return [...out.values()];
}
