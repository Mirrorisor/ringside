/**
 * Passkeys with the WebAuthn PRF extension: the way in that the keyring trusts most (keyring.ts, passkey kind).
 *
 * A passkey made for the page's RP ID returns a secret 32-byte PRF output for a given input; keyring.ts turns it
 * into the key that opens the passkey's envelope. The browser only runs a passkey for its own RP ID, so a
 * look-alike site gets nothing. Every result here is checked before it is used:
 *
 * - user verification must have happened (the UV flag in the authenticator data), so the secret sits behind
 *   Face ID, a fingerprint or a PIN;
 * - the PRF output must be present and exactly 32 bytes. Some providers report `prf.enabled` and then return
 *   nothing, or return nothing at all; those count as "no PRF". Chrome and Edge on Windows before 147 return no
 *   output at registration even when PRF works, so `createPasskey` asks once more with get() right after.
 *
 * The RP ID (the domain the passkey belongs to) is a setting the caller passes in; it is not chosen here.
 * `credentials` defaults to `navigator.credentials` and can be replaced in tests.
 */

export const PRF_INPUT_LEN = 32;
export const PRF_OUTPUT_LEN = 32;

/** Why a passkey step failed, with copy the page can show as is. */
export type PasskeyErrorCode = "unsupported" | "cancelled" | "no-prf" | "not-verified" | "bad-result" | "wrong-site" | "already-enrolled" | "failed";

export const PASSKEY_ERROR_COPY: Record<PasskeyErrorCode, string> = {
  unsupported: "This browser can't use passkeys. Try a recent Chrome, Edge, Firefox or Safari.",
  cancelled: "The passkey prompt was closed before it finished. Try again when you're ready.",
  "no-prf": "This passkey provider can't protect your trading key. Try Apple Passwords, Google Password Manager, 1Password or a phone passkey.",
  "not-verified": "The passkey didn't ask for your face, fingerprint or PIN, so it can't protect your trading key.",
  "bad-result": "The passkey returned something unexpected. Try again, or use another passkey.",
  "wrong-site": "This passkey isn't set up for this site.",
  "already-enrolled": "That passkey is already set up for this wallet. Pick another one, or use it to unlock.",
  failed: "The passkey step didn't work. Try again.",
};

export class PasskeyError extends Error {
  constructor(readonly code: PasskeyErrorCode, readonly detail?: unknown) {
    super(PASSKEY_ERROR_COPY[code]);
    this.name = "PasskeyError";
  }
}

/** A passkey's id and its PRF output for the input that was asked for. */
export interface PasskeyPrf {
  /** The credential's raw id; keyring.ts's `passkeyEnvelopeId(rawId)` names its envelope. */
  rawId: Uint8Array;
  /** 32 bytes, secret. Keep in memory only. */
  prfOutput: Uint8Array;
}

/** What this module needs from `navigator.credentials`. */
export interface CredentialsLike {
  create(options: unknown): Promise<unknown>;
  get(options: unknown): Promise<unknown>;
}

export interface CreatePasskeyParams {
  /** The domain the passkey belongs to (the RP ID setting). */
  rpId: string;
  /** Shown by the passkey manager, e.g. "Ringside". */
  rpName: string;
  /** A stable id for this wallet's passkeys (for example the owner's public key bytes), at most 64 bytes. */
  userId: Uint8Array;
  /** Shown by the passkey manager, e.g. a short form of the wallet address. */
  userName: string;
  /** keyring.ts's `passkeyPrfInput(keyringSalt)`. */
  prfInput: Uint8Array;
  /** Raw ids of passkeys already in the keyring, so the same passkey is not enrolled twice. */
  exclude?: Uint8Array[];
  credentials?: CredentialsLike;
  /** For tests: the registration challenge. Random by default. */
  challenge?: Uint8Array;
}

export interface GetPasskeyParams {
  rpId: string;
  prfInput: Uint8Array;
  /** Limit to these raw ids; leave empty to let the user pick any of their passkeys for this site. */
  allow?: Uint8Array[];
  credentials?: CredentialsLike;
  challenge?: Uint8Array;
}

/** WebAuthn flags in byte 32 of the authenticator data. */
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const COSE_ES256 = -7;
const COSE_RS256 = -257;

function defaultCredentials(): CredentialsLike {
  const c = (globalThis as { navigator?: { credentials?: CredentialsLike } }).navigator?.credentials;
  const pkc = (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential;
  if (!c || !pkc) throw new PasskeyError("unsupported");
  return c;
}

function randomChallenge(): Uint8Array {
  const b = new Uint8Array(32);
  globalThis.crypto.getRandomValues(b);
  return b;
}

const toBuffer = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;
const toBytes = (b: unknown): Uint8Array | null => {
  if (b instanceof Uint8Array) return new Uint8Array(b);
  if (b instanceof ArrayBuffer) return new Uint8Array(b.slice(0));
  if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  return null;
};

function checkInput(prfInput: Uint8Array): void {
  if (!(prfInput instanceof Uint8Array) || prfInput.length !== PRF_INPUT_LEN) throw new Error(`prfInput must be ${PRF_INPUT_LEN} bytes`);
}

/** Maps what the browser threw to a PasskeyError. */
export function passkeyErrorFrom(e: unknown): PasskeyError {
  if (e instanceof PasskeyError) return e;
  const name = (e as { name?: string } | null)?.name;
  if (name === "NotAllowedError" || name === "AbortError") return new PasskeyError("cancelled", e);
  if (name === "SecurityError") return new PasskeyError("wrong-site", e);
  if (name === "NotSupportedError") return new PasskeyError("unsupported", e);
  if (name === "InvalidStateError") return new PasskeyError("already-enrolled", e);
  return new PasskeyError("failed", e);
}

interface CredentialShape {
  type?: string;
  rawId?: unknown;
  response?: { authenticatorData?: unknown; getAuthenticatorData?: () => unknown };
  getClientExtensionResults?: () => { prf?: { enabled?: boolean; results?: { first?: unknown } } };
}

function asCredential(c: unknown): CredentialShape {
  if (!c || typeof c !== "object") throw new PasskeyError("bad-result");
  const cred = c as CredentialShape;
  if (cred.type !== undefined && cred.type !== "public-key") throw new PasskeyError("bad-result");
  return cred;
}

/** The UV flag, from authenticator data (get) or getAuthenticatorData() (create). Null when not available. */
function flags(cred: CredentialShape): number | null {
  const r = cred.response;
  const data = toBytes(r?.authenticatorData ?? (typeof r?.getAuthenticatorData === "function" ? r.getAuthenticatorData() : undefined));
  if (!data || data.length < 37) return null;
  return data[32];
}

function rawIdOf(cred: CredentialShape): Uint8Array {
  const id = toBytes(cred.rawId);
  if (!id || id.length === 0 || id.length > 1023) throw new PasskeyError("bad-result");
  return id;
}

/** The PRF output if present and well formed; null if the provider gave none. */
function prfOf(cred: CredentialShape): { enabled: boolean | undefined; output: Uint8Array | null } {
  const ext = typeof cred.getClientExtensionResults === "function" ? cred.getClientExtensionResults() : {};
  const prf = ext?.prf;
  const first = prf?.results?.first;
  if (first === undefined) return { enabled: prf?.enabled, output: null };
  const out = toBytes(first);
  if (!out || out.length !== PRF_OUTPUT_LEN) throw new PasskeyError("bad-result");
  return { enabled: prf?.enabled, output: out };
}

/** Throws unless user verification is shown, or `required` is false and the data is simply missing. */
function requireVerified(cred: CredentialShape, required: boolean): void {
  const f = flags(cred);
  if (f === null) {
    if (required) throw new PasskeyError("bad-result");
    return;
  }
  if ((f & FLAG_UP) === 0 || (f & FLAG_UV) === 0) throw new PasskeyError("not-verified");
}

/**
 * Asks the user's passkey for its PRF output on `prfInput`. With no `allow` list the browser offers every passkey
 * this user has for `rpId`; the caller then finds the envelope by `passkeyEnvelopeId(rawId)`.
 */
export async function getPasskeyPrf(p: GetPasskeyParams): Promise<PasskeyPrf> {
  checkInput(p.prfInput);
  const credentials = p.credentials ?? defaultCredentials();
  const options = {
    publicKey: {
      rpId: p.rpId,
      challenge: toBuffer(p.challenge ?? randomChallenge()),
      userVerification: "required",
      timeout: 120_000,
      allowCredentials: (p.allow ?? []).map((id) => ({ type: "public-key", id: toBuffer(id) })),
      extensions: { prf: { eval: { first: toBuffer(p.prfInput) } } },
    },
  };
  let raw: unknown;
  try {
    raw = await credentials.get(options);
  } catch (e) {
    throw passkeyErrorFrom(e);
  }
  if (raw === null) throw new PasskeyError("cancelled");
  const cred = asCredential(raw);
  const rawId = rawIdOf(cred);
  if (p.allow && p.allow.length > 0 && !p.allow.some((a) => equal(a, rawId))) throw new PasskeyError("bad-result");
  requireVerified(cred, true);
  const { output } = prfOf(cred);
  if (!output) throw new PasskeyError("no-prf");
  return { rawId, prfOutput: output };
}

/**
 * Makes a new passkey for this wallet and returns its PRF output on `prfInput`. If the provider says PRF is
 * enabled but sent no output (older Chrome and Edge on Windows), asks once more with get() for this passkey only.
 * A provider that says nothing about PRF, or says it is not enabled, is refused ("no-prf").
 */
export async function createPasskey(p: CreatePasskeyParams): Promise<PasskeyPrf> {
  checkInput(p.prfInput);
  if (p.userId.length === 0 || p.userId.length > 64) throw new Error("userId must be 1 to 64 bytes");
  const credentials = p.credentials ?? defaultCredentials();
  const options = {
    publicKey: {
      rp: { id: p.rpId, name: p.rpName },
      user: { id: toBuffer(p.userId), name: p.userName, displayName: p.userName },
      challenge: toBuffer(p.challenge ?? randomChallenge()),
      pubKeyCredParams: [{ type: "public-key", alg: COSE_ES256 }, { type: "public-key", alg: COSE_RS256 }],
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      excludeCredentials: (p.exclude ?? []).map((id) => ({ type: "public-key", id: toBuffer(id) })),
      attestation: "none",
      timeout: 120_000,
      extensions: { prf: { eval: { first: toBuffer(p.prfInput) } } },
    },
  };
  let raw: unknown;
  try {
    raw = await credentials.create(options);
  } catch (e) {
    throw passkeyErrorFrom(e);
  }
  if (raw === null) throw new PasskeyError("cancelled");
  const cred = asCredential(raw);
  const rawId = rawIdOf(cred);
  // Registration responses may not expose authenticator data in every browser; get() below always checks UV.
  requireVerified(cred, false);
  const { enabled, output } = prfOf(cred);
  if (output) return { rawId, prfOutput: output };
  if (enabled !== true) throw new PasskeyError("no-prf");
  return getPasskeyPrf({ rpId: p.rpId, prfInput: p.prfInput, allow: [rawId], credentials });
}

/**
 * Phones on iOS 18.0 to 18.3 had cross-device PRF bugs (fixed in 18.4). True for a user agent from such a phone,
 * so the page can refuse to enroll from it. Unknown or other user agents give false.
 */
export function iosWithPrfBug(userAgent: string): boolean {
  const m = /\b(?:iPhone|iPad|iPod)\b.*?\bOS (\d+)[_.](\d+)/.exec(userAgent);
  if (!m) return false;
  const major = Number(m[1]), minor = Number(m[2]);
  return major === 18 && minor < 4;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
