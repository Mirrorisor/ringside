/**
 * Social side of the pilot page: a small client for the social server's /zk routes and the pure state it drives (PnL toggle, make-public confirm,
 * public feed). No DOM here. The one place a position's secret leaves the device is `reveal()`, and the page only calls it after the user's
 * in-page confirmation; nothing here logs, stores or keeps a secret (it is a parameter, used for one request body, then dropped).
 */
import { revealMessage } from "../revealmsg.js";
import { verifyViewKey, viewKeyFingerprint, viewKeyMessage } from "../viewkeymsg.js";

export interface FeedPosition {
  account: string; owner: string; market: string; coin: string; side: number; N: string; tier: number; entryQ64: string; revealedAt: number;
  status: string; pnlHidden: boolean; markQ64?: string; livePnl?: string; closedPnl?: string;
}
export interface FeedThesis {
  id: number; wallet: string; coin: string; text: string; target: number | null; invalidation: number | null; account: string | null; createdAt: number;
  /** Backed by one of the author's private positions; its side is shown only once proved after the position closed. */
  sealed?: { account: string; proved: { side: number; at: number } | null } | null;
}
/** What `proveThesis` sends: the seal's side and nonce, and the position's opening (checked against the chain and dropped by the server). */
export interface ThesisProof { id: number; side: 0 | 1; nonce: string; posSecret: bigint; N: bigint; salt: bigint }
export interface Feed {
  positions: FeedPosition[];
  theses: FeedThesis[];
  /** True when neither list reached the server's limit, so what is not listed does not exist. */
  complete?: boolean;
}

export class SocialError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown> }>;
/** `domain` is the page's own `location.host`: the only domain a sign-in text may name. */
export interface SocialApiOptions { base: string; domain: string; fetch?: Fetch; sign(message: string): Promise<Uint8Array> }
/** What the view-key text names: the program, the cluster and the wallet whose key it is. */
export interface ViewKeyContext { domain: string; programId: string; cluster: "devnet" | "mainnet"; wallet: string }
/** What the social service says it checks view keys against (GET /zk/markets). */
export interface ZkServerInfo { programId: string; cluster: string; domain: string }

/** Null when the service's program, cluster and domain are the page's own; else the plain reason nothing should be signed. */
export function viewKeyConfigProblem(info: ZkServerInfo | null, mine: { domain: string; programId: string; cluster: string }): string | null {
  if (!info) return "Could not confirm the social service's settings, so nothing was signed. Try again in a moment.";
  if (info.programId !== mine.programId || info.cluster !== mine.cluster || info.domain !== mine.domain)
    return "The social service and this page are set up for a different program, network or website, so private viewing can't be set up. Nothing was signed.";
  return null;
}
export interface RevealOpening { account: string; posSecret: bigint; side: 0 | 1; N: bigint; salt: bigint }

const ISO = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z";
const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * True only for the social server's own sign-in text for `wallet` (the exact lines `src/social/siws.ts` `buildMessage` writes) whose domain is
 * exactly `expectedDomain` (the page's `location.host`), so the page
 * never signs anything else in its name. In particular the wallet's private-positions message, whose signature is the master secret of
 * every position, can never pass: a compromised or misconfigured social service cannot get it signed through this path.
 */
export function isSocialSignIn(message: unknown, wallet: string, expectedDomain: string): boolean {
  if (typeof message !== "string" || message.length > 1024) return false;
  if (typeof expectedDomain !== "string" || !/^[^\s/]{1,253}$/.test(expectedDomain)) return false;
  const re = new RegExp(
    "^" + escapeRe(expectedDomain) + " wants you to sign in with your Solana account:\n" + escapeRe(wallet) + "\n\n" +
      "Sign in to Ringside\\. This request will not trigger a transaction or cost any fee\\.\n\n" +
      "Nonce: [0-9a-f]{32}\nIssued At: " + ISO + "\nExpiration Time: " + ISO + "$",
  );
  return re.test(message);
}

const b64 = (u: Uint8Array) => { let s = ""; for (const b of u) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (v: string): Uint8Array | null => { try { return Uint8Array.from(atob(v), (c) => c.charCodeAt(0)); } catch { return null; } };

/** A box someone shared with this wallet, not yet opened. */
export interface ReceivedShareBox { account: string; owner: string; coin: string; box: Uint8Array; sharedAt: number }
/** A position someone shared with this wallet, opened on this device with its view key. Memory only. */
export interface ReceivedShare { account: string; owner: string; coin: string; side: number; N: bigint; tierIndex: number; sharedAt: number }
/** Who this wallet shared one of its positions with. */
export interface GivenShare { account: string; viewer: string; sharedAt: number; /** First 8 hex of SHA-256 over the viewer's verified view key, when known. */ fingerprint?: string }

/** `sign(message)` is the wallet's signMessage for the connected wallet. The session token lives in this object (memory only). */
export function createSocialApi(o: SocialApiOptions) {
  const f: Fetch = o.fetch ?? ((url, init) => fetch(url, init));
  let token: string | null = null;
  async function call(method: string, path: string, body?: unknown, auth = true): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (auth) { if (!token) throw new SocialError(401, "no_session", "Sign in to the social service first."); headers.authorization = `Bearer ${token}`; }
    let r;
    try { r = await f(`${o.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch { throw new SocialError(0, "network", "Could not reach the social service."); }
    let j: unknown = null;
    try { j = await r.json(); } catch { /* no body */ }
    if (r.status >= 400) {
      const e = (j as { error?: { code?: string; message?: string } } | null)?.error;
      if (r.status === 401) token = null;
      // Only the server's own fixed message is shown; never anything built from what we sent.
      throw new SocialError(r.status, e?.code ?? "error", e?.message ?? "The social service refused the request.");
    }
    return j;
  }
  return {
    get signedIn() { return token !== null; },
    signOut() { token = null; },
    async signIn(wallet: string): Promise<void> {
      const n = (await call("POST", "/auth/nonce", { wallet }, false)) as { message: string };
      // Refused before any wallet prompt: only the social service's own sign-in text for this wallet and this page's own domain is ever signed here.
      if (!isSocialSignIn(n?.message, wallet, o.domain)) throw new SocialError(0, "unexpected_signin", "The social service asked to sign an unexpected message, so nothing was signed.");
      const sig = await o.sign(n.message);
      const v = (await call("POST", "/auth/verify", { wallet, message: n.message, signature: b64(sig) }, false)) as { token: string };
      token = v.token;
    },
    async prefs(): Promise<boolean> { return ((await call("GET", "/zk/prefs")) as { showPnl: boolean }).showPnl; },
    async setShowPnl(showPnl: boolean): Promise<boolean> { return ((await call("POST", "/zk/prefs", { showPnl })) as { showPnl: boolean }).showPnl; },
    /** Makes one position public, permanently. Signs `Ringside reveal v1 ...` with the wallet, then sends the opening. Call only after the user confirmed. */
    async reveal(owner: string, x: RevealOpening): Promise<void> {
      if (!token) throw new SocialError(401, "no_session", "Sign in to the social service first."); // before any wallet prompt
      const signature = b64(await o.sign(revealMessage(x.account, owner)));
      await call("POST", "/zk/reveal", { account: x.account, posSecret: x.posSecret.toString(), side: x.side, N: x.N.toString(), salt: x.salt.toString(), signature });
    },
    async thesis(t: { coin: string; text: string; target?: number; invalidation?: number; account?: string; sealed?: { account: string; hash: string } }): Promise<void> { await call("POST", "/zk/thesis", t); },
    /** Opens a sealed thesis after its position closed. Call only from the user's own button. */
    async proveThesis(p: ThesisProof): Promise<void> {
      await call("POST", "/zk/thesis/prove", { id: p.id, side: p.side, nonce: p.nonce, posSecret: p.posSecret.toString(), N: p.N.toString(), salt: p.salt.toString() });
    },
    async feed(coin: string): Promise<Feed> { return (await call("GET", `/zk/public?market=${encodeURIComponent(coin)}`, undefined, false)) as Feed; },
    /** Publishes this wallet's view key (the public half only) with the wallet's own signature over it, so a reader can check the server did not swap it. */
    async publishViewKey(viewKey: Uint8Array, v: ViewKeyContext): Promise<void> {
      // Before any wallet prompt: the service must expect this page's own program, cluster and domain, else its check would fail every time.
      const info = (await call("GET", "/zk/markets", undefined, false).catch(() => null)) as Partial<ZkServerInfo> | null;
      const problem = viewKeyConfigProblem(info && typeof info.programId === "string" && typeof info.cluster === "string" && typeof info.domain === "string" ? (info as ZkServerInfo) : null, v);
      if (problem) throw new SocialError(0, "view_key_config", problem);
      const signature = await o.sign(viewKeyMessage(v.domain, v.programId, v.cluster, v.wallet, viewKey));
      await call("POST", "/zk/viewkey", { viewKey: b64(viewKey), signature: b64(signature) });
    },
    /**
     * The view key `wallet` published, checked against `wallet`'s own signature, or null when it published none (or only an unsigned one, which counts as none).
     * Throws a SocialError("bad_view_key") when the server returned a key whose signature does not verify: the caller must not seal to it.
     */
    async viewKeyOf(wallet: string, v: Omit<ViewKeyContext, "wallet">): Promise<{ key: Uint8Array; fingerprint: string } | null> {
      const r = (await call("GET", `/zk/viewkey?wallet=${encodeURIComponent(wallet)}`)) as { viewKey: string | null; signature?: string | null };
      if (typeof r?.viewKey !== "string") return null;
      const k = unb64(r.viewKey);
      if (!k || k.length !== 32) return null;
      const sig = typeof r.signature === "string" ? unb64(r.signature) : null;
      if (!sig) return null; // unsigned: treated as missing
      if (!verifyViewKey({ domain: v.domain, programId: v.programId, cluster: v.cluster, wallet, viewKey: k, signature: sig }))
        throw new SocialError(0, "bad_view_key", "That wallet's view key could not be verified, so nothing was shared. Ask them to sign in again.");
      return { key: k, fingerprint: viewKeyFingerprint(k) };
    },
    /** Stores a box already sealed on this device for `viewer` (src/zk/share.ts). */
    async share(account: string, viewer: string, box: Uint8Array): Promise<void> { await call("POST", "/zk/share", { account, viewer, box: b64(box) }); },
    async unshare(account: string): Promise<boolean> { return ((await call("POST", "/zk/unshare", { account })) as { removed: boolean }).removed; },
    /** `givenComplete` is false when the list of who this wallet shares with was missing or had a row that could not be read. */
    async shares(): Promise<{ received: ReceivedShareBox[]; given: GivenShare[]; givenComplete: boolean }> {
      const r = (await call("GET", "/zk/shares")) as { received?: unknown[]; given?: unknown[] };
      const received = (r?.received ?? []).flatMap((x) => {
        const o = x as Record<string, unknown>;
        const box = typeof o.box === "string" ? unb64(o.box) : null;
        return box && typeof o.account === "string" && typeof o.owner === "string" && typeof o.coin === "string"
          ? [{ account: o.account, owner: o.owner, coin: o.coin, box, sharedAt: Number(o.sharedAt) || 0 }] : [];
      });
      const given = (r?.given ?? []).flatMap((x) => {
        const o = x as Record<string, unknown>;
        return typeof o.account === "string" && typeof o.viewer === "string" ? [{ account: o.account, viewer: o.viewer, sharedAt: Number(o.sharedAt) || 0 }] : [];
      });
      return { received, given, givenComplete: Array.isArray(r?.given) && given.length === r.given.length };
    },
  };
}
export type SocialApi = ReturnType<typeof createSocialApi>;

/**
 * Publishes this wallet's view key at most once per sign-in unless the user asks again (the "Set up private viewing" button): a declined or failed
 * attempt is never retried by the page's timers, so the wallet is not prompted every poll. `reset()` on sign-in and disconnect.
 */
export function createViewKeyPublisher(api: Pick<SocialApi, "viewKeyOf" | "publishViewKey">) {
  let attempted = false;
  let status: "unknown" | "ready" | "failed" = "unknown";
  let error: string | null = null;
  let inflight: Promise<"unknown" | "ready" | "failed"> | null = null;
  let gen = 0;
  let late = 0; // publishes of an earlier sign-in's key that finished after a reset: the service may hold that key again
  async function run(mine: Uint8Array, ctx: ViewKeyContext, g: number): Promise<"unknown" | "ready" | "failed"> {
    let st: "ready" | "failed", err: string | null = null, sent = false;
    const lateBefore = late;
    try {
      // A signed key the service already holds for this wallet, equal to ours, needs no new signature.
      const held = await api.viewKeyOf(ctx.wallet, ctx).catch(() => null);
      const is = (h: { key: Uint8Array } | null) => !!h && h.key.length === mine.length && h.key.every((b, i) => b === mine[i]);
      if (!is(held)) {
        await api.publishViewKey(mine, ctx);
        sent = true;
        // After the keys changed in this tab, "ready" is said only of what the service is seen to hold.
        if (g > 0 && !is(await api.viewKeyOf(ctx.wallet, ctx))) throw new Error("the service holds another key");
      }
      st = "ready";
    } catch (e) {
      st = "failed";
      const code = (e as SocialError)?.code;
      err = code === "invalid_view_key_signature"
        ? "The social service did not accept the view key's signature (it may be set up for a different network or website). Private viewing is off for now."
        : code === "view_key_config" ? (e as Error).message
        : "Private viewing could not be set up (the signature was declined or the service did not answer). Use the button to try again.";
    }
    if (g === gen) { status = st; error = err; inflight = null; } // a reset while waiting leaves the new sign-in's state alone
    else if (sent) late++;
    // A late publish may have replaced the current key: what was checked no longer stands, so look again at the next call.
    if ((g === gen ? late !== lateBefore : sent) && status === "ready") { status = "unknown"; attempted = false; }
    return g === gen ? status : "unknown";
  }
  return {
    get pending() { return inflight !== null; },
    get status() { return status; },
    get error() { return error; },
    reset() { gen++; attempted = false; status = "unknown"; error = null; inflight = null; },
    /** `manual` is true only for the user's own button. Returns the status after this call; prompts the wallet at most once per call that attempts. */
    ensure(mine: Uint8Array, ctx: ViewKeyContext, manual = false): Promise<"unknown" | "ready" | "failed"> {
      // A second call while a wallet prompt is pending (a fast double click) gets that same promise: never two prompts at once.
      if (inflight) return inflight;
      if (status === "ready") return Promise.resolve(status);
      if (attempted && !manual) return Promise.resolve(status);
      attempted = true;
      inflight = run(mine, ctx, gen);
      return inflight;
    },
  };
}

// ---- state ----------------------------------------------------------------------------------------------------------------
export interface SocialState {
  /** none: no social session yet; signing: waiting for the wallet; ready. */
  session: "none" | "signing" | "ready";
  showPnl: boolean;
  feed: Feed | null;
  /** The account whose "make public" confirmation is open (nothing is sent until the user confirms). */
  confirm: string | null;
  /** Accounts revealed in this session (before the feed catches up). */
  revealed: string[];
  busy: string | null;
  notice: string | null;
  error: string | null;
  /** The account whose "share with one wallet" form is open. */
  shareAsk: string | null;
  /** Positions shared with this wallet (opened on this device) and who this wallet shares with. Null until loaded. */
  received: ReceivedShare[] | null;
  given: GivenShare[];
  /** Fingerprint of this wallet's own published view key (to read out to someone who shares with it). */
  myFingerprint: string | null;
  /** Private viewing (the signed view key): unknown until tried; failed shows the reason and a retry button. */
  viewing: "unknown" | "ready" | "failed" | "pending";
  viewingError: string | null;
}
export type SocialEvent =
  | { type: "session"; session: SocialState["session"] }
  | { type: "prefs"; showPnl: boolean }
  | { type: "feed"; feed: Feed }
  | { type: "ask-reveal"; account: string }
  | { type: "cancel-reveal" }
  | { type: "revealed"; account: string }
  | { type: "busy"; label: string | null }
  | { type: "notice"; message: string }
  | { type: "error"; message: string }
  | { type: "ask-share"; account: string }
  | { type: "cancel-share" }
  | { type: "shares"; received: ReceivedShare[]; given: GivenShare[] }
  | { type: "shared"; account: string; viewer: string; at: number; fingerprint?: string }
  | { type: "my-fingerprint"; fingerprint: string | null }
  | { type: "viewing"; status: "unknown" | "ready" | "failed" | "pending"; error: string | null }
  | { type: "unshared"; account: string }
  | { type: "reset" };

export const initialSocial = (): SocialState => ({ session: "none", showPnl: false, feed: null, confirm: null, revealed: [], busy: null, notice: null, error: null, shareAsk: null, received: null, given: [], myFingerprint: null, viewing: "unknown", viewingError: null });

export function reduceSocial(s: SocialState, e: SocialEvent): SocialState {
  switch (e.type) {
    case "session": return { ...s, session: e.session, error: null };
    case "prefs": return { ...s, showPnl: e.showPnl };
    case "feed": return { ...s, feed: e.feed };
    case "ask-reveal": return { ...s, confirm: e.account, notice: null, error: null };
    case "cancel-reveal": return { ...s, confirm: null };
    case "revealed": return { ...s, confirm: null, busy: null, revealed: [...new Set([...s.revealed, e.account])], notice: "That position is now public." };
    case "busy": return { ...s, busy: e.label, error: null };
    case "notice": return { ...s, notice: e.message, error: null };
    case "error": return { ...s, busy: null, error: e.message };
    case "ask-share": return { ...s, shareAsk: e.account, notice: null, error: null };
    case "cancel-share": return { ...s, shareAsk: null };
    case "viewing": return { ...s, viewing: e.status, viewingError: e.error };
    case "my-fingerprint": return { ...s, myFingerprint: e.fingerprint };
    // The fingerprint is of the key a box was sealed to, known only from the share made in this session: a refresh keeps it, it is never re-read from the server.
    case "shares": return { ...s, received: e.received, given: e.given.map((g) => { const k = s.given.find((x) => x.account === g.account && x.viewer === g.viewer)?.fingerprint; return k ? { ...g, fingerprint: k } : g; }) };
    case "shared": return { ...s, shareAsk: null, busy: null, given: [{ account: e.account, viewer: e.viewer, sharedAt: e.at, ...(e.fingerprint ? { fingerprint: e.fingerprint } : {}) }, ...s.given.filter((g) => g.account !== e.account)], notice: "Shared. That wallet can now see this position's side and size." };
    case "unshared": return { ...s, busy: null, given: s.given.filter((g) => g.account !== e.account), notice: "Stopped sharing. That wallet will not get this position again, but it may have kept what it already saw." };
    case "reset": return { ...initialSocial(), feed: s.feed };
  }
}

/** Is this account public (listed in the feed, or revealed in this session)? */
export const isPublic = (s: SocialState, account: string): boolean => s.revealed.includes(account) || !!s.feed?.positions.some((p) => p.account === account);
/** The signed-in wallet's own public positions (for citing in a thesis). */
export const myPublic = (s: SocialState, owner: string | null): FeedPosition[] => (owner ? (s.feed?.positions ?? []).filter((p) => p.owner === owner) : []);

/** The fingerprint of the view key a position was shared to, or null when it is not known. */
export const sharedFingerprint = (s: SocialState, account: string): string | null => s.given.find((g) => g.account === account)?.fingerprint ?? null;

/** Who this position is shared with, or null. */
export const sharedWith = (s: SocialState, account: string): string | null => s.given.find((g) => g.account === account)?.viewer ?? null;

/** Checks the "share with" field: a wallet address that is not the owner's own. Returns the trimmed address or the reason. */
export function parseShareTarget(v: string, owner: string | null, isAddress: (a: string) => boolean): { ok: true; viewer: string } | { ok: false; reason: string } {
  const t = v.trim();
  if (!t) return { ok: false, reason: "Paste the wallet address to share with." };
  if (!isAddress(t)) return { ok: false, reason: "That is not a Solana wallet address." };
  if (owner && t === owner) return { ok: false, reason: "That is your own wallet." };
  return { ok: true, viewer: t };
}

/** Parses a thesis form: text 1..500 characters, optional positive numbers. Returns the request or the reason it is not valid. */
export function parseThesisForm(f: { coin: string; text: string; target: string; invalidation: string; account: string; seal?: string }): { ok: true; body: { coin: string; text: string; target?: number; invalidation?: number; account?: string; seal?: string } } | { ok: false; reason: string } {
  const text = f.text.trim();
  const n = [...text].length;
  if (n < 1) return { ok: false, reason: "Write your thesis first." };
  if (n > 500) return { ok: false, reason: `A thesis is at most 500 characters (this is ${n}).` };
  const num = (v: string, name: string): number | undefined | null => {
    const t = v.trim();
    if (!t) return undefined;
    const x = Number(t);
    return Number.isFinite(x) && x > 0 && x <= 1e12 ? x : null;
  };
  const target = num(f.target, "target"), invalidation = num(f.invalidation, "invalidation");
  if (target === null) return { ok: false, reason: "Target must be a positive number." };
  if (invalidation === null) return { ok: false, reason: "Invalidation must be a positive number." };
  if (f.account && f.seal) return { ok: false, reason: "Cite a public position or back the thesis with a private one, not both." };
  return { ok: true, body: { coin: f.coin, text, ...(target !== undefined ? { target } : {}), ...(invalidation !== undefined ? { invalidation } : {}), ...(f.account ? { account: f.account } : {}), ...(f.seal ? { seal: f.seal } : {}) } };
}
