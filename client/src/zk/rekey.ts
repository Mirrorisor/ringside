/**
 * Replacing a keyring's keys, for after a device, a code or a signature may have been exposed: a new root, keyring key,
 * salt and recovery code, and each way in the user keeps sealed again, all written by one rekey_keyring instruction. The
 * old root is carried as the previous secret, so positions (and sessions' positions) opened before keep opening.
 *
 * The new salt changes every key-encryption key, so a kept passkey has to be tapped and a kept wallet signature asked for
 * again; a way in that isn't kept is left out. Each envelope is opened against the new secret box as soon as it is sealed,
 * and the recovery code from the text the user was shown, so nothing is sent that can't be opened.
 *
 * What this can't do: whoever had the old keys can still read positions opened under them (the old keyring stays in chain
 * history). A wallet signature is the same bytes each time, so someone who already has it can open a new keyring that
 * keeps the wallet way in. Nothing here helps if the owner wallet itself is compromised.
 */
import {
  deriveKek, sealEnvelope, sealSecrets, unlock, parseEnvelope, passkeyEnvelopeId, passkeyPrfInput, parseRecoveryCode,
  rotatePayload, newRoot, newKeyringKey, newKeyringSalt, waysIn, type KeyringContext, type KeyringPayload,
} from "./keyring.js";
import { getPasskeyPrf, type CredentialsLike } from "./passkey.js";
import { sameBytes, SetupError } from "./setup.js";
import { addWalletWayIn, provenPasskey, startNewRecoveryCode, unchangedSince, UnlockError, type KeyringData, type NewCodeDraft, type SignMessage, type Unlocked } from "./waysin.js";

/** A rekey being put together. Memory only; wipe it when it is saved or dropped. */
export interface RekeyDraft {
  /** The keyring version this replaces: rekey_keyring refuses any other. */
  expectedVersion: bigint;
  salt: Uint8Array;
  /** The salt of the keyring being replaced: a different one on chain means the keys were replaced. */
  replacedSalt: Uint8Array;
  keyringKey: Uint8Array;
  /** The new root, with the old one as the previous secret. */
  payload: KeyringPayload;
  /** The new secret box, sealed once so that every envelope is tested against the bytes that will be sent. */
  secrets: Uint8Array;
  code: NewCodeDraft;
  /** The ways in of the keyring being replaced. */
  had: { passkeys: string[]; wallet: boolean };
  /** New envelopes of the kept passkeys, by envelope id (hex), and of the wallet signature. */
  passkeys: Map<string, Uint8Array>;
  wallet: Uint8Array | null;
}

/** What rekey_keyring takes, and the new recovery code (to adopt the new keys once it lands). */
export interface SealedRekey { expectedVersion: bigint; salt: Uint8Array; secrets: Uint8Array; envelopes: Uint8Array[]; code: string }

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** Refused while a previous secret is still held, or when `k` no longer holds what `u` was opened from. */
export function startRekey(ctx: KeyringContext, k: KeyringData, u: Unlocked, opts: { typeBackGroup?: number } = {}): RekeyDraft {
  if (u.payload.prev) throw new UnlockError("has-previous");
  unchangedSince(k, u);
  // Copies: wiping the draft must leave the unlocked keyring as it is.
  const payload = rotatePayload({ root: u.payload.root.slice(), prev: null }, newRoot());
  const keyringKey = newKeyringKey();
  return {
    expectedVersion: k.version, salt: newKeyringSalt(), replacedSalt: k.salt.slice(), keyringKey, payload, secrets: sealSecrets(ctx, keyringKey, payload), code: startNewRecoveryCode(opts),
    had: { passkeys: k.envelopes.flatMap((e) => { const x = parseEnvelope(e); return x?.kind === "passkey" ? [hex(x.id)] : []; }), wallet: waysIn(k.envelopes).wallet > 0 },
    passkeys: new Map(), wallet: null,
  };
}

/** Throws unless `envelope` opens the draft's new secret box with `kek` and gives back the new and the previous root. */
function openTest(ctx: KeyringContext, d: RekeyDraft, envelope: Uint8Array, kek: Uint8Array, rawId?: Uint8Array): void {
  const r = unlock(ctx, { envelopes: [envelope], secrets: d.secrets }, parseEnvelope(envelope)!.kind, kek, rawId);
  const ok = !!r?.payload.prev && sameBytes(r.payload.root, d.payload.root) && sameBytes(r.payload.prev.secret, d.payload.prev!.secret);
  // The copies this test made.
  r?.keyringKey.fill(0); r?.payload.root.fill(0); r?.payload.prev?.secret.fill(0);
  if (!ok) throw new UnlockError("damaged");
}

/**
 * Two prompts, as when a passkey is added (provenPasskey): the user picks one, which answers for the new salt, and it is
 * asked again. It must be one of the old keyring's and not already done. Throws a PasskeyError, SetupError("old-ios" |
 * "passkey-changed") or UnlockError("not-in-keyring" | "already-kept" | "damaged").
 */
export async function rekeyPasskey(ctx: KeyringContext, d: RekeyDraft, p: { rpId: string; userAgent?: string; credentials?: CredentialsLike }): Promise<void> {
  const prfInput = passkeyPrfInput(d.salt);
  const prf = await provenPasskey({ ...p, prfInput }, () => getPasskeyPrf({ rpId: p.rpId, prfInput, credentials: p.credentials }), (rawId) => {
    const name = hex(passkeyEnvelopeId(rawId));
    if (!d.had.passkeys.includes(name)) throw new UnlockError("not-in-keyring");
    if (d.passkeys.has(name)) throw new UnlockError("already-kept");
  });
  try {
    const id = passkeyEnvelopeId(prf.rawId), name = hex(id);
    const kek = deriveKek("passkey", prf.prfOutput, d.salt);
    const envelope = sealEnvelope(ctx, "passkey", kek, d.keyringKey, { id });
    openTest(ctx, d, envelope, kek, prf.rawId);
    kek.fill(0);
    d.passkeys.set(name, envelope);
  } finally {
    prf.prfOutput.fill(0);
  }
}

/** Keeps the wallet-signature way in: two signatures over this site's SIWS text, as when it was first added. */
export async function rekeyWallet(ctx: KeyringContext, d: RekeyDraft, p: { domain: string; signMessage: SignMessage }): Promise<void> {
  const empty: KeyringData = { version: d.expectedVersion, salt: d.salt, secrets: d.secrets, envelopes: [] };
  d.wallet = (await addWalletWayIn(ctx, empty, d, p)).envelope;
}
export function dropRekeyWallet(d: RekeyDraft): void { d.wallet = null; }

export interface RekeyProgress { passkeys: { done: number; total: number }; wallet: "none" | "offer" | "kept"; enough: boolean }
export const rekeyProgress = (d: RekeyDraft): RekeyProgress => ({
  passkeys: { done: d.passkeys.size, total: d.had.passkeys.length },
  wallet: d.wallet ? "kept" : d.had.wallet ? "offer" : "none",
  enough: d.passkeys.size > 0 || d.wallet !== null,
});

/** The bytes to send, once the new code is typed back and another way in is kept. Zeroes the code's secret. */
export function sealRekey(ctx: KeyringContext, d: RekeyDraft): SealedRekey {
  if (!rekeyProgress(d).enough) throw new UnlockError("rekey-weak");
  if (!d.code.confirmed) throw new SetupError("not-ready");
  const parsed = parseRecoveryCode(d.code.code);
  if (!parsed.ok) throw new UnlockError("damaged");
  const kek = deriveKek("recovery", parsed.secret, d.salt);
  const recovery = sealEnvelope(ctx, "recovery", kek, d.keyringKey);
  openTest(ctx, d, recovery, kek);
  kek.fill(0);
  parsed.secret.fill(0);
  d.code.secret.fill(0);
  return {
    expectedVersion: d.expectedVersion, salt: d.salt.slice(), secrets: d.secrets.slice(),
    envelopes: [...d.passkeys.values(), recovery, ...(d.wallet ? [d.wallet] : [])], code: d.code.code,
  };
}

export function wipeRekey(d: RekeyDraft): void {
  d.keyringKey.fill(0);
  d.payload.root.fill(0);
  d.payload.prev?.secret.fill(0);
  d.code.secret.fill(0);
  d.passkeys.clear();
  d.wallet = null;
}
