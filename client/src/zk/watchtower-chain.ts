/**
 * The watchtower's chain reads (docs/watchtower.md sections 8 to 10): for each covered position, its account, its refresher entry and its
 * market, in batched `getMultipleAccountsInfo` calls. Turns anchor-decoded accounts into the planner's and the upload checks' views.
 * Reads only; nothing here signs.
 */
import { PublicKey, Transaction, sendAndConfirmTransaction, type Connection, type Keypair } from "@solana/web3.js";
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
}

export interface WatchedState extends ChainState {
  account?: WatchedAccount;
  market?: WatchedMarket;
}

/** Anchor-decoded `ZkAccount` -> the views the planner and the upload checks use. */
export function watchedAccount(address: PublicKey, raw: any): WatchedAccount {
  return {
    address, owner: raw.owner, market: raw.market, accountId: b(raw.accountId), status: statusOf(raw.status), seq: b(raw.seq),
    proofVersion: n(raw.proofVersion), keysFingerprint: Uint8Array.from(raw.keysFingerprint as number[]), memo: Uint8Array.from(raw.memo as number[]),
    commitment: Uint8Array.from(raw.commitment as number[]), paramsVersion: n(raw.paramsVersion),
    rangeWidthsBps: (raw.rangeWidthsBps as { toString(): string }[]).map(n), lo: b(raw.lo), hi: b(raw.hi), rangeExpiry: n(raw.rangeExpiry),
    outOfRangeSince: n(raw.outOfRangeSince), rangeLifetimeSecs: n(raw.rangeLifetimeSecs), refreshSlackSecs: n(raw.refreshSlackSecs),
    collateral: b(raw.collateral), entryQ64: b(raw.entryQ64), fundingSnapshot: b(raw.fundingSnapshot), maintBps: n(raw.maintBps),
  };
}

/** Anchor-decoded `ZkRefresher` -> the entry the planner checks. */
export function watchedEntry(raw: any): WatchEntry {
  return { refresher: raw.refresher, commitment: Uint8Array.from(raw.commitment as number[]) };
}

/**
 * The mark a refresh would land at, or undefined when the program would refuse it: an authority mark older than the market's
 * `max_mark_age_slots`, a Pyth price that is missing, refused or older than 120 s, or a perps-priced market (not served, as in the keeper).
 */
export function usableMark(v: ZkMarketView, slot: number, now: number): bigint | undefined {
  const mark = v.markQ64 ?? 0n;
  if (mark <= 0n) return undefined;
  if (v.priceSource?.kind === "pyth") {
    if (v.pythStatus !== "ok" || v.markTs === undefined || now - v.markTs > PYTH_MAX_AGE_SECS) return undefined;
    return mark;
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
    fundingIndex: b(raw.fundingIndex), lastFundingTs: n(raw.lastFundingTs), priceAccounts, authority: view.authority,
  };
}

const BATCH = 100;

async function infos(conn: Pick<Connection, "getMultipleAccountsInfo">, keys: PublicKey[]) {
  const out: ({ owner: PublicKey; data: Uint8Array } | null)[] = [];
  for (let i = 0; i < keys.length; i += BATCH) out.push(...(await conn.getMultipleAccountsInfo(keys.slice(i, i + BATCH), "confirmed")));
  return out;
}

type Conn = Pick<Connection, "getMultipleAccountsInfo" | "getSlot" | "getBlockTime">;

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
    lo: a.lo, hi: a.hi, iProof: a.iProof, proof: a.proof, remaining: a.remaining,
  });
}

/** Sends one planned refresh, signed only by the watchtower key the position delegated to, and waits for it to confirm. */
export function refreshSender(conn: Connection, program: ZkProgram, signers: Keypair | readonly Keypair[]) {
  const byKey = new Map((Array.isArray(signers) ? signers : [signers as Keypair]).map((k) => [k.publicKey.toBase58(), k]));
  return async (a: RefreshAction, s: WatchedState): Promise<string> => {
    const signer = byKey.get(a.refresher.toBase58());
    if (!signer) throw new Error("no keypair for the position's watchtower key");
    const tx = new Transaction().add(...(await refreshInstructions(program, signer.publicKey, a, s)));
    return sendAndConfirmTransaction(conn, tx, [signer], { commitment: "confirmed" });
  };
}

/** Markets among `states` whose mark authority is `key`. The watchtower must not hold a market authority key (section 10). */
export function authorityClash(states: Iterable<WatchedState>, key: PublicKey): PublicKey[] {
  const out = new Map<string, PublicKey>();
  for (const s of states) if (s.market?.authority?.equals(key)) out.set(s.market.address.toBase58(), s.market.address);
  return [...out.values()];
}
