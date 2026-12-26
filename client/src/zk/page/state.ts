/** Pure state for the pilot page: a reducer plus selectors. No DOM, no network, no secrets (memos arrive already decrypted, keys never enter state). */
import { needsRefresh } from "../refresh.js";
import { openLeverageCap, openOk, openSize, payout, rangeAround } from "../math.js";
import { COPY } from "./copy.js";
import { coverBand } from "../ladder-cover.js";
import type { RefundCheck } from "./outdated.js";

export type Status = "pendingOpen" | "open" | "pendingClose" | "closed" | "forfeited" | "done";
export const SLOT_SECS = 0.4;

/** The key for anything the page remembers about one account: its address and the slot it was created in. */
export const lifeKey = (c: { account: string; createdSlot?: bigint }): string => `${c.account}:${c.createdSlot ?? ""}`;

/** The on-chain ZkAccount fields the page uses (bigint for u64/u128, number for unix seconds). */
export interface ChainAccount {
  account: string;
  accountId: bigint;
  status: Status;
  collateral: bigint;
  openFeePaid: bigint;
  entryQ64: bigint;
  lo: bigint;
  hi: bigint;
  rangeExpiry: number;
  /** Slot the out-of-range clock started; 0n = in range. */
  outOfRangeSince: bigint;
  graceSlots: bigint;
  closeMarkQ64: bigint;
  closedTs: number;
  closeFee: bigint;
  fundingSnapshot: bigint;
  closeIndex: bigint;
  maxPayoutMult: number;
  forfeitPenaltyBps: number;
  claimWindowSecs: number;
  settleWindowSecs: number;
  /** The request's slot (open or close request; a late open sets it to the fill's slot). */
  requestSlot?: bigint;
  /** The slot the account was created in: an address used again after a close is another account. */
  createdSlot?: bigint;
  /** The range lifetime the position opened under (0 before its fill). */
  rangeLifetimeSecs?: number;
  /** Refresh proofs accepted so far plus one (1 from the open; a late open is never refreshed). */
  seq?: bigint;
  /**
   * From the account's OpenResolved event: true if the late path opened it, false if it opened in its window. Undefined when unknown
   * (not looked up, or the history does not show it).
   */
  lateOpenEvent?: boolean;
}
export interface MemoPlain { side: number; N: bigint; tierIndex: number; widthBps: number }
/** `memo` is null when this sign-in's key cannot open it (another sign-in's position). */
/** `preUpgrade`: the memo opens with this sign-in, but the commitment is the one the previous proof system made (legacy.ts). */
/**
 * `outdated`: its proof version or keys differ from this page's IDL, so the page makes no proof for it and needs no memo. `refundCheck` is
 * the program's answer to a simulated refund: only "confirmed" means it is outdated.
 */
export interface ScanEntry {
  chain: ChainAccount; memo: MemoPlain | null; outdated?: boolean; refundCheck?: RefundCheck; preUpgrade?: boolean; /** The market this account belongs to. Omitted: the selected market. */ marketId?: number;
  /** Opened with the key from wallet sign-in (or a previous key) that a passkey keyring still carries. */ oldKey?: boolean;
}

/** One entry of the market picker (from GET /social/zk/markets, or the single configured market). */
export interface MarketEntry { id: number; coin: string; address?: string; /** Found by scanning the wallet's accounts, not in the list from the service: kept across list reloads. */ discovered?: boolean }

/** A position this page makes no proof for: what the chain says of it, nothing from its memo. */
export interface Outdated { account: string; accountId: bigint; marketId: number; chain: ChainAccount; check: RefundCheck }

export interface MarketView {
  markQ64: bigint;
  fundingIndex: bigint;
  maxLev: number;
  /** Maintenance margin (bps): with the band, range width, side, tier and funding headroom it fixes the leverage the open circuit accepts (`leverageCap`). */
  maintBps: number;
  maxNotional: bigint;
  bandBps: number;
  tiers: bigint[];
  openFee: bigint;
  rangeWidthsBps: number[];
  forfeitPenaltyBps: number;
  closeFee: bigint;
  rangeLifetimeSecs: number;
  /** Slots after a request before it can be filled. */
  fillDelaySlots?: number;
  openWindowSlots?: number;
  /** The market's price source ("authority", "pyth" or "perpsMarket"). */
  priceKind?: string;
  /** Funding rate ceiling per hour: with the range lifetime it fixes the proofs' funding headroom Fmax. */
  maxRatePerHour: bigint;
  /** How far a refresh proof's funding index may lag (adds to a refresh's Fmax). Unset on an older read: treated as 0. */
  refreshSlackSecs?: number;
  /** Positions open in this market now, and the count the market calls private enough (the privacy meter). Unset on an older read. */
  openAccounts?: number;
  minPrivatePositions?: number;
}

export interface Position {
  account: string;
  accountId: bigint;
  side: number;
  N: bigint;
  tierIndex: number;
  /** Chosen at open, reused on every refresh (range policy). */
  widthBps: number;
  /** The market this position is in. */
  marketId: number;
  chain: ChainAccount;
  /** Opened with the old (wallet sign-in) key that the passkey keyring still carries. */
  oldKey?: boolean;
}

/** `leverage` moves in steps of 0.1 and never exceeds `leverageCap` for the chosen side, width and market. */
export interface Form { side: 0 | 1; tierIndex: number; leverage: number; widthIndex: number }

export type Step = "unconfigured" | "disconnected" | "connecting" | "needs-signin" | "signing" | "scanning" | "ready" | "unstable-wallet";

/** An action that needs an in-page confirmation before anything is sent to the wallet (same pattern as make-public). */
export type ConfirmKind = "close" | "claim-late";
export interface Confirm { kind: ConfirmKind; account: string }

/**
 * A fresh random u64 account id (never highest+1, never an id from before: a reused id would reuse the account address and so the position
 * secret). `getRandomValues` is injectable for tests. Zero is skipped. The caller checks the PDA is free and retries.
 */
export function randomAccountId(fill: (b: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): bigint {
  for (;;) {
    const b = fill(new Uint8Array(8));
    let v = 0n;
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
    if (v !== 0n) return v;
  }
}

/** Both signatures over the sign-in message must be byte-identical, else the wallet signs non-deterministically and keys derived from it would not come back. */
export function sameSignature(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

export interface State {
  /** The last scan could not look up session openers. */
  sessionsUnread?: boolean;
  step: Step;
  missing: string[];
  address: string | null;
  positions: Position[];
  /** This sign-in's positions from before the proof upgrade. Kept apart so that nothing which proves or publishes ever picks one up. */
  preUpgrade: Position[];
  /** This wallet's positions whose proofs differ from this page's. Kept apart for the same reason. */
  outdated: Outdated[];
  /** Accounts of this wallet that this sign-in can't open (an earlier sign-in's, or another's). */
  notYours: string[];
  /** Those of `notYours` that are Done: closing one needs only the owner wallet's signature. */
  reclaimable: { account: string; marketId: number; createdSlot?: bigint }[];
  /** Those of `notYours` that are open: a close request needs only the owner wallet's signature. */
  closable: { account: string; marketId: number; createdSlot?: bigint }[];
  /** The open confirmation (close, late claim), or null. Nothing is sent until its confirm button is pressed. */
  confirm: Confirm | null;
  /** The market picker's entries and the selected id. Positions of every market stay in `positions`. */
  markets: MarketEntry[];
  marketId: number;
  /** Every market view read so far, by market id. `market` is the selected one's. */
  views: Record<number, MarketView>;
  market: MarketView | null;
  slot: bigint;
  now: number;
  form: Form;
  busy: string | null;
  error: string | null;
  /** Why the last scan of the wallet's accounts failed; null once one succeeds. */
  scanError?: string | null;
  /** The program's accounts are not the layout of this page's IDL: nothing is opened or set up until the page is reloaded. */
  programMismatch?: boolean;
  /** Markets whose extension could not be read: nothing is opened on them until it is. */
  unconfirmed?: number[];
  /** ZKP-04: refunds waiting in this wallet's claim account, by market id (only markets read so far; 0 or absent = none). */
  claims?: Record<number, bigint>;
  /** Pyth self-fills of this wallet whose temporary accounts are still open (pythleftovers.ts). */
  pythLeftovers?: number;
  /** The build names a Hermes proxy (VITE_ZK_HERMES_PROXY=1): the page may fill on Pyth markets. */
  pythFills?: boolean;
  /** Pending opens the page found it cannot fill (a final program answer): it does not offer to fill them again. */
  selfFillFinal?: string[];
}

export type Event =
  | { type: "connecting" }
  | { type: "connected"; address: string }
  | { type: "signing" }
  | { type: "keys-ready" }
  | { type: "unstable-wallet" }
  | { type: "program-mismatch" }
  | { type: "layout"; marketId: number; ok: boolean }
  | { type: "scan-failed"; message: string }
  | { type: "ask-confirm"; kind: ConfirmKind; account: string }
  | { type: "cancel-confirm" }
  | { type: "scanned"; entries: ScanEntry[]; sessionsUnread?: boolean }
  | { type: "account-updated"; entry: ScanEntry }
  | { type: "account-gone"; account: string }
  | { type: "markets"; markets: MarketEntry[] }
  | { type: "add-markets"; markets: MarketEntry[] }
  | { type: "select-market"; id: number }
  | { type: "market"; market: MarketView; slot: number | bigint; now: number; id?: number }
  | { type: "form"; patch: Partial<Form> }
  | { type: "busy"; label: string }
  | { type: "idle" }
  | { type: "error"; message: string }
  | { type: "claims"; claims: Record<number, bigint> }
  | { type: "self-fill-final"; account: string }
  | { type: "pyth-leftovers"; count: number }
  | { type: "disconnect" };

/** Shown when the lookup of which positions a trading session opened failed. */
export const SESSIONS_UNREAD_COPY = "Trading session positions could not be checked just now. Positions a session opened may be missing or unreadable until the next refresh.";

export function initialState(cfg: { ok: boolean; missing?: string[]; markets?: MarketEntry[]; pythFills?: boolean }): State {
  const markets = cfg.markets ?? [];
  return {
    pythFills: cfg.pythFills,
    step: cfg.ok ? "disconnected" : "unconfigured", missing: cfg.missing ?? [], address: null, positions: [], preUpgrade: [], outdated: [], notYours: [], reclaimable: [], closable: [], confirm: null,
    markets, marketId: markets[0]?.id ?? 0, views: {}, market: null, slot: 0n, now: 0, form: { side: 0, tierIndex: 0, leverage: 2, widthIndex: 0 }, busy: null, error: null,
  };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.trunc(Number.isFinite(n) ? n : lo)));

/** The funding headroom the open proof budgets for: maxRatePerHour x rangeLifetimeSecs / 3600 (what `doOpen` passes as Fmax). */
export const fundingHeadroom = (m: Pick<MarketView, "maxRatePerHour" | "rangeLifetimeSecs">): bigint => (m.maxRatePerHour * BigInt(m.rangeLifetimeSecs)) / 3600n;

/**
 * The largest leverage (0.1 steps) the open circuit accepts for this market, side, range width and tier: the page never offers more. 0 if even 0.1x fails.
 * It is the circuit's own `openOk` (entry at both band edges, both range edges, Fmax headroom), so the cap is the exact boundary.
 */
export function leverageCap(m: MarketView, side: 0 | 1, widthBps: number, tierIndex: number): number {
  const tier = m.tiers[tierIndex];
  if (tier === undefined) return 0;
  return openLeverageCap({ side, mark: m.markQ64, bandBps: m.bandBps, widthBps, C: tier - m.openFee, Fmax: fundingHeadroom(m), maintBps: m.maintBps, maxLev: m.maxLev, maxNotional: m.maxNotional });
}
const toTenths = (lev: number) => Math.round((Number.isFinite(lev) ? lev : 0) * 10);

function fitForm(f: Form, m: MarketView | null): Form {
  if (!m) return f;
  const side: 0 | 1 = f.side === 1 ? 1 : 0;
  const widthIndex = clamp(f.widthIndex, 0, m.rangeWidthsBps.length - 1);
  const tierIndex = clamp(f.tierIndex, 0, m.tiers.length - 1);
  const capTenths = Math.round(leverageCap(m, side, m.rangeWidthsBps[widthIndex], tierIndex) * 10);
  return {
    side,
    tierIndex,
    leverage: Math.min(capTenths, Math.max(1, toTenths(f.leverage))) / 10,
    widthIndex,
  };
}

/** Positions grouped by market, in the picker's order; markets without positions are left out, and positions of a market not in the list come last. */
export function positionsByMarket(s: State): { marketId: number; coin: string; positions: Position[] }[] {
  const ids = [...s.markets.map((m) => m.id), ...s.positions.map((p) => p.marketId).filter((id) => !s.markets.some((m) => m.id === id))];
  return [...new Set(ids)]
    .map((marketId) => ({ marketId, coin: s.markets.find((m) => m.id === marketId)?.coin ?? `Market ${marketId}`, positions: s.positions.filter((p) => p.marketId === marketId) }))
    .filter((g) => g.positions.length > 0);
}

/** True once the market list is there (from the service, or the build's fallback). Before that the page has no market to read and Sign in waits. */
export const marketsLoaded = (s: Pick<State, "markets">): boolean => s.markets.length > 0;

/** The market ids to read, the selected one last. Empty while there is no list: the page must not read a market it has not been told about (id 0). */
export function marketIdsToRead(s: Pick<State, "markets" | "marketId">): number[] {
  if (!s.markets.length) return [];
  return [...s.markets.map((m) => m.id).filter((id) => id !== s.marketId), s.marketId];
}

/** Whether the page offers to open on the selected market. With a social service, only on a market it lists; a build without one offers its own market. */
export const openOffered = (s: Pick<State, "markets" | "marketId">, social: boolean): boolean => !social || marketListed(s, s.marketId);

/** An account read from the program against the size the page's IDL gives it (`size`, discriminator included). */
export const programLayout = (data: Uint8Array | null, size: number): "ok" | "mismatch" | "missing" =>
  !data?.length ? "missing" : data.length === size ? "ok" : "mismatch";

/**
 * A market and its extension against the sizes the page's IDL gives them. Either one existing with another size is a mismatch: an older
 * program has its markets and no extension at all. Otherwise the extension says whether the market can be opened on.
 */
export const marketLayout = (market: Uint8Array | null, marketSize: number, ext: Uint8Array | null, extSize: number): "ok" | "mismatch" | "missing" =>
  programLayout(market, marketSize) === "mismatch" ? "mismatch" : programLayout(ext, extSize);

/** Why nothing can be opened on the picked market just now, or null. */
export const openRefusal = (s: Pick<State, "marketId" | "programMismatch" | "unconfirmed">): string | null =>
  s.programMismatch ? COPY.programMismatch : s.unconfirmed?.includes(s.marketId) ? COPY.openUnconfirmed : null;

/** True when the service lists this market (it is in the page's list and was not only discovered on chain): only then may a position there be made public. */
export const marketListed = (s: Pick<State, "markets">, marketId: number): boolean => s.markets.some((m) => m.id === marketId && !m.discovered);

/**
 * The coin label the social service knows the selected market by, or null when it does not know it (nothing selected, or a market the page only
 * discovered from the chain, whose "#id" label is the page's own and not the service's). The feed and thesis calls are made only with this.
 */
export function socialCoin(s: Pick<State, "markets" | "marketId">): string | null {
  const m = s.markets.find((x) => x.id === s.marketId);
  return m && !m.discovered ? m.coin : null;
}

function absorb(s: State, entries: ScanEntry[]): State {
  const byId = new Map<string, ScanEntry>();
  const notYours = new Set<string>();
  const reclaimable = new Map<string, State["reclaimable"][number]>();
  const outdated = new Map<string, Outdated>();
  const closable = new Map<string, State["closable"][number]>();
  for (const e of entries) {
    if (e.outdated) {
      outdated.set(e.chain.account, toOutdated(e, s.marketId));
      continue;
    }
    if (!e.memo) {
      notYours.add(e.chain.account);
      if (e.chain.status === "done") reclaimable.set(e.chain.account, listedEntry(e, s.marketId));
      if (e.chain.status === "open") closable.set(e.chain.account, listedEntry(e, s.marketId));
      continue;
    }
    byId.set(e.chain.account, e);
  }
  const listed = (preUpgrade: boolean) => [...byId.values()].filter((e) => !!e.preUpgrade === preUpgrade).map((e) => toPosition(e, s.marketId)).sort(byPosition);
  return { ...s, positions: listed(false), preUpgrade: listed(true), outdated: [...outdated.values()].sort(byPosition), notYours: [...notYours], reclaimable: [...reclaimable.values()], closable: [...closable.values()] };
}
/** A position listed by what the chain says alone. */
const listedEntry = (e: ScanEntry, selected: number): State["closable"][number] =>
  ({ account: e.chain.account, marketId: e.marketId ?? selected, ...(e.chain.createdSlot === undefined ? {} : { createdSlot: e.chain.createdSlot }) });
/** The creation slot of the account as the page listed it: what a close or a reclaim of it names. */
export function listedLife(s: State, account: string): bigint | undefined {
  const position = [...s.positions, ...s.preUpgrade, ...s.outdated].find((p) => p.account === account);
  return position ? position.chain.createdSlot : [...s.closable, ...s.reclaimable].find((p) => p.account === account)?.createdSlot;
}
const toOutdated = (e: ScanEntry, selected: number): Outdated => ({ marketId: e.marketId ?? selected, account: e.chain.account, accountId: e.chain.accountId, chain: e.chain, check: e.refundCheck ?? "unknown" });
const byPosition = (a: Pick<Position, "marketId" | "accountId">, b: Pick<Position, "marketId" | "accountId">) => a.marketId - b.marketId || (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0);
const toPosition = (e: ScanEntry, selected: number): Position => ({
  marketId: e.marketId ?? selected, account: e.chain.account, accountId: e.chain.accountId, side: e.memo!.side, N: e.memo!.N, tierIndex: e.memo!.tierIndex, widthBps: e.memo!.widthBps, chain: e.chain,
  ...(e.oldKey ? { oldKey: true } : {}),
});

export function reduce(s: State, e: Event): State {
  if (s.step === "unconfigured") return s;
  // A wallet that signs differently each time can never hold private positions: nothing but disconnecting moves on from here.
  if (s.step === "unstable-wallet" && e.type !== "disconnect") return s;
  switch (e.type) {
    case "connecting": return { ...s, step: "connecting", error: null };
    case "connected": return { ...s, step: "needs-signin", address: e.address, error: null };
    case "signing": return { ...s, step: "signing", error: null };
    case "program-mismatch": return { ...s, programMismatch: true };
    case "layout": {
      const rest = (s.unconfirmed ?? []).filter((id) => id !== e.marketId);
      return { ...s, unconfirmed: e.ok ? rest : [...rest, e.marketId] };
    }
    case "unstable-wallet": return { ...s, step: "unstable-wallet", error: COPY.unstableWallet, busy: null, positions: [], preUpgrade: [], outdated: [], notYours: [], reclaimable: [], closable: [], confirm: null };
    case "ask-confirm": return s.busy ? s : { ...s, confirm: { kind: e.kind, account: e.account }, error: null };
    case "cancel-confirm": return { ...s, confirm: null };
    case "keys-ready": return { ...s, step: "scanning", error: null };
    case "scan-failed": return { ...s, scanError: e.message };
    case "scanned": return { ...absorb(s, e.entries), scanError: null, step: "ready", sessionsUnread: !!e.sessionsUnread };
    case "account-updated": {
      const id = e.entry.chain.account;
      const without = (list: Position[]) => list.filter((p) => p.account !== id);
      const next = { ...s, positions: without(s.positions), preUpgrade: without(s.preUpgrade), outdated: s.outdated.filter((p) => p.account !== id), reclaimable: s.reclaimable.filter((r) => r.account !== id), closable: s.closable.filter((r) => r.account !== id) };
      if (e.entry.outdated) return { ...next, outdated: [...next.outdated, toOutdated(e.entry, s.marketId)].sort(byPosition) };
      if (!e.entry.memo) {
        const done = e.entry.chain.status === "done" ? [listedEntry(e.entry, s.marketId)] : [];
        const open = e.entry.chain.status === "open" ? [listedEntry(e.entry, s.marketId)] : [];
        return { ...next, notYours: [...new Set([...s.notYours, id])], reclaimable: [...next.reclaimable, ...done], closable: [...next.closable, ...open] };
      }
      const key = e.entry.preUpgrade ? "preUpgrade" : "positions";
      return { ...next, [key]: [...next[key], toPosition(e.entry, s.marketId)].sort(byPosition) };
    }
    case "account-gone": {
      const without = (list: Position[]) => list.filter((p) => p.account !== e.account);
      return { ...s, positions: without(s.positions), preUpgrade: without(s.preUpgrade), outdated: s.outdated.filter((p) => p.account !== e.account), notYours: s.notYours.filter((a) => a !== e.account), reclaimable: s.reclaimable.filter((r) => r.account !== e.account), closable: s.closable.filter((r) => r.account !== e.account) };
    }
    case "add-markets": {
      const fresh = e.markets.filter((m) => !s.markets.some((x) => x.id === m.id)).map((m) => ({ ...m, discovered: true as const }));
      return fresh.length ? { ...s, markets: [...s.markets, ...fresh] } : s;
    }
    case "markets": {
      // Markets found by a scan stay (their positions must keep being watched) unless the new list now names them.
      const list = [...e.markets, ...s.markets.filter((m) => m.discovered && !e.markets.some((x) => x.id === m.id))];
      const marketId = list.some((m) => m.id === s.marketId) ? s.marketId : (list[0]?.id ?? s.marketId);
      const market = s.views[marketId] ?? null;
      return { ...s, markets: list, marketId, market, form: fitForm(s.form, market) };
    }
    case "select-market": {
      if (!s.markets.some((m) => m.id === e.id)) return s;
      const market = s.views[e.id] ?? null;
      return { ...s, marketId: e.id, market, form: fitForm(s.form, market), confirm: null };
    }
    case "market": {
      const id = e.id ?? s.marketId;
      const views = { ...s.views, [id]: e.market };
      const base = { ...s, views, slot: BigInt(e.slot), now: e.now };
      return id === s.marketId ? { ...base, market: e.market, form: fitForm(s.form, e.market) } : base;
    }
    case "form": return { ...s, form: fitForm({ ...s.form, ...e.patch }, s.market) };
    case "busy": return { ...s, busy: e.label, error: null, confirm: null };
    case "idle": return { ...s, busy: null };
    case "error": return { ...s, busy: null, error: e.message };
    case "claims": return { ...s, claims: e.claims };
    case "pyth-leftovers": return { ...s, pythLeftovers: e.count };
    case "self-fill-final": {
      const p = s.positions.find((x) => x.account === e.account);
      return p ? { ...s, selfFillFinal: [...new Set([...(s.selfFillFinal ?? []), lifeKey(p.chain)])] } : s;
    }
    case "disconnect": return { ...initialState({ ok: true, markets: s.markets, pythFills: s.pythFills }), marketId: s.marketId, views: s.views, form: s.form, market: s.market, slot: s.slot, now: s.now, programMismatch: s.programMismatch };
  }
}

// ---- selectors -------------------------------------------------------------------------------------------------------------

export interface OpenPreview { ok: boolean; reason?: string; C: bigint; N: bigint; leverage: number; tier: bigint; widthBps: number; capped: boolean }

/** What the open form will commit to: C = tier - open fee, N = C x leverage capped at max_notional. */
export function openPreview(s: State): OpenPreview {
  const m = s.market;
  const none = { C: 0n, N: 0n, leverage: s.form.leverage, tier: 0n, widthBps: 0, capped: false };
  if (!m) return { ...none, ok: false, reason: "market not loaded" };
  const f = fitForm(s.form, m);
  const tier = m.tiers[f.tierIndex];
  if (leverageCap(m, f.side, m.rangeWidthsBps[f.widthIndex], f.tierIndex) <= 0) return { ...none, ok: false, reason: "no leverage is available at this range width", tier };
  const C = tier - m.openFee;
  if (C <= 0n) return { ...none, ok: false, reason: "tier does not cover the open fee", tier };
  const capped = (C * BigInt(toTenths(f.leverage))) / 10n > m.maxNotional;
  const N = openSize(C, toTenths(f.leverage), m.maxNotional);
  const widthBps = m.rangeWidthsBps[f.widthIndex];
  const band = rangeAround(m.markQ64, m.bandBps), range = rangeAround(m.markQ64, widthBps);
  const accepted = openOk({ side: f.side, N, C, bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, Fmax: fundingHeadroom(m), maintBps: m.maintBps, maxLev: m.maxLev, maxNotional: m.maxNotional });
  if (!accepted) return { ...none, ok: false, reason: "the proof's safety check would refuse this size at this leverage and range width; lower the leverage", tier };
  return { ok: N > 0n, C, N, leverage: f.leverage, tier, widthBps, capped };
}

/**
 * Whether the watchtower could keep this open's range fresh (docs/watchtower.md section 5): the widest band bucket (bps) in which every
 * refresh is provable at entry = mark, or 0 when none is and the trader would have to refresh by hand. Null when the form cannot open.
 */
export function watchtowerCover(s: State): number | null {
  const m = s.market;
  const o = openPreview(s);
  if (!m || !o.ok) return null;
  const slack = (m.maxRatePerHour * BigInt(Math.max(0, m.refreshSlackSecs ?? 0))) / 3600n;
  const band = coverBand({
    side: BigInt(s.form.side), N: o.N, C: o.C, E: m.markQ64, anchor: m.markQ64, widthBps: o.widthBps, dI: 0n,
    Fmax: fundingHeadroom(m) + slack, maintBps: BigInt(m.maintBps),
  });
  return band ?? 0;
}

/**
 * The open card's watchtower warning, or null. `configured` is whether this build names a watchtower (VITE_ZK_WATCHTOWER=1): without one
 * the page says nothing about it.
 */
export function watchtowerWarning(s: State, configured: boolean): string | null {
  return configured && watchtowerCover(s) === 0 ? COPY.watchtowerNoCover : null;
}

/** Where the mark sits on the lo..hi bar, 0..100 (clamped) and whether it is outside. */
export function rangeBar(lo: bigint, mark: bigint, hi: bigint): { markPct: number; outside: boolean } {
  if (hi <= lo) return { markPct: 50, outside: false };
  const outside = mark < lo || mark > hi;
  const c = mark < lo ? lo : mark > hi ? hi : mark;
  return { markPct: Number(((c - lo) * 10_000n) / (hi - lo)) / 100, outside };
}

/** Seconds of grace left from the slot the out-of-range clock started, or null while in range. */
export function graceSecondsLeft(c: Pick<ChainAccount, "outOfRangeSince" | "graceSlots">, slot: bigint): number | null {
  if (c.outOfRangeSince === 0n) return null;
  const left = c.outOfRangeSince + c.graceSlots - slot;
  return left <= 0n ? 0 : Math.round(Number(left) * SLOT_SECS);
}

/** What a settle pays out of a proven payout P: the close fee, and on a forfeited position the late-claim penalty (tier x bps, bounded by what is left). */
export function lateClaim(c: Pick<ChainAccount, "status" | "closeFee" | "collateral" | "openFeePaid" | "forfeitPenaltyBps">, p: bigint): { fee: bigint; penalty: bigint; net: bigint } {
  const fee = c.closeFee < p ? c.closeFee : p;
  let penalty = 0n;
  if (c.status === "forfeited") {
    const raw = ((c.collateral + c.openFeePaid) * BigInt(c.forfeitPenaltyBps)) / 10_000n;
    penalty = raw < p - fee ? raw : p - fee;
  }
  return { fee, penalty, net: p - fee - penalty };
}

export interface PositionView {
  position: Position;
  statusLabelKey: Status;
  /** OC-07 late path: opened after its window at its fill price, with the close requested at once ("closing at the next price"). */
  lateOpen: boolean;
  mark: bigint;
  bar: { markPct: number; outside: boolean };
  refreshDue: boolean;
  graceSecs: number | null;
  /** Seconds until the range expires. */
  expirySecs: number;
  forfeited: boolean;
  /** Seconds left to claim (closed: settle window, forfeited: claim window); null otherwise. */
  claimSecsLeft: number | null;
  /** Payout the settle proof would carry now (open) or will carry (closed/forfeited). Null when unknown. */
  estPayout: bigint | null;
  canClose: boolean;
  canSettle: boolean;
  canReclaim: boolean;
}

export function positionView(s: State, p: Position): PositionView {
  const c = p.chain;
  const view = s.views[p.marketId] ?? (p.marketId === s.marketId ? s.market : null);
  const mark = view?.markQ64 ?? 0n;
  const live = c.status === "open";
  const refreshDue = live && !s.busy && view !== null &&
    needsRefresh({ mark, lo: c.lo, hi: c.hi, rangeExpiry: c.rangeExpiry, now: s.now, outOfRangeSince: c.outOfRangeSince });
  const settling = c.status === "closed" || c.status === "forfeited";
  let est: bigint | null = null;
  if (settling) est = payoutFor(p, c.closeMarkQ64, c.closeIndex, c);
  else if (live && view) est = payoutFor(p, mark, view.fundingIndex, c);
  return {
    position: p,
    statusLabelKey: c.status,
    lateOpen: isLateOpen(c, view),
    mark,
    bar: rangeBar(c.lo, mark, c.hi),
    refreshDue,
    graceSecs: c.status === "open" || c.status === "pendingClose" ? graceSecondsLeft(c, s.slot) : null,
    expirySecs: c.rangeExpiry - s.now,
    forfeited: c.status === "forfeited",
    claimSecsLeft: settling ? c.closedTs + (c.status === "forfeited" ? c.claimWindowSecs : c.settleWindowSecs) - s.now : null,
    estPayout: est,
    canClose: live && !s.busy,
    canSettle: settling && !s.busy,
    canReclaim: c.status === "done" && !s.busy,
  };
}

export interface PreUpgradeView {
  position: Position;
  /** Seconds to the deadline of its status (range expiry, settle or claim window), or null when nothing is running out. */
  secsLeft: number | null;
  deadlineLabel: string;
  graceSecs: number | null;
  advice: string;
  /** Closing a Done account needs no proof. Nothing else is offered. */
  canReclaim: boolean;
}

export function preUpgradeView(s: State, p: Position): PreUpgradeView {
  const c = p.chain;
  const live = c.status === "open" || c.status === "pendingClose";
  const window = c.status === "closed" ? c.settleWindowSecs : c.status === "forfeited" ? c.claimWindowSecs : null;
  return {
    position: p,
    secsLeft: live ? c.rangeExpiry - s.now : window === null ? null : c.closedTs + window - s.now,
    deadlineLabel: live ? "Range expires in" : c.status === "forfeited" ? "Claim window ends in" : "Settle window ends in",
    graceSecs: live ? graceSecondsLeft(c, s.slot) : null,
    advice: COPY.preUpgradeAdvice[c.status],
    canReclaim: c.status === "done" && !s.busy,
  };
}

export interface OutdatedView {
  position: Outdated;
  /** What `refund_outdated` pays for its status (the program's `end_outdated`), and the recorded late-claim penalty taken off it. */
  refund: bigint;
  penalty: bigint;
  /** Only when the program confirmed it. */
  canRefund: boolean;
  /** Unconfirmed and open: a close request needs no proof. */
  canClose: boolean;
  /** Closing a Done account needs no proof. */
  canReclaim: boolean;
}

export function outdatedView(s: State, p: Outdated): OutdatedView {
  const c = p.chain;
  const tier = c.collateral + c.openFeePaid;
  const raw = (tier * BigInt(c.forfeitPenaltyBps)) / 10_000n;
  const penalty = c.status !== "forfeited" ? 0n : raw < c.collateral ? raw : c.collateral;
  const refund = c.status === "done" ? 0n : c.status === "pendingOpen" ? tier : c.collateral - penalty;
  const confirmed = p.check === "confirmed";
  return { position: p, refund, penalty, canRefund: confirmed && c.status !== "done" && !s.busy, canClose: !confirmed && c.status === "open" && !s.busy, canReclaim: c.status === "done" && !s.busy };
}

// Funding index at close is on chain for a closed account; for a live estimate the market's current index stands in.
function payoutFor(p: Position, M: bigint, index: bigint, c: ChainAccount): bigint | null {
  if (c.entryQ64 === 0n || M === 0n) return null;
  return payout({ side: p.side, N: p.N, C: c.collateral, E: c.entryQ64, M, Iclose: index, Isnap: c.fundingSnapshot, maxPayoutMult: BigInt(c.maxPayoutMult) });
}

// ---- OC-07 self-fill, ZKP-04 claim row -------------------------------------------------------------------------------------------

/** The page offers to fill its owner's pending open this many slots after the earliest fill slot if nobody has (filltarget.ts SELF_FILL_AFTER_SLOTS). */
export const SELF_FILL_AFTER_SLOTS = 30n;
/** Slots past the open window after which only the market authority can end a request (program STUCK_OPEN_SLOTS). */
export const STUCK_OPEN_SLOTS = 216_000n;

/** Still PendingOpen at `request_slot + fill_delay + 30` or later. */
export function selfFillDue(c: ChainAccount, view: Pick<MarketView, "fillDelaySlots"> | null | undefined, slot: bigint): boolean {
  if ((c.status !== "pendingOpen" && c.status !== "pendingClose") || c.requestSlot === undefined || view?.fillDelaySlots === undefined) return false;
  return slot >= c.requestSlot + BigInt(view.fillDelaySlots) + SELF_FILL_AFTER_SLOTS;
}

/** The Hermes proxy serves publish times up to this old (hermes-proxy.ts MAX_AGE_SECS). */
export const PYTH_HISTORY_MAX_SECS = 30 * 86_400;
/** The offer stops this long before, so that a click near the edge is still served. */
const PYTH_HISTORY_MARGIN_SECS = 3_600;

/** A due pending close on a Pyth market whose price is further back than the proxy serves: the page says why instead of offering it. */
export function selfFillTooOld(s: State, p: { account: string; marketId: number; chain: ChainAccount }): boolean {
  const view = s.views[p.marketId] ?? (p.marketId === s.marketId ? s.market : null);
  return s.pythFills === true && view?.priceKind === "pyth" && p.chain.status === "pendingClose" && selfFillDue(p.chain, view, s.slot)
    && s.now - p.chain.closedTs > PYTH_HISTORY_MAX_SECS - PYTH_HISTORY_MARGIN_SECS;
}

/**
 * Whether the page shows "Fill it now". The wallet is only ever asked after that click, and only after a simulation passed. Offered when the
 * request is due and still pending and not already answered with a final error: a pending open not yet in the authority's stuck range, on an
 * Authority market or, when the build names a Hermes proxy, a Pyth market; and with that proxy a pending close on a Pyth market too (the page
 * posts the price itself, pythfill.ts).
 */
export function selfFillOffer(s: State, p: { account: string; marketId: number; chain: ChainAccount }): boolean {
  const view = s.views[p.marketId] ?? (p.marketId === s.marketId ? s.market : null);
  const pyth = s.pythFills === true && view?.priceKind === "pyth";
  if (!view || (view.priceKind !== "authority" && !pyth) || !selfFillDue(p.chain, view, s.slot)) return false;
  if ((s.selfFillFinal ?? []).includes(lifeKey(p.chain))) return false;
  // Under a mismatch nothing is opened, so a Pyth fill is offered only as a way out: of a pending close, or of an open past its window (it is
  // refunded, or closes at once). The Authority fill is offered as before.
  if (s.programMismatch && pyth && p.chain.status === "pendingOpen" && !pastOpenWindow(s, p.chain, view)) return false;
  if (p.chain.status === "pendingClose") return pyth && !selfFillTooOld(s, p);
  if (view.openWindowSlots === undefined || p.chain.requestSlot === undefined) return false;
  const end = p.chain.requestSlot + BigInt(view.fillDelaySlots ?? 0) + BigInt(view.openWindowSlots);
  return s.slot <= end + STUCK_OPEN_SLOTS;
}

/** Whether a fill sent now would be after the last slot that opens at the requested price. */
function pastOpenWindow(s: State, c: ChainAccount, view: Pick<MarketView, "fillDelaySlots" | "openWindowSlots">): boolean {
  return c.requestSlot !== undefined && view.openWindowSlots !== undefined && s.slot > c.requestSlot + BigInt(view.fillDelaySlots ?? 0) + BigInt(view.openWindowSlots);
}

/** The owner's pending requests the page offers to fill now. */
export function selfFillTargets(s: State): { account: string; marketId: number }[] {
  return s.positions.filter((p) => selfFillOffer(s, p)).map((p) => ({ account: p.account, marketId: p.marketId }));
}

/** Program errors after which the page stops offering a fill: the request can only be ended by someone else (or is already ended). */
export const SELF_FILL_FINAL_ERRORS = ["MarkHistoryWrapped", "NotFillTarget", "WrongStatus"] as const;

/**
 * A late open (OC-07): PendingClose whose close was requested by the fill itself, so its range expiry is exactly the position's own range
 * lifetime after the close request. An ordinary close requested in the same second as the fill looks the same on the account, so when the
 * account's OpenResolved event is known (`lateOpenEvent`, lateopen.ts) it decides, and a refreshed position (`seq` > 1) is never a late open.
 * Without either, the timing rule is used, and the label only explains why the position is closing.
 */
export function isLateOpen(c: ChainAccount, view: Pick<MarketView, "rangeLifetimeSecs"> | null | undefined): boolean {
  if (c.status !== "pendingClose") return false;
  // The event decides when it is known, so an ordinary close requested in the same second as the fill is not labelled.
  if (c.lateOpenEvent !== undefined) return c.lateOpenEvent;
  // A late open is never refreshed (it goes straight from the fill to PendingClose), so a refreshed position is an ordinary close.
  if (c.seq !== undefined && c.seq > 1n) return false;
  const lifetime = c.rangeLifetimeSecs || view?.rangeLifetimeSecs;
  return lifetime !== undefined && lifetime > 0 && c.rangeExpiry - c.closedTs === lifetime;
}

/** "Refund waiting" rows: markets where this wallet's claim account holds a balance. */
export function claimRows(s: State): { marketId: number; coin: string; amount: bigint }[] {
  return Object.entries(s.claims ?? {})
    .filter(([, v]) => v > 0n)
    .map(([id, amount]) => ({ marketId: Number(id), coin: s.markets.find((m) => m.id === Number(id))?.coin ?? `#${id}`, amount }))
    .sort((a, b) => a.marketId - b.marketId);
}
