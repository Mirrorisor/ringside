/**
 * Unlocking a keyring and managing its ways in (passkey plan PR 7).
 *
 * Unlock order on the page, from the plan: passkey, then wallet signature if that envelope exists, then recovery code.
 * The wallet-signature way in needs the Sign In With Solana text from plan PR 9, so only the passkey and the recovery
 * code are handled here; `unlockOrder` already lists a wallet envelope where one exists.
 *
 * Managing ways in, with the plan's rules:
 * - a new passkey is enrolled only after unlocking, gets the same unlock test as at set-up, and takes the slot of an
 *   envelope with the same credential id if there is one (the program replaces it), so the cap of 6 is checked only
 *   for a genuinely new passkey;
 * - a new recovery code replaces the old one (one recovery envelope, zero id), so the old code stops working; it
 *   counts only after the type-back check, as at set-up;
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
import { createPasskey, getPasskeyPrf, iosWithPrfBug, type CredentialsLike } from "./passkey.js";
import { sameBytes, shortAddress, typeBack, randomTypeBackGroup, SetupError } from "./setup.js";
import type { ZkKeys } from "./keys.js";
import { MEMO_KEY_V1, MEMO_KEY_V2, openMemo, type MemoKey, type MemoPlain } from "./memo.js";

/** What this module reads from the keyring account (program.ts's KeyringAccount has all of these). */
export interface KeyringData { version: bigint; salt: Uint8Array; secrets: Uint8Array; envelopes: Uint8Array[] }

export type UnlockErrorCode =
  | "not-in-keyring" | "wrong-code" | "code-length" | "code-character" | "code-checksum" | "damaged"
  | "keyring-full" | "would-lock-out" | "not-found" | "has-previous";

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
  "has-previous": "Close the positions opened with your previous key before changing your key again.",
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
}

function opened(ctx: KeyringContext, k: KeyringData, kind: EnvelopeKind, kek: Uint8Array, rawId?: Uint8Array): Unlocked | null {
  const r = unlock(ctx, { envelopes: k.envelopes, secrets: k.secrets }, kind, kek, rawId);
  if (!r) return null;
  const { current, previous } = keysFromPayload(r.payload);
  const keySets: Unlocked["keySets"] = [{ keys: current, memo: { memoKey: current.memoKey, keyVersion: MEMO_KEY_V2 } }];
  if (previous && r.payload.prev) {
    keySets.push({ keys: previous, memo: { memoKey: previous.memoKey, keyVersion: r.payload.prev.kind === "v1-seed" ? MEMO_KEY_V1 : MEMO_KEY_V2 } });
  }
  return { payload: r.payload, keyringKey: r.keyringKey, kind, id: parseEnvelope(k.envelopes[r.index])!.id, keySets };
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
 * Enrolls another passkey on an unlocked keyring (for example a Windows Hello PC that doesn't sync). Same unlock test
 * as at set-up. Returns the envelope for putKeyringEnvelopeIx and whether it replaces an existing one.
 */
export async function addPasskey(
  ctx: KeyringContext, k: KeyringData, u: Unlocked, p: { rpId: string; rpName?: string; userAgent?: string; credentials?: CredentialsLike },
): Promise<{ envelope: Uint8Array; replaces: boolean }> {
  if (p.userAgent && iosWithPrfBug(p.userAgent)) throw new SetupError("old-ios");
  const prfInput = passkeyPrfInput(k.salt);
  const made = await createPasskey({ rpId: p.rpId, rpName: p.rpName ?? "Ringside", userId: ctx.owner.toBytes(), userName: shortAddress(ctx.owner), prfInput, credentials: p.credentials });
  try {
    const again = await getPasskeyPrf({ rpId: p.rpId, prfInput, allow: [made.rawId], credentials: p.credentials });
    const same = sameBytes(made.prfOutput, again.prfOutput);
    again.prfOutput.fill(0);
    if (!same) throw new SetupError("passkey-changed");
    const id = passkeyEnvelopeId(made.rawId);
    const replaces = k.envelopes.some((e) => { const x = parseEnvelope(e); return x?.kind === "passkey" && sameBytes(x.id, id); });
    if (!replaces && k.envelopes.length >= MAX_ENVELOPES) throw new UnlockError("keyring-full");
    const envelope = sealEnvelope(ctx, "passkey", deriveKek("passkey", made.prfOutput, k.salt), u.keyringKey, { id });
    return { envelope, replaces };
  } finally {
    made.prfOutput.fill(0);
  }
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
 * The envelope for a confirmed replacement code. putKeyringEnvelopeIx puts it in the recovery slot, so the old code
 * stops working once the transaction lands. Zeroes the draft's secret.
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
 * carried. Note that the keyring key itself does not change, so after an exposure use rekey (a fresh keyring, every
 * way in enrolled again) instead; that flow comes with the manage page.
 */
export function changeKey(ctx: KeyringContext, k: KeyringData, u: Unlocked): { expectedVersion: bigint; secrets: Uint8Array; payload: KeyringPayload } {
  if (u.payload.prev) throw new UnlockError("has-previous");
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
  const payload: KeyringPayload = { root: u.payload.root, prev: null };
  return { expectedVersion: k.version, secrets: sealSecrets(ctx, u.keyringKey, payload), payload };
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
