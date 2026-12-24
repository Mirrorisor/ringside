/**
 * Setting up a keyring for a wallet with no ZK positions yet (passkey plan PR 6).
 *
 * The plan's rules for a brand-new wallet, all enforced here rather than left to the page:
 *
 * - two ways in before the first v2 open: one passkey and one recovery code (`hasEnoughWaysIn`);
 * - the recovery code counts only after the user types back one group of four of its characters;
 * - a passkey counts only with a real PRF result, never from an iPhone on iOS 18.0 to 18.3, and only after an
 *   unlock test: a second get() for that passkey must give the same output, so a provider that returns wrong or
 *   unstable output (known WebKit security-key bugs) is caught before anything goes on chain;
 * - before the page sends init_keyring, the sealed keyring is opened again both ways and must give back the root.
 *
 * Migration (plan PR 8): a wallet that already has positions opened with wallet sign-in passes `legacySeed` (keys.ts
 * `legacySeed(signature)`, from the double-signed sign-in) to `startSetup`. The seed is sealed beside the new root, so one
 * unlock opens the new key for new positions and the old key for positions opened before; `result.keySets` lists both.
 *
 * Nothing here is stored or sent. The draft holds secrets in memory only; call `wipeSetup` once it is used or
 * abandoned. The page sends `initKeyringIx(program, { owner, ...result.onChain })` and then opens new positions
 * with `result.keys` and memo key version `MEMO_KEY_V2`.
 *
 * The passkey domain (RP ID) is the app's own host, `RINGSIDE_PASSKEY_RP_ID` (app.ringsideperps.com), so a passkey
 * works there and on hosts under it, not on the root domain or its other subdomains. A build switches passkeys on by naming
 * that domain (or "localhost" for a local test); any other value leaves them off (page/keyring.ts `passkeyGate`).
 */
import {
  newRoot, newKeyringKey, newKeyringSalt, keysFromPayload, migrationPayload, passkeyPrfInput, passkeyEnvelopeId, deriveKek, sealEnvelope,
  sealSecrets, unlock, hasEnoughWaysIn, newRecoveryCode, parseRecoveryCode, ENVELOPE_LEN, SECRET_BOX_LEN, KEYRING_SALT_LEN,
  type KeyringContext, type KeyringPayload,
} from "./keyring.js";
import { createPasskey, getPasskeyPrf, iosWithPrfBug, type CredentialsLike, type PasskeyPrf } from "./passkey.js";
import type { ZkKeys } from "./keys.js";
import { MEMO_KEY_V1, MEMO_KEY_V2, type MemoKey } from "./memo.js";

/** Why a set-up step was refused, beyond the passkey errors in passkey.ts. */
export type SetupErrorCode = "site-not-set" | "wrong-host" | "old-ios" | "passkey-changed" | "type-back" | "not-ready" | "self-check";

export const SETUP_ERROR_COPY: Record<SetupErrorCode, string> = {
  "site-not-set": "Passkeys aren't switched on for this site yet.",
  "wrong-host": "Passkeys for this site are set up for a different address, so they can't be used here.",
  "old-ios": "Passkeys from iPhones on iOS 18.0 to 18.3 can return the wrong key. Update the phone to iOS 18.4 or later, or use another passkey.",
  "passkey-changed": "This passkey gave a different key the second time, so it can't protect your trading key. Try another passkey provider.",
  "type-back": "Those characters don't match your recovery code. Check the code you wrote down and try again.",
  "not-ready": "Add a passkey and confirm your recovery code first.",
  "self-check": "Something went wrong while sealing your keys, so nothing was saved. Start again.",
};

export class SetupError extends Error {
  constructor(readonly code: SetupErrorCode) {
    super(SETUP_ERROR_COPY[code]);
    this.name = "SetupError";
  }
}

/**
 * Ringside's passkey domain (RP ID): the app's host. Only a page on app.ringsideperps.com or a host under it can use these
 * passkeys; the root site (ringsideperps.com) and its other subdomains can't. Every page on those hosts can ask a user's
 * passkey for its PRF output, the paper app on the same origin included, so only Ringside's own code may be served there.
 *
 * NEVER CHANGE this value once anyone has enrolled a passkey: a passkey belongs to the RP ID it was made for, so every
 * enrolled passkey would stop working.
 */
export const RINGSIDE_PASSKEY_RP_ID = "app.ringsideperps.com";

/** The passkey domain setting, checked against the page's host. "off" switches passkeys off. */
export function checkPasskeySite(rpId: string | null | undefined, hostname: string): { ok: true; rpId: string } | { ok: false; code: "site-not-set" | "wrong-host" } {
  const id = (rpId ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!id || id === "off") return { ok: false, code: "site-not-set" };
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9.-]+$/.test(id) || id.startsWith(".") || id.includes("..")) return { ok: false, code: "wrong-host" };
  return host === id || host.endsWith("." + id) ? { ok: true, rpId: id } : { ok: false, code: "wrong-host" };
}

/** The recovery code is 7 groups of 4 characters. */
export const RECOVERY_GROUPS = 7;

/** Secrets for a keyring that is being set up. Memory only. */
export interface SetupDraft {
  ctx: KeyringContext;
  salt: Uint8Array;
  root: Uint8Array;
  keyringKey: Uint8Array;
  recovery: { code: string; secret: Uint8Array };
  /** Which group of four (0 to 6) the user types back. */
  typeBackGroup: number;
  passkey: PasskeyPrf | null;
  codeConfirmed: boolean;
  /** Migration only: the legacy seed of the wallet's sign-in keys, sealed beside the root. Null for a new wallet. */
  legacy: Uint8Array | null;
}

/** Starts a set-up: a fresh root, keyring key, salt and recovery code. Show `draft.recovery.code` once. */
export function startSetup(ctx: KeyringContext, opts: { typeBackGroup?: number; legacySeed?: Uint8Array } = {}): SetupDraft {
  const group = opts.typeBackGroup ?? randomGroup();
  if (!Number.isInteger(group) || group < 0 || group >= RECOVERY_GROUPS) throw new Error("type-back group out of range");
  if (opts.legacySeed && opts.legacySeed.length !== 32) throw new Error("legacy seed must be 32 bytes");
  return {
    ctx, salt: newKeyringSalt(), root: newRoot(), keyringKey: newKeyringKey(), recovery: newRecoveryCode(),
    typeBackGroup: group, passkey: null, codeConfirmed: false, legacy: opts.legacySeed ? opts.legacySeed.slice() : null,
  };
}

function randomGroup(): number {
  const b = new Uint8Array(1);
  do globalThis.crypto.getRandomValues(b); while (b[0] >= 252); // 252 = 36 * 7, so every group is equally likely
  return b[0] % RECOVERY_GROUPS;
}

/** The input to `prf.eval.first` for this keyring. */
export const setupPrfInput = (d: SetupDraft) => passkeyPrfInput(d.salt);

/** Ordinal words for the type-back prompt: "Type the third group of your recovery code". */
export const GROUP_WORDS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh"] as const;

const normalise = (s: string) => s.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");

/** Constant-time comparison of two byte strings. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

/**
 * Checks the four characters the user typed back against the asked group. Read with the same forgiving rules as a
 * full code (case, spaces, O for 0, I and L for 1). Marks the code confirmed on success.
 */
export function confirmRecoveryCode(d: SetupDraft, typed: string): { ok: true } | { ok: false; reason: "length" | "mismatch" } {
  const r = typeBack(d.recovery.code, d.typeBackGroup, typed);
  if (r.ok) d.codeConfirmed = true;
  return r;
}

/** Whether `typed` is group `group` (0 to 6) of `code`, read with the same forgiving rules as a full code. */
export function typeBack(code: string, group: number, typed: string): { ok: true } | { ok: false; reason: "length" | "mismatch" } {
  const want = code.split("-")[group] ?? "";
  const got = normalise(typed);
  if (got.length !== 4) return { ok: false, reason: "length" };
  const enc = new TextEncoder();
  if (want.length !== 4 || !sameBytes(enc.encode(got), enc.encode(want))) return { ok: false, reason: "mismatch" };
  return { ok: true };
}

/** A random group index for the type-back check. */
export const randomTypeBackGroup = (): number => randomGroup();

export interface EnrollParams {
  rpId: string;
  rpName?: string;
  userAgent?: string;
  credentials?: CredentialsLike;
}

/** A short form of the wallet address for the passkey manager's list: "AbCd…WxYz". */
export const shortAddress = (owner: KeyringContext["owner"]) => { const s = owner.toBase58(); return `${s.slice(0, 4)}…${s.slice(-4)}`; };

/**
 * The WebAuthn user of one new passkey. An authenticator keeps one discoverable passkey per (RP ID, user.id) and
 * replaces it when the same id is used again, so every passkey gets its own random id, never the wallet address. The
 * name tells a wallet's passkeys apart in the passkey manager: cluster, wallet, date and a few characters of the id.
 */
export function newPasskeyUser(ctx: KeyringContext, now: number = Date.now()): { userId: Uint8Array; userName: string } {
  const userId = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const tag = Array.from(userId.slice(0, 3), (b) => b.toString(16).padStart(2, "0")).join("");
  return { userId, userName: `${ctx.cluster} ${shortAddress(ctx.owner)} ${new Date(now).toISOString().slice(0, 10)} #${tag}` };
}

/**
 * Makes the wallet's passkey and runs the unlock test: a second get() for that passkey only must give the same
 * PRF output. Throws a PasskeyError (passkey.ts) or a SetupError. The user sees two or three passkey prompts.
 */
export async function enrollPasskey(d: SetupDraft, p: EnrollParams): Promise<void> {
  if (p.userAgent && iosWithPrfBug(p.userAgent)) throw new SetupError("old-ios");
  const prfInput = setupPrfInput(d);
  const made = await createPasskey({
    rpId: p.rpId, rpName: p.rpName ?? "Ringside", ...newPasskeyUser(d.ctx),
    prfInput, credentials: p.credentials,
  });
  const again = await getPasskeyPrf({ rpId: p.rpId, prfInput, allow: [made.rawId], credentials: p.credentials });
  if (!sameBytes(made.prfOutput, again.prfOutput)) throw new SetupError("passkey-changed");
  if (d.passkey) d.passkey.prfOutput.fill(0);
  d.passkey = made;
}

/** What init_keyring takes, with the keys to use from now on. */
export interface SetupResult {
  onChain: { salt: Uint8Array; secrets: Uint8Array; envelopes: Uint8Array[] };
  keys: ZkKeys;
  /** The memo key for new positions: v2 keys write memo key version 1. */
  memo: MemoKey;
  /** Every key set the keyring opens, new positions' first; after a migration the second opens positions made with wallet sign-in. */
  keySets: { keys: ZkKeys; memo: MemoKey }[];
}

/**
 * Seals the keyring once a passkey is enrolled and the recovery code confirmed, then opens it again with each way in
 * and checks that the root comes back. Throws SetupError("not-ready") or ("self-check").
 */
export function finishSetup(d: SetupDraft): SetupResult {
  if (!d.passkey || !d.codeConfirmed) throw new SetupError("not-ready");
  const { ctx, salt, keyringKey, root } = d;
  const passkeyKek = deriveKek("passkey", d.passkey.prfOutput, salt);
  const recoveryKek = deriveKek("recovery", d.recovery.secret, salt);
  const envelopes = [
    sealEnvelope(ctx, "passkey", passkeyKek, keyringKey, { id: passkeyEnvelopeId(d.passkey.rawId) }),
    sealEnvelope(ctx, "recovery", recoveryKek, keyringKey),
  ];
  const payload: KeyringPayload = d.legacy ? migrationPayload(root, d.legacy) : { root, prev: null };
  const secrets = sealSecrets(ctx, keyringKey, payload);
  const prevOk = (p: KeyringPayload) => (d.legacy ? p.prev?.kind === "v1-seed" && sameBytes(p.prev.secret, d.legacy) : p.prev === null);

  const reread = parseRecoveryCode(d.recovery.code);
  const checks = [
    unlock(ctx, { envelopes, secrets }, "passkey", passkeyKek, d.passkey.rawId),
    reread.ok ? unlock(ctx, { envelopes, secrets }, "recovery", deriveKek("recovery", reread.secret, salt)) : null,
  ];
  const sizesOk = salt.length === KEYRING_SALT_LEN && secrets.length === SECRET_BOX_LEN && envelopes.every((e) => e.length === ENVELOPE_LEN);
  if (!sizesOk || !hasEnoughWaysIn(envelopes) || checks.some((c) => !c || !prevOk(c.payload) || !sameBytes(c.payload.root, root))) {
    throw new SetupError("self-check");
  }
  const { current: keys, previous } = keysFromPayload(payload);
  const memo: MemoKey = { memoKey: keys.memoKey, keyVersion: MEMO_KEY_V2 };
  const keySets = [{ keys, memo }];
  if (previous) keySets.push({ keys: previous, memo: { memoKey: previous.memoKey, keyVersion: MEMO_KEY_V1 } });
  return { onChain: { salt: salt.slice(), secrets, envelopes }, keys, memo, keySets };
}

/** Zeroes the draft's secrets. The recovery code string can't be zeroed; drop every reference to the draft. */
export function wipeSetup(d: SetupDraft): void {
  d.root.fill(0);
  d.keyringKey.fill(0);
  d.recovery.secret.fill(0);
  d.passkey?.prfOutput.fill(0);
  d.passkey = null;
  d.legacy?.fill(0);
  d.legacy = null;
  d.recovery = { code: "", secret: d.recovery.secret };
  d.codeConfirmed = false;
}

// ---- the set-up screen's steps ----

/**
 * intro → passkey (prompts open) → show-code → type-back → saving (wallet signs init_keyring) → done.
 * An error keeps the step it happened in, so the page can show it beside the button that retries that step.
 */
export type SetupStep = "intro" | "passkey" | "show-code" | "type-back" | "saving" | "done";

export interface SetupState { step: SetupStep; busy: boolean; error: string | null }

export type SetupAction =
  | { type: "start-passkey" }
  | { type: "passkey-ok" }
  | { type: "code-saved" }
  | { type: "typed-back-ok" }
  | { type: "save" }
  | { type: "saved" }
  | { type: "back-to-code" }
  | { type: "failed"; message: string }
  | { type: "reset" };

export const initialSetupState: SetupState = { step: "intro", busy: false, error: null };

/** Moves the set-up screen. An action that does not fit the current step leaves the state unchanged. */
export function setupReducer(s: SetupState, a: SetupAction): SetupState {
  switch (a.type) {
    case "reset": return initialSetupState;
    case "failed": return { ...s, busy: false, error: a.message };
    case "start-passkey": return s.step === "intro" || s.step === "passkey" ? { step: "passkey", busy: true, error: null } : s;
    case "passkey-ok": return s.step === "passkey" ? { step: "show-code", busy: false, error: null } : s;
    case "code-saved": return s.step === "show-code" ? { step: "type-back", busy: false, error: null } : s;
    case "back-to-code": return s.step === "type-back" ? { step: "show-code", busy: false, error: null } : s;
    case "typed-back-ok": return s.step === "type-back" ? { step: "saving", busy: false, error: null } : s;
    case "save": return s.step === "saving" && !s.busy ? { step: "saving", busy: true, error: null } : s;
    case "saved": return s.step === "saving" && s.busy ? { step: "done", busy: false, error: null } : s;
  }
}

/** Plain copy for each step. */
export const SETUP_COPY: Record<SetupStep, { title: string; body: string; button?: string }> = {
  intro: {
    title: "Protect your trading key",
    body: "Your private positions are opened with a key only you hold. Set up two ways to unlock it: a passkey for everyday use and a recovery code in case you lose the passkey. If you lose both, open positions can't be refreshed or settled and their collateral is lost.",
    button: "Create a passkey",
  },
  passkey: {
    title: "Create a passkey",
    body: "Follow your device's prompts. It will ask twice: once to make the passkey and once to check that it works.",
    button: "Try again",
  },
  "show-code": {
    title: "Write down your recovery code",
    body: "This code unlocks your trading key if you lose your passkey. Write it on paper or save it in your password manager. It won't be shown again.",
    button: "I've saved it",
  },
  "type-back": {
    title: "Check your recovery code",
    body: "Type the {group} group of four characters from your recovery code.",
    button: "Check",
  },
  saving: {
    title: "Save your keyring",
    body: "Your wallet will ask you to sign one transaction. It stores the locked copies of your key on chain and holds about 0.0066 SOL as rent, which comes back if you close the keyring.",
    button: "Sign and save",
  },
  done: {
    title: "You're set up",
    body: "New positions use your new key. Next time, one passkey tap unlocks them.",
  },
};
