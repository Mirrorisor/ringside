/**
 * Unlocking a keyring and managing its ways in (passkey plan PR 7).
 *
 * Unlock order on the page, from the plan: passkey, then wallet signature if that envelope exists, then recovery code.
 * The wallet signature (plan PR 9) is over the Sign In With Solana text in siws.ts. Its envelope is optional and counts as
 * the "other" way in beside the recovery code, but it is the weaker one: on a wallet that doesn't check SIWS domains, a
 * look-alike site can ask for the same signature. Adding it needs two identical signatures (a wallet that signs
 * differently each time can't reopen it); unlocking with it needs one, because the envelope itself is the check.
 *
 * Managing ways in, with the plan's rules:
 * - a new passkey is enrolled only after unlocking, gets the same unlock test as at set-up, and takes the slot of an
 *   envelope with the same credential id if there is one (the program replaces it), so the cap of 6 is checked only
 *   for a genuinely new passkey;
 * - a new recovery code replaces the old one (one recovery envelope, zero id), so the page stops taking the old code.
 *   That locks nobody out: the keyring key is unchanged and old envelopes stay in chain history, so whoever has the old
 *   code (or any removed way in) can still read. The same holds for removing a way in. It counts only after the
 *   type-back check, as at set-up;
 * - removing a way in is refused when the keyring would drop below one recovery code plus one other way in
 *   (`hasEnoughWaysIn`); the program itself only refuses removing the last envelope;
 * - when each way in was last used is kept on this device only (`LastUse`), never on chain.
 *
 * Everything unlocked stays in memory. Results carry the bytes for the keyring instructions in program.ts.
 */
import {
  passkeyPrfInput, passkeyEnvelopeId, deriveKek, sealEnvelope, sealSecrets, unlock, parseEnvelope, hasEnoughWaysIn, waysIn,
  keysFromPayload, rotatePayload, newRoot, newRecoveryCode, parseRecoveryCode, MAX_ENVELOPES,
  type EnvelopeKind, type KeyringContext, type KeyringPayload,
} from "./keyring.js";
import { createPasskey, getPasskeyPrf, iosWithPrfBug, type CredentialsLike, type PasskeyPrf } from "./passkey.js";
import { sameBytes, newPasskeyUser, typeBack, randomTypeBackGroup, SetupError } from "./setup.js";
import type { ZkKeys } from "./keys.js";
import { sessionKeySets, type SessionOpener } from "./sessionkeys.js";
import type { PublicKey } from "@solana/web3.js";
import { walletKeyMessage, isSiwsDomain } from "./siws.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { MEMO_KEY_V1, MEMO_KEY_V2, openMemo, type MemoKey, type MemoPlain } from "./memo.js";

/** What this module reads from the keyring account (program.ts's KeyringAccount has all of these). */
export interface KeyringData { version: bigint; salt: Uint8Array; secrets: Uint8Array; envelopes: Uint8Array[] }

export type UnlockErrorCode =
  | "not-in-keyring" | "wrong-code" | "code-length" | "code-character" | "code-checksum" | "damaged"
  | "keyring-full" | "would-lock-out" | "not-found" | "has-previous" | "keyring-changed" | "already-kept" | "rekey-weak"
  | "wallet-none" | "wallet-wrong" | "wallet-unstable" | "wallet-bad-signature" | "wallet-site";

export const UNLOCK_ERROR_COPY: Record<UnlockErrorCode, string> = {
  "not-in-keyring": "That passkey isn't one of this wallet's ways in. Pick another passkey, or use your recovery code.",
  "wrong-code": "That recovery code doesn't unlock this wallet. Check the code you wrote down.",
  "code-length": "A recovery code has 28 characters, in 7 groups of 4.",
  "code-character": "That code has a character recovery codes don't use. Check for typos.",
  "code-checksum": "One of those characters is wrong. Check the code you wrote down.",
  damaged: "This wallet's keyring didn't open as expected. Nothing was changed.",
  "keyring-full": "This wallet already has 6 ways in. Remove one before adding another.",
  "would-lock-out": "Removing this would leave you without a recovery code and one other way in, so it isn't allowed.",
  "not-found": "That way in isn't in this wallet's keyring any more.",
  "already-kept": "That passkey is already sealed to your new keys. Pick another one, or continue.",
  "rekey-weak": "Keep at least one passkey or your wallet signature beside the new recovery code.",
  "has-previous": "Close the positions opened with your previous key before changing your key again.",
  "keyring-changed": "This wallet's keyring was changed elsewhere since you unlocked it. Unlock again, then try once more.",
  "wallet-none": "This wallet's keyring has no wallet-signature way in. Use your passkey or your recovery code.",
  "wallet-wrong": "That signature doesn't open this keyring. If the site's address changed, use your passkey or your recovery code.",
  "wallet-unstable": "Your wallet gives a different signature each time, so it can't be a way in. Your passkey and recovery code still work.",
  "wallet-bad-signature": "Your wallet's signature didn't check out for this wallet's address. Nothing was changed.",
  "wallet-site": "This page's address can't be used in a wallet sign-in message.",
};

export class UnlockError extends Error {
  constructor(readonly code: UnlockErrorCode) {
    super(UNLOCK_ERROR_COPY[code]);
    this.name = "UnlockError";
  }
}

/** A keyring opened in this tab. Memory only. */
export interface Unlocked {
  payload: KeyringPayload;
  keyringKey: Uint8Array;
  /** The way in that opened it, and its envelope id (zero for a recovery code). */
  kind: EnvelopeKind;
  id: Uint8Array;
  /** Keys for new positions first, then the keys of positions opened before (v1 keys after migration, the old root after a change of key). */
  keySets: { keys: ZkKeys; memo: MemoKey }[];
  /**
   * The sealed secrets this payload was opened from (or last written as). A write of new secrets is refused unless the keyring still holds
   * these: the on-chain version check alone would pass on a fresh read even after another device re-sealed the keyring (rekey, new key).
   */
  secretsSeen: Uint8Array;
}

function opened(ctx: KeyringContext, k: KeyringData, kind: EnvelopeKind, kek: Uint8Array, rawId?: Uint8Array): Unlocked | null {
  const r = unlock(ctx, { envelopes: k.envelopes, secrets: k.secrets }, kind, kek, rawId);
  if (!r) return null;
  const { current, previous } = keysFromPayload(r.payload);
  const keySets: Unlocked["keySets"] = [{ keys: current, memo: { memoKey: current.memoKey, keyVersion: MEMO_KEY_V2 } }];
  if (previous && r.payload.prev) {
    keySets.push({ keys: previous, memo: { memoKey: previous.memoKey, keyVersion: r.payload.prev.kind === "v1-seed" ? MEMO_KEY_V1 : MEMO_KEY_V2 } });
  }
  return { payload: r.payload, keyringKey: r.keyringKey, kind, id: parseEnvelope(k.envelopes[r.index])!.id, keySets, secretsSeen: k.secrets.slice() };
}

/** Which ways in to offer, in the plan's order. Kinds with no envelope are left out. */
export function unlockOrder(envelopes: Uint8Array[]): EnvelopeKind[] {
  const n = waysIn(envelopes);
  return (["passkey", "wallet", "recovery"] as const).filter((k) => n[k] > 0);
}

/**
 * One passkey prompt, offering every passkey this user has for the site; the envelope is found by the credential id.
 * Throws a PasskeyError (passkey.ts) or UnlockError("not-in-keyring" | "damaged").
 */
export async function unlockWithPasskey(ctx: KeyringContext, k: KeyringData, p: { rpId: string; credentials?: CredentialsLike }): Promise<Unlocked> {
  const prf = await getPasskeyPrf({ rpId: p.rpId, prfInput: passkeyPrfInput(k.salt), credentials: p.credentials });
  try {
    const want = passkeyEnvelopeId(prf.rawId);
    const has = k.envelopes.some((e) => { const x = parseEnvelope(e); return x?.kind === "passkey" && sameBytes(x.id, want); });
    if (!has) throw new UnlockError("not-in-keyring");
    const u = opened(ctx, k, "passkey", deriveKek("passkey", prf.prfOutput, k.salt), prf.rawId);
    if (!u) throw new UnlockError("damaged");
    return u;
  } finally {
    prf.prfOutput.fill(0);
  }
}

/** Unlocks with a typed recovery code. Throws UnlockError with what is wrong with the code. */
export function unlockWithRecoveryCode(ctx: KeyringContext, k: KeyringData, typed: string): Unlocked {
  const parsed = parseRecoveryCode(typed);
  if (!parsed.ok) throw new UnlockError(parsed.reason === "length" ? "code-length" : parsed.reason === "character" ? "code-character" : "code-checksum");
  try {
    const u = opened(ctx, k, "recovery", deriveKek("recovery", parsed.secret, k.salt));
    if (!u) throw new UnlockError("wrong-code");
    return u;
  } finally {
    parsed.secret.fill(0);
  }
}

/**
 * What every sealing of a passkey asks of it, for a new way in and for a rekey: not an iOS whose PRF can't be trusted, and
 * a second answer equal to the first. `first` makes or picks the passkey; `accept` may refuse it before the second prompt.
 * Returns the first answer; the caller zeroes its prfOutput.
 */
export async function provenPasskey(
  p: { rpId: string; prfInput: Uint8Array; userAgent?: string; credentials?: CredentialsLike },
  first: () => Promise<PasskeyPrf>, accept?: (rawId: Uint8Array) => void,
): Promise<PasskeyPrf> {
  if (p.userAgent && iosWithPrfBug(p.userAgent)) throw new SetupError("old-ios");
  const one = await first();
  try {
    accept?.(one.rawId);
    const again = await getPasskeyPrf({ rpId: p.rpId, prfInput: p.prfInput, allow: [one.rawId], credentials: p.credentials });
    const same = sameBytes(one.rawId, again.rawId) && sameBytes(one.prfOutput, again.prfOutput);
    again.prfOutput.fill(0);
    if (!same) throw new SetupError("passkey-changed");
    return one;
  } catch (e) {
    one.prfOutput.fill(0);
    throw e;
  }
}

/**
 * Enrolls another passkey on an unlocked keyring (for example a Windows Hello PC that doesn't sync). Same unlock test
 * as at set-up. Returns the envelope for putKeyringEnvelopeIx and whether it replaces an existing one.
 */
export async function addPasskey(
  ctx: KeyringContext, k: KeyringData, u: Unlocked, p: { rpId: string; rpName?: string; userAgent?: string; credentials?: CredentialsLike },
): Promise<{ envelope: Uint8Array; replaces: boolean }> {
  const prfInput = passkeyPrfInput(k.salt);
  const made = await provenPasskey({ ...p, prfInput }, () => createPasskey({ rpId: p.rpId, rpName: p.rpName ?? "Ringside", ...newPasskeyUser(ctx), prfInput, credentials: p.credentials }));
  try {
    const id = passkeyEnvelopeId(made.rawId);
    const replaces = k.envelopes.some((e) => { const x = parseEnvelope(e); return x?.kind === "passkey" && sameBytes(x.id, id); });
    if (!replaces && k.envelopes.length >= MAX_ENVELOPES) throw new UnlockError("keyring-full");
    const envelope = sealEnvelope(ctx, "passkey", deriveKek("passkey", made.prfOutput, k.salt), u.keyringKey, { id });
    return { envelope, replaces };
  } finally {
    made.prfOutput.fill(0);
  }
}

/** Asks the connected wallet to sign `message` (wallet standard's solana:signMessage) and returns the 64-byte signature. */
export type SignMessage = (message: Uint8Array) => Promise<Uint8Array>;

/** The SIWS text for this keyring, refusing an address that can't go in one. */
function walletText(ctx: KeyringContext, domain: string, salt: Uint8Array): Uint8Array {
  if (!isSiwsDomain(domain)) throw new UnlockError("wallet-site");
  return walletKeyMessage(ctx, domain, salt);
}

/** A copy of the signature once it is 64 bytes and verifies against the owner's address over `message`. */
function checkedSignature(ctx: KeyringContext, message: Uint8Array, sig: Uint8Array): Uint8Array {
  let ok = false;
  try { ok = sig instanceof Uint8Array && sig.length === 64 && ed25519.verify(sig, message, ctx.owner.toBytes()); } catch { ok = false; }
  if (!ok) throw new UnlockError("wallet-bad-signature");
  return sig.slice();
}

/**
 * Adds (or replaces) the wallet-signature way in on an unlocked keyring. The wallet signs the SIWS text twice; the first
 * must verify for the owner and the second must match it, so a wallet that signs differently each time is refused before anything is sealed. Returns the
 * envelope for putKeyringEnvelopeIx and whether it replaces the one already there (one per keyring, zero id).
 */
export async function addWalletWayIn(
  ctx: KeyringContext, k: KeyringData, u: Pick<Unlocked, "keyringKey" | "payload">, p: { domain: string; signMessage: SignMessage },
): Promise<{ envelope: Uint8Array; replaces: boolean }> {
  const message = walletText(ctx, p.domain, k.salt);
  const replaces = waysIn(k.envelopes).wallet > 0;
  if (!replaces && k.envelopes.length >= MAX_ENVELOPES) throw new UnlockError("keyring-full");
  const first = checkedSignature(ctx, message, await p.signMessage(message));
  let second: Uint8Array | null = null;
  try {
    // The first signature proves the wallet; the second only has to be byte for byte the same.
    const again = await p.signMessage(message);
    second = again instanceof Uint8Array ? again.slice() : null;
    if (!second || !sameBytes(first, second)) throw new UnlockError("wallet-unstable");
    const kek = deriveKek("wallet", first, k.salt);
    const envelope = sealEnvelope(ctx, "wallet", kek, u.keyringKey);
    const check = unlock(ctx, { envelopes: [envelope], secrets: k.secrets }, "wallet", kek);
    if (!check || !sameBytes(check.payload.root, u.payload.root)) throw new UnlockError("damaged");
    return { envelope, replaces };
  } finally {
    first.fill(0);
    second?.fill(0);
  }
}

/** Unlocks with one wallet signature over the SIWS text. Throws UnlockError("wallet-none" | "wallet-bad-signature" | "wallet-wrong"). */
export async function unlockWithWallet(ctx: KeyringContext, k: KeyringData, p: { domain: string; signMessage: SignMessage }): Promise<Unlocked> {
  const message = walletText(ctx, p.domain, k.salt);
  if (waysIn(k.envelopes).wallet === 0) throw new UnlockError("wallet-none");
  const sig = checkedSignature(ctx, message, await p.signMessage(message));
  try {
    const u = opened(ctx, k, "wallet", deriveKek("wallet", sig, k.salt));
    if (!u) throw new UnlockError("wallet-wrong");
    return u;
  } finally {
    sig.fill(0);
  }
}

/**
 * Whether to offer making the wallet passkey-only: the keyring has a wallet-signature way in, at least one passkey and a
 * recovery code, so removing the wallet envelope leaves enough ways in. (Once the old key is dropped too, a wallet
 * signature opens nothing.)
 */
export function canGoPasskeyOnly(envelopes: Uint8Array[]): boolean {
  const n = waysIn(envelopes);
  return n.wallet > 0 && n.passkey > 0 && n.recovery > 0;
}

/** A replacement recovery code waiting for its type-back check. Show `code` once. */
export interface NewCodeDraft { code: string; secret: Uint8Array; typeBackGroup: number; confirmed: boolean }

export function startNewRecoveryCode(opts: { typeBackGroup?: number } = {}): NewCodeDraft {
  const { code, secret } = newRecoveryCode();
  return { code, secret, typeBackGroup: opts.typeBackGroup ?? randomTypeBackGroup(), confirmed: false };
}

export function confirmNewRecoveryCode(d: NewCodeDraft, typed: string): ReturnType<typeof typeBack> {
  const r = typeBack(d.code, d.typeBackGroup, typed);
  if (r.ok) d.confirmed = true;
  return r;
}

/**
 * The envelope for a confirmed replacement code. putKeyringEnvelopeIx puts it in the recovery slot, so the keyring
 * takes the new code from then on (the old envelope stays readable in chain history). Zeroes the draft's secret.
 */
export function newRecoveryEnvelope(ctx: KeyringContext, k: KeyringData, u: Unlocked, d: NewCodeDraft): Uint8Array {
  if (!d.confirmed) throw new SetupError("not-ready");
  const env = sealEnvelope(ctx, "recovery", deriveKek("recovery", d.secret, k.salt), u.keyringKey);
  const check = unlock(ctx, { envelopes: [env], secrets: k.secrets }, "recovery", deriveKek("recovery", d.secret, k.salt));
  d.secret.fill(0);
  if (!check || !sameBytes(check.payload.root, u.payload.root)) throw new UnlockError("damaged");
  return env;
}

/**
 * Checks a removal before the page asks the wallet to sign remove_keyring_envelope. Refuses one that would leave
 * fewer than a recovery code plus one other way in. `warn` is true when the passkey being removed is the last one,
 * so the page can say so even though the removal is allowed (a wallet signature still counts as the other way in).
 */
export function checkRemoval(k: KeyringData, kind: EnvelopeKind, id: Uint8Array): { ok: true; warn: boolean } | { ok: false; code: "not-found" | "would-lock-out" } {
  const i = k.envelopes.findIndex((e) => { const x = parseEnvelope(e); return x?.kind === kind && sameBytes(x.id, id); });
  if (i < 0) return { ok: false, code: "not-found" };
  const rest = k.envelopes.filter((_, j) => j !== i);
  if (!hasEnoughWaysIn(rest)) return { ok: false, code: "would-lock-out" };
  return { ok: true, warn: kind === "passkey" && waysIn(rest).passkey === 0 };
}

/** The kind byte for removeKeyringEnvelopeIx. */
export const ENVELOPE_KIND_BYTE: Record<EnvelopeKind, number> = { passkey: 1, recovery: 2, wallet: 3 };

/**
 * A new key for new positions (after a device was exposed, for example): new root, old root carried as previous, sealed
 * under the same keyring key, for setKeyringSecretsIx with `expectedVersion`. Refused while a previous key is still
 * carried. Note that the keyring key itself does not change, so after an exposure use rekey (rekey.ts: a new keyring key
 * and salt, each kept way in sealed again) instead.
 */
export function changeKey(ctx: KeyringContext, k: KeyringData, u: Unlocked): { expectedVersion: bigint; secrets: Uint8Array; payload: KeyringPayload } {
  if (u.payload.prev) throw new UnlockError("has-previous");
  unchangedSince(k, u);
  const payload = rotatePayload(u.payload, newRoot());
  return { expectedVersion: k.version, secrets: sealSecrets(ctx, u.keyringKey, payload), payload };
}

/**
 * Drops the previous key once no position opened with it is left (after a migration: the wallet becomes passkey-only for its
 * keys). `openWithPrevious` is how many of the wallet's accounts still open only with the previous key set; anything but 0 is
 * refused, because those positions could no longer be refreshed or settled. Bytes for setKeyringSecretsIx with `expectedVersion`.
 */
export function dropPrevious(
  ctx: KeyringContext, k: KeyringData, u: Unlocked, openWithPrevious: number,
): { expectedVersion: bigint; secrets: Uint8Array; payload: KeyringPayload } {
  if (!u.payload.prev) throw new Error("this keyring carries no previous key");
  if (openWithPrevious !== 0) throw new Error("close the positions opened with the previous key first");
  unchangedSince(k, u);
  const payload: KeyringPayload = { root: u.payload.root, prev: null };
  return { expectedVersion: k.version, secrets: sealSecrets(ctx, u.keyringKey, payload), payload };
}

/** Refuses a secrets write when the keyring no longer holds the secrets `u` was opened from. */
export function unchangedSince(k: KeyringData, u: Unlocked): void {
  if (!sameBytes(k.secrets, u.secretsSeen)) throw new UnlockError("keyring-changed");
}

/**
 * How many of these accounts (the wallet's own, all of them, read from the chain) still need the previous key: the ones not
 * done whose memo opens with it. The page's lists are not enough to decide, since a scan leaves out markets it could not read
 * and sorts some positions away without opening their memos. `session` is the opener of an account a session opened: its
 * memo opens with the keys derived for that session, so those of the previous key count too.
 */
export function countOpenedByPrevious(
  keySets: { keys: ZkKeys; memo: MemoKey }[],
  accounts: { account: Parameters<typeof openMemo>[1]; status: string; memo: Uint8Array; session?: SessionOpener | null }[],
): number {
  const previous = keySets.slice(1);
  return accounts.filter((a) => a.status !== "done" && [...(a.session ? sessionKeySets(previous, a.session) : []), ...previous]
    .some((s) => openMemo(s.memo.memoKey, a.account, a.memo, s.memo.keyVersion))).length;
}

/**
 * How many accounts that are not done have a memo no key held here opens (the current set, the previous ones, and the
 * keys derived for the account's session).
 */
export function countUnopened(
  keySets: { keys: ZkKeys; memo: MemoKey }[],
  accounts: Parameters<typeof countOpenedByPrevious>[1],
): number {
  return accounts.filter((a) => a.status !== "done" && ![...(a.session ? sessionKeySets(keySets, a.session) : []), ...keySets]
    .some((s) => openMemo(s.memo.memoKey, a.account, a.memo, s.memo.keyVersion))).length;
}

/**
 * Finds which key set opened a position: the first set whose memo key opens the memo and whose keys pass `check` (the
 * page's commitment check, async because it hashes). Returns the set's index (0 is the current key) and the memo.
 */
export async function findKeySet<T extends { keys: ZkKeys; memo: MemoKey }>(
  keySets: T[], account: Parameters<typeof openMemo>[1], memo: Uint8Array,
  check: (keys: ZkKeys, plain: MemoPlain) => Promise<boolean>,
): Promise<{ index: number; plain: MemoPlain } | null> {
  for (let i = 0; i < keySets.length; i++) {
    const plain = openMemo(keySets[i].memo.memoKey, account, memo, keySets[i].memo.keyVersion);
    if (plain && (await check(keySets[i].keys, plain))) return { index: i, plain };
  }
  return null;
}

/** Zeroes an unlocked keyring's secrets (on disconnect or tab close). */
export function lock(u: Unlocked): void {
  u.keyringKey.fill(0);
  u.payload.root.fill(0);
  u.payload.prev?.secret.fill(0);
  for (const s of u.keySets) { s.keys.memoKey.fill(0); s.keys.viewSecret.fill(0); s.keys.masterSecret = 0n; }
  u.keySets = [];
}

// ---- when each way in was last used: this device only ----

/** The part of localStorage this needs. */
export interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void }

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const useKey = (ctx: KeyringContext) => `ringside:zk:last-use:${ctx.cluster}:${ctx.program.toBase58()}:${ctx.owner.toBase58()}`;

/** Last-use times (ms) by way in, read from this device. Bad or missing data reads as empty. */
export function readLastUse(store: StorageLike, ctx: KeyringContext): Record<string, number> {
  try {
    const v = JSON.parse(store.getItem(useKey(ctx)) ?? "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, number> = {};
    for (const [kk, t] of Object.entries(v as Record<string, unknown>)) {
      if (/^[123]:[0-9a-f]{64}$/.test(kk) && typeof t === "number" && Number.isFinite(t)) out[kk] = t;
    }
    return out;
  } catch {
    return {};
  }
}

/** The key a way in is filed under in readLastUse's record. */
export const lastUseKey = (kind: EnvelopeKind, id: Uint8Array) => `${ENVELOPE_KIND_BYTE[kind]}:${hex(id)}`;

/** Records that `u`'s way in was used now. Storage errors (private mode, full) are ignored. */
export function recordUse(store: StorageLike, ctx: KeyringContext, u: Pick<Unlocked, "kind" | "id">, now: number): void {
  try {
    const all = readLastUse(store, ctx);
    all[lastUseKey(u.kind, u.id)] = now;
    store.setItem(useKey(ctx), JSON.stringify(all));
  } catch { /* not worth failing an unlock over */ }
}
