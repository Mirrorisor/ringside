/** SQLite storage for the social backend (node:sqlite) and the SocialPort implementation. */
import { DatabaseSync } from "node:sqlite";
import type { RevocationPort } from "../session.js";
import type { CopyIntent, CopySettings, RiskFlag, SocialPort } from "./ports.js";

export const RISK_FLAGS: readonly RiskFlag[] = ["sniper", "bundle", "insider", "concentrated"];
const MAX_NOTIFICATIONS_PER_USER = 1_000;
const MAX_LIVE_NONCES_PER_WALLET = 5;
/** The `social_meta` key of the one-time "existing profiles become private" migration (docs/privacy.md). */
export const PRIVACY_MIGRATION = "privacy_v1_private_by_default";
/** A nonce younger than this is never evicted to make room; new requests are refused instead. */
export const NONCE_MIN_AGE_MS = 60_000;

/**
 * A profile. Private by default (see docs/privacy.md): `public` is an explicit opt-in that shows the display name, bio, avatar, wallet and
 * follower counts to others. `allowCopy` (only with `public`) lets followers copy the wallet's trades. `hideFromLeaderboard` keeps the wallet
 * off the paper leaderboard entirely (by default a private wallet is ranked under its season pseudonym).
 */
export interface Profile { wallet: string; displayName: string; bio: string; avatarUrl: string | null; public: boolean; allowCopy: boolean; hideFromLeaderboard: boolean }
export type FollowResult = "ok" | "limit" | "self";
export interface StoredNotification { seq: number; intent: CopyIntent }

/** A publicly revealed ZK position: public fields only (the opening's secret and salt are verified, then dropped). Bigints are decimal strings. */
export interface ZkPosition { account: string; owner: string; market: string; coin: string; side: number; N: string; entryQ64: string; tier: number; revealedAt: number; /** What this opening was verified against, as src/social/zk.ts writes it: the on-chain commitment and the account's creation slot. */ commitment: string }
export interface ZkThesis {
  id: number; wallet: string; coin: string; text: string; target: number | null; invalidation: number | null; account: string | null; createdAt: number;
  /** Commitment and creation slot of the cited position when the thesis was posted (null with no citation). */ commitment: string | null;
  /** A private position sealed to this thesis (src/zk/thesisseal.ts): its account, its commitment at posting and the side hash. Null when none. */
  sealedAccount?: string | null; sealedCommitment?: string | null; sealedHash?: string | null;
  /** The side proved after the sealed position closed (0 long, 1 short), and when. Null until proved. */
  provedSide?: number | null; provedAt?: number | null;
}
interface ThesisRow {
  id: number; wallet: string; coin: string; text: string; target: number | null; invalidation: number | null; account: string | null; created_at: number; commitment: string | null;
  sealed_account: string | null; sealed_commitment: string | null; sealed_hash: string | null; proved_side: number | null; proved_at: number | null;
}
const zkThesis = (r: ThesisRow): ZkThesis => ({
  id: r.id, wallet: r.wallet, coin: r.coin, text: r.text, target: r.target, invalidation: r.invalidation, account: r.account, createdAt: r.created_at, commitment: r.commitment ?? null,
  sealedAccount: r.sealed_account ?? null, sealedCommitment: r.sealed_commitment ?? null, sealedHash: r.sealed_hash ?? null, provedSide: r.proved_side ?? null, provedAt: r.proved_at ?? null,
});
/** A position sealed to one viewer's view key (src/zk/share.ts). `box` is base64; the server cannot open it. */
export interface ZkShare { account: string; owner: string; viewer: string; market: string; coin: string; /** On-chain commitment and creation slot when shared: a share applies to that account only. */ commitment: string; box: string; sharedAt: number }
interface ZkRow { account: string; owner: string; market: string; coin: string; side: number; n: string; entry_q64: string; tier: number; revealed_at: number; commitment: string }
const zkPos = (r: ZkRow): ZkPosition => ({ account: r.account, owner: r.owner, market: r.market, coin: r.coin, side: r.side, N: r.n, entryQ64: r.entry_q64, tier: r.tier, revealedAt: r.revealed_at, commitment: r.commitment });

export class SocialStore implements SocialPort, RevocationPort {
  private db: DatabaseSync;
  private listeners = new Set<(follower: string, n: StoredNotification) => void>();

  constructor(path = ":memory:", private maxFollows = 500) {
    this.db = new DatabaseSync(path);
    // zk_positions before it was keyed by (account, commitment): keep the old table aside (unused), start the new one empty. Old rows have no commitment to check.
    const zkCols = (this.db.prepare("PRAGMA table_info(zk_positions)").all() as { name: string }[]).map((c) => c.name);
    if (zkCols.length && !zkCols.includes("commitment")) {
      this.db.exec("DROP TRIGGER IF EXISTS zk_positions_no_delete; DROP INDEX IF EXISTS zk_positions_coin; DROP INDEX IF EXISTS zk_positions_owner; ALTER TABLE zk_positions RENAME TO zk_positions_v1");
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, wallet TEXT NOT NULL, message TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, issued_at INTEGER NOT NULL DEFAULT 0, ip_hash TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS users (wallet TEXT PRIMARY KEY, first_seen INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS users_first_seen ON users (first_seen);
      CREATE TABLE IF NOT EXISTS revocations (user TEXT PRIMARY KEY, before INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS profiles (wallet TEXT PRIMARY KEY, display_name TEXT NOT NULL, bio TEXT NOT NULL, avatar_url TEXT, public INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS follows (id INTEGER PRIMARY KEY AUTOINCREMENT, follower TEXT NOT NULL, leader TEXT NOT NULL, UNIQUE (follower, leader));
      CREATE INDEX IF NOT EXISTS follows_leader ON follows (leader, id);
      CREATE TABLE IF NOT EXISTS copy_settings (follower TEXT NOT NULL, leader TEXT NOT NULL, json TEXT NOT NULL, enabled INTEGER NOT NULL, PRIMARY KEY (follower, leader));
      CREATE INDEX IF NOT EXISTS copy_leader ON copy_settings (leader, enabled);
      CREATE TABLE IF NOT EXISTS notifications (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, follower TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS notif_follower ON notifications (follower, seq);
      CREATE TABLE IF NOT EXISTS zk_prefs (wallet TEXT PRIMARY KEY, show_pnl INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS zk_positions (seq INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, owner TEXT NOT NULL, market TEXT NOT NULL, coin TEXT NOT NULL,
        side INTEGER NOT NULL, n TEXT NOT NULL, entry_q64 TEXT NOT NULL, tier INTEGER NOT NULL, revealed_at INTEGER NOT NULL, commitment TEXT NOT NULL, UNIQUE (account, commitment));
      CREATE INDEX IF NOT EXISTS zk_positions_coin ON zk_positions (coin, seq);
      CREATE INDEX IF NOT EXISTS zk_positions_owner ON zk_positions (owner);
      CREATE TRIGGER IF NOT EXISTS zk_positions_no_delete BEFORE DELETE ON zk_positions BEGIN SELECT RAISE(ABORT, 'a public reveal is permanent'); END;
      CREATE TABLE IF NOT EXISTS zk_theses (id INTEGER PRIMARY KEY AUTOINCREMENT, wallet TEXT NOT NULL, coin TEXT NOT NULL, text TEXT NOT NULL, target REAL, invalidation REAL, account TEXT, created_at INTEGER NOT NULL, commitment TEXT);
      CREATE INDEX IF NOT EXISTS zk_theses_coin ON zk_theses (coin, id);
      CREATE TABLE IF NOT EXISTS zk_viewkeys (wallet TEXT PRIMARY KEY, view_key TEXT NOT NULL, updated_at INTEGER NOT NULL, view_sig TEXT);
      CREATE TABLE IF NOT EXISTS zk_shares (account TEXT PRIMARY KEY, owner TEXT NOT NULL, viewer TEXT NOT NULL, market TEXT NOT NULL, coin TEXT NOT NULL,
        commitment TEXT NOT NULL, box TEXT NOT NULL, shared_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS zk_shares_viewer ON zk_shares (viewer, shared_at);
      CREATE INDEX IF NOT EXISTS zk_shares_owner ON zk_shares (owner, shared_at);
    `);
    const cols = (this.db.prepare("PRAGMA table_info(nonces)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("issued_at")) this.db.exec("ALTER TABLE nonces ADD COLUMN issued_at INTEGER NOT NULL DEFAULT 0");
    const thesisCols = (this.db.prepare("PRAGMA table_info(zk_theses)").all() as { name: string }[]).map((c) => c.name);
    if (!thesisCols.includes("commitment")) this.db.exec("ALTER TABLE zk_theses ADD COLUMN commitment TEXT");
    for (const [c, t] of [["sealed_account", "TEXT"], ["sealed_commitment", "TEXT"], ["sealed_hash", "TEXT"], ["proved_side", "INTEGER"], ["proved_at", "INTEGER"]] as const) {
      if (!thesisCols.includes(c)) this.db.exec(`ALTER TABLE zk_theses ADD COLUMN ${c} ${t}`);
    }
    // OC-02: a view key is only used with the wallet's signature over it. Keys stored before the column existed have none and read as missing.
    const vkCols = (this.db.prepare("PRAGMA table_info(zk_viewkeys)").all() as { name: string }[]).map((c) => c.name);
    if (!vkCols.includes("view_sig")) this.db.exec("ALTER TABLE zk_viewkeys ADD COLUMN view_sig TEXT");
    if (!cols.includes("ip_hash")) this.db.exec("ALTER TABLE nonces ADD COLUMN ip_hash TEXT NOT NULL DEFAULT ''");
    this.migratePrivacy();
  }

  /**
   * How many existing profiles the one-time privacy migration (PRIVACY_MIGRATION) turned private when this store opened; 0 when it had
   * already run or there was nothing to change. The social process logs it once.
   */
  migratedToPrivate = 0;

  /**
   * Private by default (docs/privacy.md). Adds `allow_copy` and `hide_board`, then, once per database (marked in `social_meta`), sets every
   * existing profile to private: the old default was public and the table cannot tell a deliberate "public" from the default one, so
   * nobody stays visible without opting in again. Runs in one transaction; a crash before COMMIT runs it again on the next start.
   */
  private migratePrivacy() {
    this.db.exec("CREATE TABLE IF NOT EXISTS social_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const pcols = (this.db.prepare("PRAGMA table_info(profiles)").all() as { name: string }[]).map((c) => c.name);
    if (!pcols.includes("allow_copy")) this.db.exec("ALTER TABLE profiles ADD COLUMN allow_copy INTEGER NOT NULL DEFAULT 0");
    if (!pcols.includes("hide_board")) this.db.exec("ALTER TABLE profiles ADD COLUMN hide_board INTEGER NOT NULL DEFAULT 0");
    if (this.db.prepare("SELECT 1 FROM social_meta WHERE key = ?").get(PRIVACY_MIGRATION)) return;
    this.tx(() => {
      this.migratedToPrivate = Number(this.db.prepare("UPDATE profiles SET public = 0, allow_copy = 0 WHERE public <> 0 OR allow_copy <> 0").run().changes);
      this.db.prepare("INSERT OR IGNORE INTO social_meta (key, value) VALUES (?, ?)").run(PRIVACY_MIGRATION, String(Math.floor(Date.now() / 1000)));
    });
  }

  close() { this.db.close(); }

  /** The open database, for the paper-perps store (src/paper/store.ts), which keeps its tables in the same file. */
  get database(): DatabaseSync { return this.db; }
  /** Runs `fn` in one write transaction (BEGIN IMMEDIATE ... COMMIT; rolls back if it throws). Not re-entrant. */
  transaction<T>(fn: () => T): T { return this.tx(fn); }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const r = fn(); this.db.exec("COMMIT"); return r; } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  // ---- nonces ----
  /**
   * Stores a nonce bound to the requester's IP hash. Live nonces are capped per (wallet, IP hash),
   * so one client cannot push out another's; at the cap the oldest is evicted only if it is at
   * least NONCE_MIN_AGE_MS old, otherwise the request is refused (returns false).
   */
  issueNonce(wallet: string, nonce: string, message: string, expiresAt: number, now: number, ipHash = ""): boolean {
    return this.tx(() => {
      this.db.prepare("DELETE FROM nonces WHERE expires_at < ? OR used = 1").run(now);
      const live = this.db.prepare("SELECT nonce, issued_at FROM nonces WHERE wallet = ? AND ip_hash = ? ORDER BY issued_at ASC, rowid ASC").all(wallet, ipHash) as { nonce: string; issued_at: number }[];
      if (live.length >= MAX_LIVE_NONCES_PER_WALLET) {
        const excess = live.slice(0, live.length - MAX_LIVE_NONCES_PER_WALLET + 1);
        if (excess.some((n) => now - n.issued_at < NONCE_MIN_AGE_MS)) return false;
        for (const n of excess) this.db.prepare("DELETE FROM nonces WHERE nonce = ?").run(n.nonce);
      }
      this.db.prepare("INSERT INTO nonces (nonce, wallet, message, expires_at, issued_at, ip_hash) VALUES (?, ?, ?, ?, ?, ?)").run(nonce, wallet, message, expiresAt, now, ipHash);
      return true;
    });
  }

  /** Atomically burns the nonce; returns its issued record only the first time. */
  consumeNonce(nonce: string): { wallet: string; message: string; expiresAt: number; ipHash: string } | null {
    const r = this.db.prepare("UPDATE nonces SET used = 1 WHERE nonce = ? AND used = 0 RETURNING wallet, message, expires_at, ip_hash").get(nonce) as
      { wallet: string; message: string; expires_at: number; ip_hash: string } | undefined;
    return r ? { wallet: r.wallet, message: r.message, expiresAt: r.expires_at, ipHash: r.ip_hash } : null;
  }

  // ---- users, revocation ----
  /** Records a sign-in; returns the user's first sign-in time in unix seconds (set once). */
  recordSignIn(wallet: string, nowMs: number): number {
    this.db.prepare("INSERT OR IGNORE INTO users (wallet, first_seen) VALUES (?, ?)").run(wallet, Math.floor(nowMs / 1000));
    return (this.db.prepare("SELECT first_seen FROM users WHERE wallet = ?").get(wallet) as { first_seen: number }).first_seen;
  }

  /** True if the wallet signed in before or has a profile: the only wallets that "exist". */
  userExists(wallet: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM users WHERE wallet = ? UNION SELECT 1 FROM profiles WHERE wallet = ?").get(wallet, wallet);
  }

  /** Revokes every token for `userId` issued at or before `beforeSec` (unix seconds). Only ever moves forward. */
  revoke(userId: string, beforeSec: number) {
    this.db.prepare("INSERT INTO revocations (user, before) VALUES (?, ?) ON CONFLICT (user) DO UPDATE SET before = MAX(before, excluded.before)").run(userId, beforeSec);
  }

  isRevoked(userId: string, iat: number): boolean {
    const r = this.db.prepare("SELECT before FROM revocations WHERE user = ?").get(userId) as { before: number } | undefined;
    return !!r && iat <= r.before;
  }

  // ---- profiles ----
  getProfile(wallet: string): Profile {
    const r = this.db.prepare("SELECT * FROM profiles WHERE wallet = ?").get(wallet) as
      { display_name: string; bio: string; avatar_url: string | null; public: number; allow_copy: number; hide_board: number } | undefined;
    return r
      ? { wallet, displayName: r.display_name, bio: r.bio, avatarUrl: r.avatar_url, public: !!r.public, allowCopy: !!r.public && !!r.allow_copy, hideFromLeaderboard: !!r.hide_board }
      : { wallet, displayName: "", bio: "", avatarUrl: null, public: false, allowCopy: false, hideFromLeaderboard: false };
  }

  /** Stores a profile. `allowCopy` is only kept together with `public` (a private wallet can never be copied). */
  putProfile(p: Profile) {
    this.db.prepare(`INSERT INTO profiles (wallet, display_name, bio, avatar_url, public, allow_copy, hide_board) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (wallet) DO UPDATE SET display_name = excluded.display_name, bio = excluded.bio, avatar_url = excluded.avatar_url, public = excluded.public,
        allow_copy = excluded.allow_copy, hide_board = excluded.hide_board`)
      .run(p.wallet, p.displayName, p.bio, p.avatarUrl, p.public ? 1 : 0, p.public && p.allowCopy ? 1 : 0, p.hideFromLeaderboard ? 1 : 0);
  }

  /** True when `leader` has a public profile and opted in to being copied. */
  isCopyable(leader: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM profiles WHERE wallet = ? AND public = 1 AND allow_copy = 1").get(leader);
  }

  // ---- follows ----
  follow(follower: string, leader: string): FollowResult {
    if (follower === leader) return "self";
    return this.tx(() => {
      const has = this.db.prepare("SELECT 1 FROM follows WHERE follower = ? AND leader = ?").get(follower, leader);
      if (has) return "ok";
      const n = (this.db.prepare("SELECT COUNT(*) AS n FROM follows WHERE follower = ?").get(follower) as { n: number }).n;
      if (n >= this.maxFollows) return "limit";
      this.db.prepare("INSERT INTO follows (follower, leader) VALUES (?, ?)").run(follower, leader);
      return "ok";
    });
  }

  unfollow(follower: string, leader: string) {
    this.tx(() => {
      this.db.prepare("DELETE FROM follows WHERE follower = ? AND leader = ?").run(follower, leader);
      this.db.prepare("DELETE FROM copy_settings WHERE follower = ? AND leader = ?").run(follower, leader);
    });
  }

  isFollowing(follower: string, leader: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM follows WHERE follower = ? AND leader = ?").get(follower, leader);
  }

  /** Who `follower` follows. Others' views (`includePrivate` false) hide private profiles. */
  following(follower: string, includePrivate = true): string[] {
    const sql = includePrivate
      ? "SELECT leader FROM follows WHERE follower = ? ORDER BY id"
      : "SELECT f.leader FROM follows f LEFT JOIN profiles p ON p.wallet = f.leader WHERE f.follower = ? AND COALESCE(p.public, 0) = 1 ORDER BY f.id";
    return (this.db.prepare(sql).all(follower) as { leader: string }[]).map((r) => r.leader);
  }

  followers(leader: string, limit: number, after: number, includePrivate = false): { wallets: string[]; next: number | null } {
    const rows = this.db.prepare(`SELECT f.id, f.follower FROM follows f LEFT JOIN profiles p ON p.wallet = f.follower
      WHERE f.leader = ? AND f.id > ? AND (? = 1 OR COALESCE(p.public, 0) = 1) ORDER BY f.id LIMIT ?`).all(leader, after, includePrivate ? 1 : 0, limit) as { id: number; follower: string }[];
    return { wallets: rows.map((r) => r.follower), next: rows.length === limit ? rows[rows.length - 1].id : null };
  }

  /** Counts as shown to `includePrivate` false viewers exclude private profiles on the other side. */
  counts(wallet: string, includePrivate = false): { followers: number; following: number } {
    const priv = includePrivate ? 1 : 0;
    const c = (sql: string) => (this.db.prepare(sql).get(wallet, priv) as { n: number }).n;
    return {
      followers: c("SELECT COUNT(*) AS n FROM follows f LEFT JOIN profiles p ON p.wallet = f.follower WHERE f.leader = ? AND (? = 1 OR COALESCE(p.public, 0) = 1)"),
      following: c("SELECT COUNT(*) AS n FROM follows f LEFT JOIN profiles p ON p.wallet = f.leader WHERE f.follower = ? AND (? = 1 OR COALESCE(p.public, 0) = 1)"),
    };
  }

  // ---- copy settings ----
  getCopySettings(follower: string, leader: string): CopySettings | null {
    const r = this.db.prepare("SELECT json FROM copy_settings WHERE follower = ? AND leader = ?").get(follower, leader) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as CopySettings) : null;
  }

  putCopySettings(s: CopySettings) {
    this.db.prepare(`INSERT INTO copy_settings (follower, leader, json, enabled) VALUES (?, ?, ?, ?)
      ON CONFLICT (follower, leader) DO UPDATE SET json = excluded.json, enabled = excluded.enabled`)
      .run(s.follower, s.leader, JSON.stringify(s), s.enabled ? 1 : 0);
  }

  /**
   * Enabled settings of the leader's current followers, and only while the leader is public and opted in to being copied (`allowCopy`):
   * a leader who never opted in, or opts out later, is not copied however followers set up their copy settings.
   */
  async copySettingsForLeader(leader: string): Promise<CopySettings[]> {
    if (!this.isCopyable(leader)) return [];
    const rows = this.db.prepare(`SELECT c.json FROM copy_settings c JOIN follows f ON f.follower = c.follower AND f.leader = c.leader
      WHERE c.leader = ? AND c.enabled = 1 ORDER BY c.follower`).all(leader) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as CopySettings);
  }

  // ---- zk social (src/social/zk.ts) ----
  /** Whether the wallet shows its closed-trade PnL publicly. Off unless the wallet turned it on. */
  getZkShowPnl(wallet: string): boolean {
    return !!(this.db.prepare("SELECT show_pnl FROM zk_prefs WHERE wallet = ?").get(wallet) as { show_pnl: number } | undefined)?.show_pnl;
  }
  setZkShowPnl(wallet: string, on: boolean) {
    this.db.prepare("INSERT INTO zk_prefs (wallet, show_pnl) VALUES (?, ?) ON CONFLICT (wallet) DO UPDATE SET show_pnl = excluded.show_pnl").run(wallet, on ? 1 : 0);
  }

  /** Stores a revealed position. Never the secret or the salt. Keyed by account and `commitment` (the on-chain commitment and the account's
   *  creation slot): the first reveal of an opening stands, and each use of an address has its own row. There is no delete. */
  addZkPosition(p: ZkPosition): void {
    this.db.prepare("INSERT OR IGNORE INTO zk_positions (account, owner, market, coin, side, n, entry_q64, tier, revealed_at, commitment) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(p.account, p.owner, p.market, p.coin, p.side, p.N, p.entryQ64, p.tier, p.revealedAt, p.commitment);
  }
  getZkPosition(account: string, commitment: string): ZkPosition | null {
    const r = this.db.prepare("SELECT * FROM zk_positions WHERE account = ? AND commitment = ?").get(account, commitment) as ZkRow | undefined;
    return r ? zkPos(r) : null;
  }
  /** How many positions the wallet has ever made public. */
  countZkPositionsByOwner(owner: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS c FROM zk_positions WHERE owner = ?").get(owner) as { c: number }).c);
  }
  /** Newest first. */
  listZkPositions(coin: string | null, limit: number): ZkPosition[] {
    const rows = (coin === null
      ? this.db.prepare("SELECT * FROM zk_positions ORDER BY seq DESC LIMIT ?").all(limit)
      : this.db.prepare("SELECT * FROM zk_positions WHERE coin = ? ORDER BY seq DESC LIMIT ?").all(coin, limit)) as unknown as ZkRow[];
    return rows.map(zkPos);
  }

  addZkThesis(t: Omit<ZkThesis, "id">): number {
    const r = this.db.prepare("INSERT INTO zk_theses (wallet, coin, text, target, invalidation, account, created_at, commitment, sealed_account, sealed_commitment, sealed_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id")
      .get(t.wallet, t.coin, t.text, t.target, t.invalidation, t.account, t.createdAt, t.commitment, t.sealedAccount ?? null, t.sealedCommitment ?? null, t.sealedHash ?? null) as { id: number };
    return Number(r.id);
  }
  /** Theses the wallet posted at or after `sinceMs`. */
  countZkThesesSince(wallet: string, sinceMs: number): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS c FROM zk_theses WHERE wallet = ? AND created_at >= ?").get(wallet, sinceMs) as { c: number }).c);
  }
  /** Newest first. */
  listZkTheses(coin: string | null, limit: number): ZkThesis[] {
    const rows = (coin === null
      ? this.db.prepare("SELECT * FROM zk_theses ORDER BY id DESC LIMIT ?").all(limit)
      : this.db.prepare("SELECT * FROM zk_theses WHERE coin = ? ORDER BY id DESC LIMIT ?").all(coin, limit)) as unknown as ThesisRow[];
    return rows.map(zkThesis);
  }
  getZkThesis(id: number): ZkThesis | null {
    const r = this.db.prepare("SELECT * FROM zk_theses WHERE id = ?").get(id) as ThesisRow | undefined;
    return r ? zkThesis(r) : null;
  }
  /** Records the proved side once; false if the thesis has no seal or was already proved. */
  setZkThesisProved(id: number, side: number, at: number): boolean {
    return Number(this.db.prepare("UPDATE zk_theses SET proved_side = ?, proved_at = ? WHERE id = ? AND sealed_hash IS NOT NULL AND proved_side IS NULL").run(side, at, id).changes) > 0;
  }

  // ---- zk private sharing ----
  /** The wallet's published view key and the wallet's signature over it (both base64), or null. A key stored without a signature reads as missing. */
  getZkViewKey(wallet: string): { viewKey: string; signature: string } | null {
    const r = this.db.prepare("SELECT view_key, view_sig FROM zk_viewkeys WHERE wallet = ?").get(wallet) as { view_key: string; view_sig: string | null } | undefined;
    return r && r.view_sig ? { viewKey: r.view_key, signature: r.view_sig } : null;
  }
  setZkViewKey(wallet: string, viewKey: string, signature: string, at: number): void {
    this.db.prepare("INSERT INTO zk_viewkeys (wallet, view_key, updated_at, view_sig) VALUES (?, ?, ?, ?) ON CONFLICT (wallet) DO UPDATE SET view_key = excluded.view_key, updated_at = excluded.updated_at, view_sig = excluded.view_sig").run(wallet, viewKey, at, signature);
  }
  /** One viewer per position: sharing an account again replaces the earlier share. */
  putZkShare(s: ZkShare): void {
    this.db.prepare(`INSERT INTO zk_shares (account, owner, viewer, market, coin, commitment, box, shared_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (account) DO UPDATE SET owner = excluded.owner, viewer = excluded.viewer, market = excluded.market, coin = excluded.coin, commitment = excluded.commitment, box = excluded.box, shared_at = excluded.shared_at`)
      .run(s.account, s.owner, s.viewer, s.market, s.coin, s.commitment, s.box, s.sharedAt);
  }
  /** Removes the owner's share of `account`; false when there was none. */
  deleteZkShare(account: string, owner: string): boolean {
    return Number(this.db.prepare("DELETE FROM zk_shares WHERE account = ? AND owner = ?").run(account, owner).changes) > 0;
  }
  countZkSharesByOwner(owner: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS c FROM zk_shares WHERE owner = ?").get(owner) as { c: number }).c);
  }
  /** Newest first. */
  listZkShares(by: "owner" | "viewer", wallet: string, limit: number): ZkShare[] {
    const rows = this.db.prepare(`SELECT * FROM zk_shares WHERE ${by === "owner" ? "owner" : "viewer"} = ? ORDER BY shared_at DESC LIMIT ?`).all(wallet, limit) as unknown as
      { account: string; owner: string; viewer: string; market: string; coin: string; commitment: string; box: string; shared_at: number }[];
    return rows.map((r) => ({ account: r.account, owner: r.owner, viewer: r.viewer, market: r.market, coin: r.coin, commitment: r.commitment, box: r.box, sharedAt: r.shared_at }));
  }

  // ---- notifications ----
  onNotify(fn: (follower: string, n: StoredNotification) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  async notify(follower: string, intent: CopyIntent): Promise<void> {
    if (intent.follower !== follower) throw new Error("intent.follower does not match the notified follower");
    const row = this.tx(() => {
      const r = this.db.prepare("INSERT OR IGNORE INTO notifications (id, follower, json) VALUES (?, ?, ?) RETURNING seq")
        .get(intent.id, follower, JSON.stringify(intent)) as { seq: number } | undefined;
      if (!r) {
        // Same id again: a status update. Keep the sequence, replace the body.
        this.db.prepare("UPDATE notifications SET json = ? WHERE id = ? AND follower = ?").run(JSON.stringify(intent), intent.id, follower);
        const s = this.db.prepare("SELECT seq FROM notifications WHERE id = ? AND follower = ?").get(intent.id, follower) as { seq: number } | undefined;
        return s ?? null;
      }
      this.db.prepare(`DELETE FROM notifications WHERE follower = ? AND seq <= (SELECT seq FROM notifications WHERE follower = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)`)
        .run(follower, follower, MAX_NOTIFICATIONS_PER_USER);
      return r;
    });
    if (row) for (const l of this.listeners) { try { l(follower, { seq: row.seq, intent }); } catch { /* a listener must not fail notify */ } }
  }

  notifications(follower: string, limit: number, before: number | null): { items: StoredNotification[]; next: number | null } {
    const rows = this.db.prepare("SELECT seq, json FROM notifications WHERE follower = ? AND seq < ? ORDER BY seq DESC LIMIT ?")
      .all(follower, before ?? Number.MAX_SAFE_INTEGER, limit) as { seq: number; json: string }[];
    return { items: rows.map((r) => ({ seq: r.seq, intent: JSON.parse(r.json) as CopyIntent })), next: rows.length === limit ? rows[rows.length - 1].seq : null };
  }

  notificationsAfter(follower: string, after: number, limit: number): StoredNotification[] {
    const rows = this.db.prepare("SELECT seq, json FROM notifications WHERE follower = ? AND seq > ? ORDER BY seq LIMIT ?").all(follower, after, limit) as { seq: number; json: string }[];
    return rows.map((r) => ({ seq: r.seq, intent: JSON.parse(r.json) as CopyIntent }));
  }
}
