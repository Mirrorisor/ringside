/**
 * Passkey spike (passkey plan PR 0): the logic behind the throwaway test page app/passkey-spike.html.
 *
 * The page answers, on real devices and wallets, the questions the passkey keys plan left open before anything ships:
 *
 * 1. Does a passkey made for Ringside's RP ID (ringsideperps.com, the page on app.ringsideperps.com) give a real,
 *    32-byte WebAuthn PRF output, with user verification, at registration or only on a later get()?
 * 2. Is that output stable (the same input gives the same output on every get, and on every device a synced passkey
 *    reaches) and separated (two inputs give two outputs)?
 * 3. Does a wallet sign a Sign In With Solana text with no nonce and no issued-at time (the layout the wallet way in
 *    uses, plan PR 9), does it sign it the same way twice, and does it refuse the same text when it names another site?
 *
 * Nothing secret leaves this module: a PRF output is reduced to an 8-byte fingerprint (SHA-256 under a spike-only
 * label) before it reaches the page or the report, so two runs can be compared without showing the output. The inputs
 * are fixed spike-only constants, never a keyring salt, so these outputs can't open any envelope. Signatures are
 * fingerprinted the same way. The page sends nothing anywhere: the report is copied by hand into the spike results doc
 * (docs/superpowers/specs/2026-12-14-passkey-spike.md).
 *
 * Everything that touches `navigator.credentials` or a wallet takes it as a parameter, so tests run against fakes.
 */
import { sha256 } from "@noble/hashes/sha2.js";

const enc = new TextEncoder();

/** Ringside's passkey domain (RP ID), decided 14 Dec 2026. The app runs on app.ringsideperps.com. */
export const SPIKE_RP_ID = "ringsideperps.com";
/** The spike's two PRF inputs: fixed, so runs on different devices can be compared, and spike-only, so they unlock nothing. */
export const SPIKE_PRF_INPUT_A = sha256(enc.encode("ringside-spike/prf/a"));
export const SPIKE_PRF_INPUT_B = sha256(enc.encode("ringside-spike/prf/b"));

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_BS = 0x10;

const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");

/** An 8-byte fingerprint of a secret value: enough to tell two values apart, useless for anything else. */
export function fingerprint(secret: Uint8Array): string {
  const tag = enc.encode("ringside-spike/fingerprint");
  const buf = new Uint8Array(tag.length + secret.length);
  buf.set(tag, 0);
  buf.set(secret, tag.length);
  return hex(sha256(buf).subarray(0, 8));
}

/** True when `rpId` may be used on a page at `hostname` (the same domain, or a subdomain of it). */
export function rpIdCovers(rpId: string, hostname: string): boolean {
  const r = rpId.trim().toLowerCase();
  const h = hostname.trim().toLowerCase().replace(/:\d+$/, "");
  if (!r || !h || r.includes("/") || r.includes(":")) return false;
  return h === r || h.endsWith(`.${r}`);
}

// ---- what the browser and the device report ------------------------------------------------------------------------

export interface DeviceInfo {
  userAgent: string;
  /** iOS version from the user agent, e.g. "18.3", or null when not iOS. */
  ios: string | null;
  /** iOS 18.0 to 18.3, whose cross-device (QR) PRF was broken; the plan refuses enrolment from it. */
  iosPrfBug: boolean;
  platform: string;
  /** What PublicKeyCredential.getClientCapabilities() said about PRF: true, false, or null if it didn't say. Not trusted, only recorded. */
  prfCapability: boolean | null;
  /** isUserVerifyingPlatformAuthenticatorAvailable(), or null when it couldn't be asked. */
  platformAuthenticator: boolean | null;
}

/** iOS version from a user agent ("OS 18_3 like Mac OS X" on iPhone and iPad, "Version/18.3 Mobile" as a fallback). */
export function iosVersion(ua: string): string | null {
  if (!/iPhone|iPad|iPod/.test(ua)) return null;
  const m = /OS (\d+)[_.](\d+)/.exec(ua) ?? /Version\/(\d+)\.(\d+)/.exec(ua);
  return m ? `${m[1]}.${m[2]}` : null;
}

export function iosPrfBug(ua: string): boolean {
  const v = iosVersion(ua);
  if (!v) return false;
  const [maj, min] = v.split(".").map(Number);
  return maj === 18 && min <= 3;
}

/** What the browser reports about itself. `pkc` is window.PublicKeyCredential, or undefined. */
export async function readDevice(ua: string, platform: string, pkc: unknown): Promise<DeviceInfo> {
  const P = pkc as {
    getClientCapabilities?: () => Promise<Record<string, boolean>>;
    isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean>;
  } | undefined;
  let prfCapability: boolean | null = null;
  let platformAuthenticator: boolean | null = null;
  try {
    const caps = P?.getClientCapabilities ? await P.getClientCapabilities() : null;
    if (caps && typeof caps["extension:prf"] === "boolean") prfCapability = caps["extension:prf"];
  } catch { /* not asked */ }
  try {
    if (P?.isUserVerifyingPlatformAuthenticatorAvailable) platformAuthenticator = await P.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch { /* not asked */ }
  return { userAgent: ua, ios: iosVersion(ua), iosPrfBug: iosPrfBug(ua), platform, prfCapability, platformAuthenticator };
}

// ---- WebAuthn options -----------------------------------------------------------------------------------------------

const buf = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;

export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

/** Options for navigator.credentials.create(): the same settings the real set-up uses (plan PR 5), with input A at registration. */
export function createOptions(p: { rpId: string; userId: Uint8Array; userName: string; challenge?: Uint8Array }): CredentialCreationOptions {
  return {
    publicKey: {
      rp: { id: p.rpId, name: "Ringside passkey test" },
      user: { id: buf(p.userId), name: p.userName, displayName: p.userName },
      challenge: buf(p.challenge ?? randomBytes(32)),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      attestation: "none",
      timeout: 120_000,
      extensions: { prf: { eval: { first: buf(SPIKE_PRF_INPUT_A) } } } as AuthenticationExtensionsClientInputs,
    },
  };
}

/** Options for navigator.credentials.get(): inputs A and B, so one tap shows stability (A again) and separation (B). */
export function getOptions(p: { rpId: string; allow?: Uint8Array[]; challenge?: Uint8Array }): CredentialRequestOptions {
  return {
    publicKey: {
      rpId: p.rpId,
      challenge: buf(p.challenge ?? randomBytes(32)),
      userVerification: "required",
      timeout: 120_000,
      ...(p.allow?.length ? { allowCredentials: p.allow.map((id) => ({ type: "public-key" as const, id: buf(id) })) } : {}),
      extensions: { prf: { eval: { first: buf(SPIKE_PRF_INPUT_A), second: buf(SPIKE_PRF_INPUT_B) } } } as AuthenticationExtensionsClientInputs,
    },
  };
}

// ---- reading what came back -----------------------------------------------------------------------------------------

const toBytes = (b: unknown): Uint8Array | null => {
  if (b instanceof Uint8Array) return new Uint8Array(b);
  if (b instanceof ArrayBuffer) return new Uint8Array(b.slice(0));
  if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  return null;
};

interface CredLike {
  rawId?: unknown;
  authenticatorAttachment?: string | null;
  response?: { authenticatorData?: unknown; getAuthenticatorData?: () => unknown; getTransports?: () => string[] };
  getClientExtensionResults?: () => { prf?: { enabled?: boolean; results?: { first?: unknown; second?: unknown } } };
}

/** One passkey call as seen by the page. Secrets appear only as fingerprints. */
export interface PasskeyObservation {
  call: "create" | "get";
  /** Fingerprint of the credential's raw id, to tell passkeys apart. */
  credential: string | null;
  attachment: string | null;
  transports: string[];
  /** Flags from the authenticator data, or null when it couldn't be read. */
  userPresent: boolean | null;
  userVerified: boolean | null;
  /** Backup eligible / backed up: a synced passkey sets both. */
  backupEligible: boolean | null;
  backedUp: boolean | null;
  /** prf.enabled as reported (create only; get leaves it undefined). */
  prfEnabled: boolean | null;
  /** Length of each PRF output, or null when none came back. */
  firstLength: number | null;
  secondLength: number | null;
  first: string | null;
  second: string | null;
}

/** Reads a credential returned by create() or get(). Never throws on odd shapes: an odd result is itself a finding. */
export function observe(call: "create" | "get", c: unknown): PasskeyObservation {
  const cred = (c && typeof c === "object" ? c : {}) as CredLike;
  const raw = toBytes(cred.rawId);
  let data: Uint8Array | null = null;
  try {
    const r = cred.response;
    data = toBytes(r?.authenticatorData ?? (typeof r?.getAuthenticatorData === "function" ? r.getAuthenticatorData() : undefined));
  } catch { data = null; }
  const f = data && data.length >= 37 ? data[32] : null;
  let transports: string[] = [];
  try { transports = typeof cred.response?.getTransports === "function" ? cred.response.getTransports().map(String) : []; } catch { transports = []; }
  let ext: ReturnType<NonNullable<CredLike["getClientExtensionResults"]>> = {};
  try { ext = typeof cred.getClientExtensionResults === "function" ? cred.getClientExtensionResults() ?? {} : {}; } catch { ext = {}; }
  const first = toBytes(ext.prf?.results?.first);
  const second = toBytes(ext.prf?.results?.second);
  return {
    call,
    credential: raw && raw.length ? fingerprint(raw) : null,
    attachment: typeof cred.authenticatorAttachment === "string" ? cred.authenticatorAttachment : null,
    transports,
    userPresent: f === null ? null : (f & FLAG_UP) !== 0,
    userVerified: f === null ? null : (f & FLAG_UV) !== 0,
    backupEligible: f === null ? null : (f & FLAG_BE) !== 0,
    backedUp: f === null ? null : (f & FLAG_BS) !== 0,
    prfEnabled: typeof ext.prf?.enabled === "boolean" ? ext.prf.enabled : null,
    firstLength: first ? first.length : null,
    secondLength: second ? second.length : null,
    first: first && first.length ? fingerprint(first) : null,
    second: second && second.length ? fingerprint(second) : null,
  };
}

/** A browser error, kept as its name and message only. */
export interface CallError { call: "create" | "get"; name: string; message: string }
export function callError(call: "create" | "get", e: unknown): CallError {
  const o = (e && typeof e === "object" ? e : {}) as { name?: unknown; message?: unknown };
  return { call, name: typeof o.name === "string" ? o.name : "Error", message: typeof o.message === "string" ? o.message.slice(0, 200) : String(e).slice(0, 200) };
}

// ---- the verdict ------------------------------------------------------------------------------------------------------

/**
 * What one device run shows, in the plan's terms:
 * - works: a 32-byte PRF output with user verification, the same output for input A on every get (and at create, if
 *   one came back there), and a different output for input B.
 * - works-after-get: as works, but no output at registration although prf.enabled was true (Chrome and Edge on Windows
 *   before 147): set-up must ask once more with get(), which plan PR 5 already does.
 * - no-prf: no output, or not 32 bytes. Treat this provider as having no PRF.
 * - no-uv: the passkey didn't verify the user; the real set-up refuses it.
 * - unstable: input A gave two different outputs, or A and B gave the same; never trust this provider.
 * - incomplete: not enough calls yet (make a passkey, then unlock at least twice).
 * - failed: the browser refused every call; see the errors.
 */
export type PrfVerdict = "works" | "works-after-get" | "no-prf" | "no-uv" | "unstable" | "incomplete" | "failed";

export const VERDICT_COPY: Record<PrfVerdict, string> = {
  works: "PRF works: 32-byte output at set-up and unlock, stable, user verified.",
  "works-after-get": "PRF works, but only from unlock: set-up needs the extra get() (plan PR 5 does this).",
  "no-prf": "No usable PRF output: treat this passkey provider as having no PRF.",
  "no-uv": "The passkey didn't verify the user (no face, fingerprint or PIN): the real set-up refuses it.",
  unstable: "PRF output changed for the same input, or matched for different inputs: don't trust this provider.",
  incomplete: "Not enough runs yet: make a test passkey, then unlock with it at least twice.",
  failed: "The browser refused the passkey calls: see the errors.",
};

export function prfVerdict(runs: PasskeyObservation[], errors: CallError[] = []): PrfVerdict {
  const gets = runs.filter((r) => r.call === "get");
  const create = runs.find((r) => r.call === "create") ?? null;
  if (!runs.length) return errors.length ? "failed" : "incomplete";
  if (runs.some((r) => r.userVerified === false)) return "no-uv";
  const outputs = [create, ...gets].filter((r): r is PasskeyObservation => !!r && r.first !== null);
  if (outputs.some((r) => r.firstLength !== 32 || (r.secondLength !== null && r.secondLength !== 32))) return "no-prf";
  if (gets.length && gets.every((r) => r.first === null)) return "no-prf";
  if (!gets.length && create && create.first === null && create.prfEnabled !== true) return "no-prf";
  if (gets.length < 2) return "incomplete";
  if (gets.some((r) => r.first === null || r.second === null)) return "no-prf";
  const a = new Set(outputs.filter((r) => r.credential === outputs[0].credential).map((r) => r.first));
  if (a.size !== 1) return "unstable";
  if (gets.some((r) => r.first === r.second)) return "unstable";
  return create && create.first === null ? "works-after-get" : "works";
}

// ---- wallets: the Sign In With Solana checks ---------------------------------------------------------------------------

/** A host as the page sees it: lower-case labels and an optional port. Same rule as the wallet way in (plan PR 9). */
const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::[0-9]{1,5})?$/;
export const isSiwsDomain = (d: string) => d.length <= 253 && HOST.test(d);

/**
 * The text a wallet is asked to sign. Same SIWS layout as the wallet way in (plan PR 9's walletKeyText): no nonce, no
 * issued-at time. Its statement says it unlocks nothing, so a signature taken during the spike is worth nothing.
 */
export function siwsText(domain: string, wallet: string, chainId = "devnet"): string {
  if (!isSiwsDomain(domain)) throw new Error("this address can't go in a sign-in message");
  return (
    `${domain} wants you to sign in with your Solana account:\n` +
    `${wallet}\n\n` +
    `Ringside passkey test: checks how this wallet signs. This signature unlocks nothing.\n\n` +
    `URI: https://${domain}\n` +
    `Version: 1\n` +
    `Chain ID: ${chainId}`
  );
}

/** Another site's address for the look-alike check: the page's own host with its last label changed. */
export function lookalikeDomain(host: string): string {
  const [name, port] = host.toLowerCase().split(":");
  const labels = name.split(".");
  const last = labels.pop() ?? "com";
  const swapped = last === "co" ? "net" : last === "com" ? "co" : "com";
  const out = labels.length ? [...labels, swapped].join(".") : `${name}.example`;
  return port ? `${out}:${port}` : out;
}

/** One signMessage attempt: a signature fingerprint, or the wallet's refusal as name, code and message. */
export type SignAttempt = { ok: true; signature: string; length: number } | { ok: false; name: string; code: string | null; message: string };

export function signAttempt(result: unknown, error?: unknown): SignAttempt {
  if (error !== undefined) {
    const o = (error && typeof error === "object" ? error : {}) as { name?: unknown; code?: unknown; message?: unknown };
    return {
      ok: false,
      name: typeof o.name === "string" ? o.name : "Error",
      code: typeof o.code === "number" || typeof o.code === "string" ? String(o.code) : null,
      message: (typeof o.message === "string" ? o.message : String(error)).slice(0, 200),
    };
  }
  const sig = toBytes(result);
  if (!sig || sig.length === 0) return { ok: false, name: "BadResult", code: null, message: "no signature came back" };
  return { ok: true, signature: fingerprint(sig), length: sig.length };
}

export interface WalletRun {
  wallet: string;
  /** Signing the page's own SIWS text, twice. */
  own: SignAttempt[];
  /** Signing the same text naming another site. */
  lookalike: SignAttempt | null;
}

/**
 * What a wallet run shows:
 * - signsOwn: it signed the page's own nonce-free SIWS text (plan open question: does Phantom accept it?).
 * - stable: it gave the same signature twice (needed for the wallet way in; MPC wallets fail this).
 * - checksDomain: "yes" when it refused the look-alike text, "no" when it signed it, "unknown" when not tried or the
 *   own text failed too (a refusal of both says nothing about domains).
 */
export interface WalletVerdict { signsOwn: boolean; stable: boolean | null; checksDomain: "yes" | "no" | "unknown"; note: string }

export function walletVerdict(run: WalletRun): WalletVerdict {
  const okOwn = run.own.filter((a): a is Extract<SignAttempt, { ok: true }> => a.ok);
  const signsOwn = okOwn.length > 0;
  const stable = okOwn.length >= 2 ? okOwn.every((a) => a.signature === okOwn[0].signature && a.length === 64) : null;
  let checksDomain: WalletVerdict["checksDomain"] = "unknown";
  if (signsOwn && run.lookalike) checksDomain = run.lookalike.ok ? "no" : "yes";
  const parts: string[] = [];
  if (!signsOwn) {
    const e = run.own.find((a) => !a.ok) as Extract<SignAttempt, { ok: false }> | undefined;
    parts.push(e ? `refused the page's own text (${e.code ?? e.name})` : "not tried");
  } else {
    parts.push("signs a SIWS text with no nonce or time");
    if (stable === true) parts.push("same signature twice");
    else if (stable === false) parts.push("different signatures each time (no wallet way in)");
    if (checksDomain === "yes") {
      const e = run.lookalike as Extract<SignAttempt, { ok: false }>;
      parts.push(`refuses another site's text (${e.code ?? e.name})`);
    } else if (checksDomain === "no") parts.push("signs another site's text: no domain check");
  }
  return { signsOwn, stable, checksDomain, note: parts.join("; ") };
}

// ---- the report ---------------------------------------------------------------------------------------------------------

export interface SpikeReport {
  version: 1;
  at: string;
  host: string;
  rpId: string;
  /** What the tester typed: which phone or computer, and which passkey manager. */
  deviceLabel: string;
  provider: string;
  device: DeviceInfo;
  passkey: { verdict: PrfVerdict; runs: PasskeyObservation[]; errors: CallError[] };
  wallets: (WalletRun & { verdict: WalletVerdict })[];
}

export function buildReport(p: Omit<SpikeReport, "version" | "passkey" | "wallets"> & { runs: PasskeyObservation[]; errors: CallError[]; wallets: WalletRun[] }): SpikeReport {
  return {
    version: 1,
    at: p.at,
    host: p.host,
    rpId: p.rpId,
    deviceLabel: p.deviceLabel.trim().slice(0, 80),
    provider: p.provider.trim().slice(0, 80),
    device: p.device,
    passkey: { verdict: prfVerdict(p.runs, p.errors), runs: p.runs, errors: p.errors },
    wallets: p.wallets.map((w) => ({ ...w, verdict: walletVerdict(w) })),
  };
}

const cell = (s: string) => s.replace(/[|\n\r]/g, " ").replace(/\s+/g, " ").trim() || "?";

/** The device table row for the spike results doc. */
export function deviceRow(r: SpikeReport): string {
  const runs = r.passkey.runs;
  const synced = runs.some((x) => x.backedUp === true) ? "synced" : runs.some((x) => x.backupEligible === false) ? "device-bound" : "?";
  const create = runs.find((x) => x.call === "create");
  const fp = runs.find((x) => x.first)?.first ?? "none";
  const notes = [
    create ? `PRF at set-up: ${create.first ? "yes" : create.prfEnabled ? "enabled, no output" : "no"}` : "no set-up run",
    `${runs.filter((x) => x.call === "get").length} unlocks`,
    r.device.prfCapability === null ? "capability flag: not reported" : `capability flag: ${r.device.prfCapability}`,
    r.device.iosPrfBug ? "iOS 18.0-18.3 (refuse enrolment)" : "",
    ...r.passkey.errors.map((e) => `${e.call} error ${e.name}`),
  ].filter(Boolean).join("; ");
  return `| ${r.at.slice(0, 10)} | ${cell(r.deviceLabel)} | ${cell(r.provider)} | ${r.passkey.verdict} | ${synced} | ${fp} | ${cell(notes)} |`;
}

/** One wallet table row per wallet tried. */
export function walletRows(r: SpikeReport): string[] {
  return r.wallets.map((w) => `| ${r.at.slice(0, 10)} | ${cell(w.wallet)} | ${cell(r.deviceLabel)} | ${w.verdict.signsOwn ? "yes" : "no"} | ${w.verdict.stable === null ? "?" : w.verdict.stable ? "yes" : "no"} | ${w.verdict.checksDomain} | ${cell(w.verdict.note)} |`);
}
