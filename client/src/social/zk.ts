/**
 * ZK private-perps social features, mounted by the social server under /zk (only when a chain reader is injected; otherwise the routes do not exist).
 *
 *   GET  /zk/prefs                         -> {showPnl}                     own preference (default false)
 *   POST /zk/prefs {showPnl}               -> {showPnl}                     whether closed-trade PnL is shown publicly
 *   POST /zk/reveal {account, posSecret, side, N, salt, signature}
 *                                          -> {ok, position}                makes ONE position public, permanently (no delete)
 *   POST /zk/thesis {coin, text, target?, invalidation?, account? | sealed?}  -> {ok, id}   coin must be a listed market's (ZK_MARKETS)
 *        sealed: {account, hash}            backs the thesis with one of the author's PRIVATE open positions; hash = sealHash(account, side, nonce)
 *   POST /zk/thesis/prove {id, side, nonce, posSecret, N, salt}
 *                                          -> {ok, side}                    after the sealed position closed: opens the seal, shows its side
 *   GET  /zk/public?market=SOL             -> {positions, theses}           open to anyone; newest first
 *   GET  /zk/markets                       -> {markets, programId, cluster, domain}                     open to anyone; exactly ZK_MARKETS: id, coin, address, params, mark freshness,
 *                                                                           privacy meter (open positions vs the market's minimum) (cached 10 s)
 *   POST /zk/viewkey {viewKey, signature}  -> {ok}                          publishes the wallet's view key (32 bytes, base64; see src/zk/share.ts) with the
 *                                                                           wallet's ed25519 signature (base64) over the text of src/zk/viewkeymsg.ts (it names this server's domain, program and cluster); checked here
 *   GET  /zk/viewkey?wallet=W              -> {wallet, viewKey, signature}  both null when W has none (a key stored without a signature counts as none);
 *                                                                           the sharer checks the signature itself before sealing
 *   POST /zk/share {account, viewer, box}  -> {ok}                          one viewer per position; sharing again replaces the earlier one
 *   POST /zk/unshare {account}             -> {ok, removed}
 *   GET  /zk/shares                        -> {received, given}             own only: boxes shared with me, and who I shared with
 *
 * Private sharing never sends a secret to this server: `box` is sealed on the owner's device to the viewer's view key and stored verbatim. The
 * server checks that the sharer owns the position on chain, that the market is listed and that the viewer published a view key, and it lists a
 * box only to its viewer and only while the account still holds the commitment it was shared under.
 *
 * The reveal is the one place a position's secret, side, N and salt reach a server (a trader's explicit, signed choice). It cannot be forged:
 *   1. `signature` must be the session wallet's ed25519 signature over the exact message
 *      `Ringside reveal v1\naccount: <account>\nowner: <owner>\nposition: public`, built HERE from the request's account and the session wallet,
 *      so a signature made for another account, another owner or another wallet fails;
 *   2. the on-chain `ZkAccount.owner` must equal that wallet;
 *   3. `commitment(posSecret, side, N, salt)` (src/zk/commit.ts) must equal the on-chain commitment.
 * Thesis proofs (src/zk/thesisseal.ts): a sealed thesis shows only that the author held a live position in that market when posting. The side is
 * proved later, only once the position has closed (when it follows from the public settle anyway): the seal's hash must match, and the opening
 * must match the commitment the account held at posting. The opening is checked and dropped, as in a reveal.
 * Only account, owner, market, side, N, entry, tier and time are stored. The secret and the salt are verified and dropped: never stored, never logged,
 * never echoed (every error here has a fixed message; no parsing step puts request values into an error).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, bad } from "./errors.js";
import { revealMessage } from "../zk/revealmsg.js";
import { viewKeyMessage } from "../zk/viewkeymsg.js";
import { HASH_HEX, NONCE_HEX, sealHash } from "../zk/thesisseal.js";
import { ZK_CURVE } from "../zk/curve.js";
import { decodeSignature, isWallet, verifyEd25519 } from "./siws.js";
import type { SocialStore, ZkPosition, ZkShare } from "./store.js";

export const MAX_THESIS_CHARS = 500;
export const FEED_POSITIONS = 50;
export const FEED_THESES = 50;
/** At most this many theses per wallet in any 24 hours. */
export const THESES_PER_DAY = 10;
const DAY_MS = 86_400_000;
const FIELD_P = ZK_CURVE.r; // proof curve scalar field (same as src/zk/field.ts)
const U64_MAX = (1n << 64n) - 1n;
const MAX_PRICE = 1e12;
const VIEW_TTL_MS = 5_000;
const FETCH_BATCH = 10;

export type ZkStatus = "pendingOpen" | "open" | "pendingClose" | "closed" | "forfeited" | "done";
/** What the chain reader returns for a `ZkAccount` and its market. Public fields only. `null` from the reader means no such account. */
export interface ZkAccountView {
  owner: string;
  /** The market account address. The coin label is NOT taken from the reader: the server maps this address through its configured ZK_MARKETS list. */
  market: string;
  coin?: string;
  /** The 32-byte on-chain commitment (big-endian field element): bytes or hex. */
  commitment: Uint8Array | number[] | string;
  entryQ64: bigint;
  collateral: bigint;
  tierIndex: number;
  /** The slot this account was created in (`created_slot`): an address used again holds an account with a later one. */
  createdSlot: bigint;
  status: ZkStatus;
  /** Its proof version or keys differ from the IDL's: it cannot be settled, only refunded without PnL. */
  outdated?: boolean;
  closeMarkQ64: bigint;
  /** The market's current public mark (Q64). */
  markQ64: bigint;
}
export type FetchZkAccount = (account: string) => Promise<ZkAccountView | null>;

/** A market account's public parameters and mark, as the chain reader returns them. `currentSlot` is the cluster's slot at read time. */
export interface ZkMarketInfo {
  id: number;
  maxLev: number; maintBps: number; bandBps: number; graceSlots: bigint; maxMarkAgeSlots: bigint;
  rangeWidthsBps: number[]; maxNotional: bigint; tiers: bigint[]; openFee: bigint; closeFee: bigint;
  markQ64: bigint; markSlot: bigint; currentSlot: bigint;
  /** Positions open in the market now (`open_accounts`: Open or PendingClose) and the count the market calls private enough (`min_private_positions`). */
  openAccounts?: number; minPrivatePositions?: number;
}
/** `null` from the reader means no such market (or not owned by the ZK program). */
export type FetchZkMarket = (address: string) => Promise<ZkMarketInfo | null>;
const MARKETS_TTL_MS = 10_000;
/** Shares one wallet may hold at once (one per position). */
export const MAX_SHARES_PER_OWNER = 50;
const SHARES_LIST = 100;
const VIEW_KEY_BYTES = 32;
const SHARE_BOX_BYTES = 96; // src/zk/share.ts SHARE_BOX_LEN
const B64 = /^[A-Za-z0-9+/]{1,200}={0,2}$/;
/** Strict base64 of exactly `len` bytes, or null. */
function b64Bytes(v: unknown, len: number): string | null {
  if (typeof v !== "string" || !B64.test(v)) return null;
  const buf = Buffer.from(v, "base64");
  if (buf.length !== len || buf.toString("base64") !== v) return null;
  return v;
}
const SLOT_SECS = 0.4;

export { revealMessage };

/**
 * The privacy meter of a market: how many positions are open in it, and whether that reaches the market's own `min_private_positions`. Each open
 * position hides among the others (side and size are private), so fewer open positions means a new one is easier to tell apart. Counts only, from
 * the market account: nothing about any one position. `null` when the reader gave no counts.
 */
export function privacyMeter(openAccounts: number | undefined, minPrivatePositions: number | undefined): { openPositions: number; minPrivate: number; enough: boolean } | null {
  if (!Number.isSafeInteger(openAccounts) || !Number.isSafeInteger(minPrivatePositions) || openAccounts! < 0 || minPrivatePositions! < 0) return null;
  return { openPositions: openAccounts!, minPrivate: minPrivatePositions!, enough: openAccounts! >= minPrivatePositions! };
}

/** Quanto PnL in micro-USDC, as the program's `pnl`: side 0 long, 1 short; N x (M - E) / E truncating toward zero. */
export function quantoPnl(side: number, N: bigint, entryQ64: bigint, markQ64: bigint): bigint {
  if (entryQ64 <= 0n || markQ64 <= 0n) return 0n;
  const d = (N * (markQ64 - entryQ64)) / entryQ64;
  return side === 0 ? d : -d;
}

const CONTROL = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;
const clean = (s: string) => s.replace(CONTROL, (c) => (c === "\n" ? c : "")).trim();
const cpLen = (s: string) => [...s].length;
const COIN = /^[A-Za-z0-9._-]{1,16}$/;
const DEC = /^\d{1,80}$/;

/** A decimal string (or a safe integer) as a bigint. Never lets the value reach an error message. */
function bigField(v: unknown, code: string): bigint {
  if (typeof v === "number") { if (!Number.isSafeInteger(v) || v < 0) throw bad(code, "Invalid reveal."); return BigInt(v); }
  if (typeof v !== "string" || !DEC.test(v)) throw bad(code, "Invalid reveal.");
  return BigInt(v);
}
const onlyKeys = (b: Record<string, unknown>, keys: string[], code: string) => {
  for (const k of Object.keys(b)) if (!keys.includes(k)) throw bad(code, "Unexpected field in the request.");
};
const hexOf = (c: Uint8Array | number[] | string): string => (typeof c === "string" ? c.replace(/^0x/i, "").toLowerCase().padStart(64, "0") : Buffer.from(c).toString("hex"));

/**
 * What a stored row is matched against: the commitment the account holds and the slot the account was created in. Rows keep it in their
 * `commitment` columns, so a row applies to one life of one address. It stays on the server.
 */
const openingKey = (v: ZkAccountView): string => `${hexOf(v.commitment)}:${v.createdSlot}`;

export interface ZkRouteCtx {
  req: IncomingMessage;
  res: ServerResponse;
  me: string;
  path: string;
  method: string;
  readJson(): Promise<Record<string, unknown>>;
  send(status: number, body: unknown): void;
  /** Seconds to wait when this user is over the write limit, else 0. */
  limitWrite(): number;
}
export interface ZkSocial {
  handle(ctx: ZkRouteCtx): Promise<void>;
  /** GET /zk/markets: exactly the ZK_MARKETS list, params and mark freshness from chain, cached 10 s. Never throws. */
  marketsView(): Promise<unknown>;
  publicFeed(market: string | null): Promise<unknown>;
}

/** `markets`: the markets this server accepts, market account address -> coin label (ZK_MARKETS). Any other market's accounts are rejected and never listed. */
export function createZkSocial(o: { programId: string; cluster: "devnet" | "mainnet"; /** SOCIAL_DOMAIN, normalised: the domain the view-key text must name */ domain: string; store: SocialStore; fetchZkAccount: FetchZkAccount; fetchZkMarket?: FetchZkMarket; markets: ReadonlyMap<string, string>; now: () => number }): ZkSocial {
  const { store, now, markets } = o;
  /** The coins of the listed markets (ZK_MARKETS labels, upper case): a thesis may only be about one of these. */
  const listedCoins = new Set([...markets.values()].map((c) => c.toUpperCase()));

  /** Chain read with a safe failure: a generic 502 (the detail goes to the log, never the request). */
  async function readChain(account: string): Promise<ZkAccountView | null> {
    try { return await o.fetchZkAccount(account); }
    catch (e) {
      console.error(`[social] zk chain read failed: ${String((e as Error)?.message ?? e).split("\n")[0].slice(0, 200)}`);
      throw new HttpError(502, "chain_unavailable", "Could not read the chain. Try again shortly.");
    }
  }

  // Short-lived cache so the open feed cannot be used to hammer the RPC.
  const cache = new Map<string, { at: number; p: Promise<ZkAccountView | null> }>();
  function viewOf(account: string): Promise<ZkAccountView | null> {
    const t = now();
    const hit = cache.get(account);
    if (hit && t - hit.at < VIEW_TTL_MS) return hit.p;
    if (cache.size > 2_000) cache.clear();
    const p = readChain(account);
    cache.set(account, { at: t, p });
    p.catch(() => { if (cache.get(account)?.p === p) cache.delete(account); });
    return p;
  }

  const publicPosition = (p: ZkPosition) => ({ account: p.account, owner: p.owner, market: p.market, coin: p.coin, side: p.side, N: p.N, tier: p.tier, entryQ64: p.entryQ64, revealedAt: p.revealedAt });

  const normCoin = (v: unknown, code: string): string => {
    if (typeof v !== "string" || !COIN.test(v)) throw bad(code, "Invalid market.");
    return v.toUpperCase();
  };

  async function reveal(ctx: ZkRouteCtx) {
    const b = await ctx.readJson();
    onlyKeys(b, ["account", "posSecret", "side", "N", "salt", "signature"], "invalid_reveal");
    if (!isWallet(b.account)) throw bad("invalid_reveal", "Invalid reveal.");
    const account = b.account;
    const posSecret = bigField(b.posSecret, "invalid_reveal");
    const salt = bigField(b.salt, "invalid_reveal");
    const N = bigField(b.N, "invalid_reveal");
    if (posSecret >= FIELD_P || salt >= FIELD_P || N < 1n || N > U64_MAX) throw bad("invalid_reveal", "Invalid reveal.");
    if (b.side !== 0 && b.side !== 1) throw bad("invalid_reveal", "Invalid reveal.");
    const side = b.side as 0 | 1;
    const sig = decodeSignature(b.signature);
    if (!sig) throw bad("invalid_reveal", "Invalid reveal.");

    // 1. The wallet signed exactly this account, as its own position, public. Cheap, so it runs before any RPC read.
    if (!verifyEd25519(ctx.me, revealMessage(account, ctx.me), sig)) throw new HttpError(403, "bad_signature", "The reveal signature does not match this account and wallet.");
    // 2. The chain's view of the account.
    const v = await readChain(account);
    if (!v) throw new HttpError(404, "unknown_account", "No such position on chain.");
    const coin = markets.get(v.market);
    if (coin === undefined) throw new HttpError(400, "unknown_market", "That position is not in a market Ringside lists.");
    if (v.owner !== ctx.me) throw new HttpError(403, "not_owner", "This wallet does not own that position.");
    if (v.status === "pendingOpen" || v.entryQ64 <= 0n) throw new HttpError(409, "not_filled", "The position is not open yet.");
    // 3. The opening is the one the chain committed to.
    const { commitment } = await import("../zk/commit.js");
    let cm: bigint;
    try { cm = await commitment(posSecret, side, N, salt); } catch { throw new HttpError(500, "internal_error", "Internal error."); }
    const cmHex = cm.toString(16).padStart(64, "0");
    if (cmHex !== hexOf(v.commitment)) throw bad("opening_mismatch", "That opening does not match the position on chain.");

    const key = openingKey(v);
    store.addZkPosition({ account, owner: v.owner, market: v.market, coin, side, N: N.toString(), entryQ64: v.entryQ64.toString(), tier: v.tierIndex, revealedAt: now(), commitment: key });
    ctx.send(200, { ok: true, position: publicPosition(store.getZkPosition(account, key)!) });
  }

  async function thesis(ctx: ZkRouteCtx) {
    const b = await ctx.readJson();
    onlyKeys(b, ["coin", "text", "target", "invalidation", "account", "sealed"], "invalid_thesis");
    const coin = normCoin(b.coin, "invalid_thesis");
    if (!listedCoins.has(coin)) throw bad("unknown_market", "That market is not one Ringside lists.");
    if (typeof b.text !== "string") throw bad("invalid_thesis", `A thesis is 1 to ${MAX_THESIS_CHARS} characters.`);
    const text = clean(b.text);
    if (!text || cpLen(text) > MAX_THESIS_CHARS) throw bad("invalid_thesis", `A thesis is 1 to ${MAX_THESIS_CHARS} characters.`);
    const price = (k: "target" | "invalidation"): number | null => {
      const v = b[k];
      if (v === undefined) return null;
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > MAX_PRICE) throw bad("invalid_thesis", `${k} must be a positive number.`);
      return v;
    };
    const target = price("target"), invalidation = price("invalidation");
    let account: string | null = null, commitment: string | null = null;
    if (b.account !== undefined) {
      if (!isWallet(b.account)) throw bad("invalid_thesis", "Invalid account.");
      // The row must match what is on chain NOW: an account that was closed and reopened is no longer the position that was made public.
      const v = await viewOf(b.account);
      const pos = v ? store.getZkPosition(b.account, openingKey(v)) : null;
      if (!pos || pos.owner !== ctx.me) throw bad("account_not_public", "You can only cite a position of yours that you have made public.");
      if (pos.coin !== coin) throw bad("coin_mismatch", "The thesis market must match the position's market.");
      account = pos.account; commitment = pos.commitment;
    }
    let sealed: { account: string; commitment: string; hash: string } | null = null;
    if (b.sealed !== undefined) {
      if (account !== null) throw bad("invalid_thesis", "Cite a public position or back the thesis with a private one, not both.");
      const sb = b.sealed as Record<string, unknown> | null;
      if (!sb || typeof sb !== "object" || Array.isArray(sb)) throw bad("invalid_thesis", "Invalid sealed position.");
      onlyKeys(sb, ["account", "hash"], "invalid_thesis");
      if (!isWallet(sb.account) || typeof sb.hash !== "string" || !HASH_HEX.test(sb.hash)) throw bad("invalid_thesis", "Invalid sealed position.");
      // A live position of the author's, in this thesis's market, as the chain holds it now.
      const v = await readChain(sb.account);
      if (!v || v.owner !== ctx.me) throw bad("not_your_position", "You can only back a thesis with a position of yours.");
      const vcoin = markets.get(v.market);
      if (vcoin === undefined || vcoin.toUpperCase() !== coin) throw bad("coin_mismatch", "The thesis market must match the position's market.");
      if (v.status !== "open" || v.entryQ64 <= 0n) throw bad("not_open", "Only an open position can back a thesis.");
      sealed = { account: sb.account, commitment: openingKey(v), hash: sb.hash };
    }
    // Spam limits: a thesis needs a public position behind it, and a wallet posts at most THESES_PER_DAY a day.
    // A thesis backed by a live sealed position has an on-chain position behind it too, without making anything public.
    if (!sealed && store.countZkPositionsByOwner(ctx.me) < 1) throw new HttpError(403, "no_public_position", "Make a position public, or back the thesis with one of your open positions, before posting.");
    if (store.countZkThesesSince(ctx.me, now() - DAY_MS) >= THESES_PER_DAY) throw new HttpError(429, "thesis_limit", `You can post ${THESES_PER_DAY} theses a day. Try again later.`);
    const id = store.addZkThesis({ wallet: ctx.me, coin, text, target, invalidation, account, createdAt: now(), commitment, sealedAccount: sealed?.account ?? null, sealedCommitment: sealed?.commitment ?? null, sealedHash: sealed?.hash ?? null });
    ctx.send(200, { ok: true, id });
  }

  async function proveThesis(ctx: ZkRouteCtx) {
    const b = await ctx.readJson();
    onlyKeys(b, ["id", "side", "nonce", "posSecret", "N", "salt"], "invalid_proof");
    if (typeof b.id !== "number" || !Number.isSafeInteger(b.id) || b.id < 1) throw bad("invalid_proof", "Invalid proof.");
    if (b.side !== 0 && b.side !== 1) throw bad("invalid_proof", "Invalid proof.");
    if (typeof b.nonce !== "string" || !NONCE_HEX.test(b.nonce)) throw bad("invalid_proof", "Invalid proof.");
    const posSecret = bigField(b.posSecret, "invalid_proof"), salt = bigField(b.salt, "invalid_proof"), N = bigField(b.N, "invalid_proof");
    if (posSecret >= FIELD_P || salt >= FIELD_P || N < 1n || N > U64_MAX) throw bad("invalid_proof", "Invalid proof.");
    const side = b.side as 0 | 1;
    const t = store.getZkThesis(b.id);
    if (!t || t.wallet !== ctx.me || !t.sealedAccount || !t.sealedHash || !t.sealedCommitment) throw new HttpError(404, "no_sealed_thesis", "No sealed thesis of yours with that id.");
    if (t.provedSide !== null && t.provedSide !== undefined) throw new HttpError(409, "already_proved", "That thesis is already proved.");
    // 1. The side is the one sealed at posting. Cheap, so before any RPC read.
    if (sealHash(t.sealedAccount, side, b.nonce) !== t.sealedHash) throw bad("seal_mismatch", "That side does not match the sealed thesis.");
    // 2. The same position is still on chain, and it has closed: the side is only shown once the trade is over.
    const v = await readChain(t.sealedAccount);
    if (!v || openingKey(v) !== t.sealedCommitment) throw new HttpError(409, "position_gone", "The sealed position is no longer on chain, so the thesis cannot be proved.");
    if (v.status !== "closed" && v.status !== "forfeited" && v.status !== "done") throw new HttpError(409, "still_open", "The side is only shown after the position closes.");
    // 3. The side is the position's real side: the opening matches the commitment it held at posting.
    const { commitment } = await import("../zk/commit.js");
    let cm: bigint;
    try { cm = await commitment(posSecret, side, N, salt); } catch { throw new HttpError(500, "internal_error", "Internal error."); }
    if (cm.toString(16).padStart(64, "0") !== hexOf(v.commitment)) throw bad("opening_mismatch", "That opening does not match the sealed position.");
    if (!store.setZkThesisProved(t.id, side, now())) throw new HttpError(409, "already_proved", "That thesis is already proved.");
    ctx.send(200, { ok: true, side });
  }

  async function prefs(ctx: ZkRouteCtx) {
    if (ctx.method === "GET") return ctx.send(200, { showPnl: store.getZkShowPnl(ctx.me) });
    const b = await ctx.readJson();
    onlyKeys(b, ["showPnl"], "invalid_prefs");
    if (typeof b.showPnl !== "boolean") throw bad("invalid_prefs", "showPnl must be a boolean.");
    store.setZkShowPnl(ctx.me, b.showPnl);
    ctx.send(200, { showPnl: b.showPnl });
  }

  async function publicFeed(market: string | null) {
    const coin = market === null || market === "" ? null : normCoin(market, "invalid_market");
    const rows = store.listZkPositions(coin, FEED_POSITIONS);
    const views: (ZkAccountView | null | undefined)[] = [];
    for (let i = 0; i < rows.length; i += FETCH_BATCH) {
      views.push(...(await Promise.all(rows.slice(i, i + FETCH_BATCH).map((r) => viewOf(r.account).catch(() => undefined)))));
    }
    const shows = new Map<string, boolean>();
    const showPnl = (w: string) => { if (!shows.has(w)) shows.set(w, store.getZkShowPnl(w)); return shows.get(w)!; };
    const positions = rows.flatMap((r, i) => {
      // A row of a market that is no longer listed (one of an older program, say) is left out even when its account cannot be found.
      if (!markets.has(r.market)) return [];
      const v = views[i];
      // A row is only shown while the chain still holds the position it was verified against: an account closed and reopened (same address, new
      // commitment) or a market no longer listed is dropped, so an old public position is never attached to a new one.
      if (v && (openingKey(v) !== r.commitment || !markets.has(v.market))) return [];
      return [feedRow(r, v)];
    });
    function feedRow(r: ZkPosition, v: ZkAccountView | null | undefined) {
      const base = publicPosition(r);
      if (!v) return { ...base, status: "unknown", pnlHidden: false };
      const N = BigInt(r.N), E = BigInt(r.entryQ64);
      const settled = v.status === "closed" || v.status === "forfeited" || v.status === "done";
      // An outdated position is never paid its PnL. A Done one may have been settled before the upgrade.
      if (v.outdated && v.status !== "done") return { ...base, status: v.status, pnlHidden: false };
      if (!settled) {
        return { ...base, status: v.status, markQ64: v.markQ64.toString(), pnlHidden: false, ...(v.markQ64 > 0n ? { livePnl: quantoPnl(r.side, N, E, v.markQ64).toString() } : {}) };
      }
      const show = showPnl(r.owner);
      // close_mark_q64 is read only once settled: while pending it holds a publish time (P0), and a refunded request leaves it 0 (OC-07).
      return { ...base, status: v.status, pnlHidden: !show, ...(show && v.closeMarkQ64 > 0n ? { closedPnl: quantoPnl(r.side, N, E, v.closeMarkQ64).toString() } : {}) };
    }
    // Only theses about a listed market: one posted before a market was delisted is hidden, as its positions are.
    const thesisRows = store.listZkTheses(coin, FEED_THESES);
    const complete = rows.length < FEED_POSITIONS && thesisRows.length < FEED_THESES;
    const theses = thesisRows.filter((t) => listedCoins.has(t.coin.toUpperCase()));
    const cited = new Map<string, ZkAccountView | null | undefined>();
    const accts = [...new Set(theses.map((t) => t.account).filter((a): a is string => !!a))];
    for (let i = 0; i < accts.length; i += FETCH_BATCH) {
      await Promise.all(accts.slice(i, i + FETCH_BATCH).map(async (a) => { cited.set(a, await viewOf(a).catch(() => undefined)); }));
    }
    // A thesis stays, but its citation is hidden unless the cited account still holds the commitment that was public when it was posted.
    const out = theses.map(({ commitment, sealedAccount, sealedCommitment: _sc, sealedHash: _sh, provedSide, provedAt, ...rest }) => {
      // A sealed thesis shows the position it is backed by, and its side only once proved after close. The hash and commitment stay on the server.
      const sealed = sealedAccount ? { account: sealedAccount, proved: provedSide === 0 || provedSide === 1 ? { side: provedSide, at: provedAt ?? 0 } : null } : null;
      const t = { ...rest, sealed };
      if (!t.account) return t;
      const v = cited.get(t.account);
      return v && commitment !== null && openingKey(v) === commitment ? t : { ...t, account: null };
    });
    return { positions, theses: out, complete };
  }

  async function viewKey(ctx: ZkRouteCtx) {
    if (ctx.method === "GET") {
      const wallet = new URL(ctx.req.url ?? "/", "http://local").searchParams.get("wallet");
      if (!isWallet(wallet)) throw bad("invalid_wallet", "Invalid wallet.");
      const k = store.getZkViewKey(wallet); // a key stored without a signature reads as missing
      return ctx.send(200, { wallet, viewKey: k?.viewKey ?? null, signature: k?.signature ?? null });
    }
    const b = await ctx.readJson();
    onlyKeys(b, ["viewKey", "signature"], "invalid_view_key");
    const key = b64Bytes(b.viewKey, VIEW_KEY_BYTES);
    if (!key) throw bad("invalid_view_key", "Invalid view key.");
    // OC-02: the key is stored only with the wallet's own signature over it, so a reader can check it was not swapped.
    const sig = b64Bytes(b.signature, 64);
    if (!sig) throw bad("invalid_view_key_signature", "The view key needs the wallet's signature.");
    const text = viewKeyMessage(o.domain, o.programId, o.cluster, ctx.me, Buffer.from(key, "base64"));
    if (!verifyEd25519(ctx.me, text, Buffer.from(sig, "base64"))) throw bad("invalid_view_key_signature", "The view key's signature does not match this wallet.");
    store.setZkViewKey(ctx.me, key, sig, now());
    ctx.send(200, { ok: true });
  }

  async function share(ctx: ZkRouteCtx) {
    const b = await ctx.readJson();
    onlyKeys(b, ["account", "viewer", "box"], "invalid_share");
    if (!isWallet(b.account) || !isWallet(b.viewer)) throw bad("invalid_share", "Invalid share.");
    const box = b64Bytes(b.box, SHARE_BOX_BYTES);
    if (!box) throw bad("invalid_share", "Invalid share.");
    const account = b.account, viewer = b.viewer;
    if (viewer === ctx.me) throw bad("self_share", "You can already see your own positions.");
    if (!store.getZkViewKey(viewer)) throw new HttpError(409, "no_view_key", "That wallet has not set up private viewing yet. It needs to unlock its private positions on the Ringside page once.");
    const v = await readChain(account);
    if (!v) throw new HttpError(404, "unknown_account", "No such position on chain.");
    const coin = markets.get(v.market);
    if (coin === undefined) throw new HttpError(400, "unknown_market", "That position is not in a market Ringside lists.");
    if (v.owner !== ctx.me) throw new HttpError(403, "not_owner", "This wallet does not own that position.");
    const existing = store.listZkShares("owner", ctx.me, MAX_SHARES_PER_OWNER + 1).some((x) => x.account === account);
    if (!existing && store.countZkSharesByOwner(ctx.me) >= MAX_SHARES_PER_OWNER) throw new HttpError(429, "share_limit", `You can share up to ${MAX_SHARES_PER_OWNER} positions at once. Stop sharing one first.`);
    store.putZkShare({ account, owner: ctx.me, viewer, market: v.market, coin, commitment: openingKey(v), box, sharedAt: now() });
    ctx.send(200, { ok: true });
  }

  async function unshare(ctx: ZkRouteCtx) {
    const b = await ctx.readJson();
    onlyKeys(b, ["account"], "invalid_share");
    if (!isWallet(b.account)) throw bad("invalid_share", "Invalid share.");
    ctx.send(200, { ok: true, removed: store.deleteZkShare(b.account, ctx.me) });
  }

  async function shares(ctx: ZkRouteCtx) {
    const received = store.listZkShares("viewer", ctx.me, SHARES_LIST);
    const given = store.listZkShares("owner", ctx.me, SHARES_LIST);
    // A box is only handed out while the account still holds the commitment it was sealed for, in a market still listed. An account the chain
    // cannot be read for right now is skipped this time (not dropped), so a viewer never gets a box for a position that has since changed.
    const live: ZkShare[] = [];
    for (let i = 0; i < received.length; i += FETCH_BATCH) {
      const chunk = received.slice(i, i + FETCH_BATCH);
      const views = await Promise.all(chunk.map((r) => viewOf(r.account).catch(() => undefined)));
      chunk.forEach((r, j) => { const v = views[j]; if (v && openingKey(v) === r.commitment && v.owner === r.owner && markets.has(v.market)) live.push(r); });
    }
    ctx.send(200, {
      received: live.map((r) => ({ account: r.account, owner: r.owner, market: r.market, coin: r.coin, box: r.box, sharedAt: r.sharedAt })),
      given: given.map((r) => ({ account: r.account, viewer: r.viewer, coin: r.coin, sharedAt: r.sharedAt })),
    });
  }

  // The markets list: one chain read per listed market, shared by every caller for MARKETS_TTL_MS. A failed read makes only that entry unavailable
  // (the exception text goes nowhere: an RPC error can carry the endpoint's key).
  let marketsCache: { at: number; p: Promise<unknown> } | null = null;
  async function readMarketEntry(address: string, coin: string) {
    const off = { id: null, coin, address, available: false, params: null, mark: null, privacy: null };
    if (!o.fetchZkMarket) return off;
    try {
      const m = await o.fetchZkMarket(address);
      if (!m) return off;
      const age = m.currentSlot > m.markSlot ? m.currentSlot - m.markSlot : 0n;
      return {
        id: m.id, coin, address, available: true,
        params: {
          maxLev: m.maxLev, maintBps: m.maintBps, bandBps: m.bandBps, graceSlots: Number(m.graceSlots), maxMarkAgeSlots: Number(m.maxMarkAgeSlots),
          rangeWidthsBps: [...m.rangeWidthsBps], maxNotional: m.maxNotional.toString(), tiers: m.tiers.map(String), openFee: m.openFee.toString(), closeFee: m.closeFee.toString(),
        },
        mark: {
          markQ64: m.markQ64.toString(), markSlot: Number(m.markSlot), currentSlot: Number(m.currentSlot), ageSlots: Number(age), ageSecs: Math.round(Number(age) * SLOT_SECS),
          fresh: m.markSlot > 0n && m.markQ64 > 0n && age <= m.maxMarkAgeSlots,
        },
        privacy: privacyMeter(m.openAccounts, m.minPrivatePositions),
      };
    } catch {
      console.error("[social] zk market read failed");
      return off;
    }
  }
  function marketsView(): Promise<unknown> {
    const t = now();
    if (marketsCache && t - marketsCache.at < MARKETS_TTL_MS) return marketsCache.p;
    const p = Promise.all([...markets].map(([address, coin]) => readMarketEntry(address, coin))).then((list) => ({ markets: list, programId: o.programId, cluster: o.cluster, domain: o.domain }));
    marketsCache = { at: t, p };
    return p;
  }

  return {
    publicFeed,
    marketsView,
    async handle(ctx) {
      const { path, method } = ctx;
      try {
        if (path === "/zk/prefs") {
          if (method !== "GET" && method !== "POST") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
          if (method === "POST" && ctx.limitWrite()) throw new HttpError(429, "rate_limited", "Too many requests.");
          return await prefs(ctx);
        }
        if (path === "/zk/viewkey") {
          if (method !== "GET" && method !== "POST") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
          if (method === "POST" && ctx.limitWrite()) throw new HttpError(429, "rate_limited", "Too many requests.");
          return await viewKey(ctx);
        }
        if (path === "/zk/shares") {
          if (method !== "GET") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
          return await shares(ctx);
        }
        if (path === "/zk/share" || path === "/zk/unshare") {
          if (method !== "POST") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
          if (ctx.limitWrite()) throw new HttpError(429, "rate_limited", "Too many requests.");
          return await (path === "/zk/share" ? share(ctx) : unshare(ctx));
        }
        if (path === "/zk/reveal" || path === "/zk/thesis" || path === "/zk/thesis/prove") {
          if (method !== "POST") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
          if (ctx.limitWrite()) throw new HttpError(429, "rate_limited", "Too many requests.");
          return await (path === "/zk/reveal" ? reveal(ctx) : path === "/zk/thesis" ? thesis(ctx) : proveThesis(ctx));
        }
        throw new HttpError(404, "not_found", "Not found.");
      } catch (e) {
        if (e instanceof HttpError) throw e;
        // Unexpected: log only the error type. The message of a parsing or crypto error can carry request values (a posSecret), so it is dropped.
        console.error(`[social] zk route error: ${(e as Error)?.name ?? "Error"}`);
        throw new HttpError(500, "internal_error", "Internal error.");
      }
    },
  };
}
