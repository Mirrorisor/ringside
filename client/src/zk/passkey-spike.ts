/**
 * Passkey spike (passkey plan PR 0): the logic behind the throwaway test page app/passkey-spike.html.
 *
 * The page answers, on real devices and wallets:
 *
 * 1. Does a passkey made for Ringside's RP ID give a real 32-byte WebAuthn PRF output with user verification, at registration or only
 *    on a later get()?
 * 2. Is that output stable (the same input gives the same output) and separate (two inputs give two outputs)?
 * 3. Does a wallet sign a Sign In With Solana text with a fixed nonce and no issued-at time (the layout the wallet way in uses), does it
 *    sign it the same way twice, and does it refuse the same text when it names another site?
 *
 * The passkey calls are passkey.ts's createPasskey and getPasskeyPrf, so what works here is what works on the private page. The PRF
 * inputs are fixed spike-only constants, never a keyring salt, and the wallet text is the wallet way in's layout with a statement that
 * says it unlocks nothing: neither can open any envelope or derive any key. A PRF output or signature is reduced to an 8-byte
 * fingerprint before it reaches the page or the report. The page sends and stores nothing.
 *
 * Everything that touches `navigator.credentials` or a wallet takes it as a parameter, so tests run against fakes.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { PublicKey } from "@solana/web3.js";
import { createPasskey, getPasskeyPrf, iosWithPrfBug, passkeyErrorFrom, type CredentialsLike, type PasskeyErrorCode, type PasskeyPrf } from "./passkey.js";
import { walletKeyText } from "./siws.js";
import { passkeyGate } from "./page/keyring.js";
import { resolveDomain } from "./page/domain.js";

const enc = new TextEncoder();

/** The spike's two PRF inputs: fixed, so runs on different devices can be compared, and spike-only, so they unlock nothing. */
export const SPIKE_PRF_INPUT_A = sha256(enc.encode("ringside-spike/prf/a"));
export const SPIKE_PRF_INPUT_B = sha256(enc.encode("ringside-spike/prf/b"));

const FLAG_UP = 0x01, FLAG_UV = 0x04, FLAG_BE = 0x08, FLAG_BS = 0x10;
const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");

/** An 8-byte fingerprint of a secret value: enough to tell two values apart, useless for anything else. */
export function fingerprint(secret: Uint8Array): string {
  const tag = enc.encode("ringside-spike/fingerprint");
  const buf = new Uint8Array(tag.length + secret.length);
  buf.set(tag, 0);
  buf.set(secret, tag.length);
  return hex(sha256(buf).subarray(0, 8));
}

/**
 * Whether the page may ask for passkeys, and for which domain: the pilot page's own rule (passkeyGate, on devnet) over the same two
 * build settings, VITE_ZK_PASSKEY_RP_ID and VITE_RINGSIDE_DOMAIN.
 */
export function spikeSite(o: { rpSetting: string | undefined; domainSetting: string; host: string; hostname: string }): { on: boolean; rpId: string } {
  const siteOk = resolveDomain(o.domainSetting, o.host).ok;
  return passkeyGate({ setting: o.rpSetting, hostname: o.hostname, cluster: "devnet", siteOk, configured: true });
}

// ---- what the browser and the device report ------------------------------------------------------------------------

export interface DeviceInfo {
  userAgent: string;
  /** iOS version from the user agent, e.g. "18.3", or null when not iOS. */
  ios: string | null;
  /** A version the private page refuses enrolment from (passkey.ts). */
  iosPrfBug: boolean;
  platform: string;
  /** What PublicKeyCredential.getClientCapabilities() said about PRF, or null if it didn't say. Only recorded. */
  prfCapability: boolean | null;
  platformAuthenticator: boolean | null;
}

export function iosVersion(ua: string): string | null {
  if (!/iPhone|iPad|iPod/.test(ua)) return null;
  const m = /OS (\d+)[_.](\d+)/.exec(ua) ?? /Version\/(\d+)\.(\d+)/.exec(ua);
  return m ? `${m[1]}.${m[2]}` : null;
}

/** What the browser reports about itself. `pkc` is window.PublicKeyCredential, or undefined. */
export async function readDevice(ua: string, platform: string, pkc: unknown): Promise<DeviceInfo> {
  const P = pkc as {
    getClientCapabilities?: () => Promise<Record<string, boolean>>;
    isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean>;
  } | undefined;
  let prfCapability: boolean | null = null, platformAuthenticator: boolean | null = null;
  try {
    const caps = P?.getClientCapabilities ? await P.getClientCapabilities() : null;
    if (caps && typeof caps["extension:prf"] === "boolean") prfCapability = caps["extension:prf"];
  } catch { /* not asked */ }
  try {
    if (P?.isUserVerifyingPlatformAuthenticatorAvailable) platformAuthenticator = await P.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch { /* not asked */ }
  return { userAgent: ua, ios: iosVersion(ua), iosPrfBug: iosWithPrfBug(ua), platform, prfCapability, platformAuthenticator };
}

// ---- what a credential carried (for the report) -----------------------------------------------------------------------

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
  getClientExtensionResults?: () => { prf?: { enabled?: boolean; results?: { first?: unknown } } };
}

/** One raw create() or get() result. Secrets appear only as fingerprints. */
export interface Observation {
  call: "create" | "get";
  attachment: string | null;
  transports: string[];
  userPresent: boolean | null;
  userVerified: boolean | null;
  /** A synced passkey sets both. */
  backupEligible: boolean | null;
  backedUp: boolean | null;
  /** prf.enabled as reported (create only). */
  prfEnabled: boolean | null;
  firstLength: number | null;
  first: string | null;
}

/** Never throws on odd shapes: an odd result is itself a finding. */
export function observe(call: "create" | "get", c: unknown): Observation {
  const cred = (c && typeof c === "object" ? c : {}) as CredLike;
  let data: Uint8Array | null = null;
  try {
    const r = cred.response;
    data = toBytes(r?.authenticatorData ?? (typeof r?.getAuthenticatorData === "function" ? r.getAuthenticatorData() : undefined));
  } catch { data = null; }
  const f = data && data.length >= 37 ? data[32] : null;
  const flag = (bit: number) => (f === null ? null : (f & bit) !== 0);
  let transports: string[] = [];
  try { transports = typeof cred.response?.getTransports === "function" ? cred.response.getTransports().map(String) : []; } catch { transports = []; }
  let ext: ReturnType<NonNullable<CredLike["getClientExtensionResults"]>> = {};
  try { ext = typeof cred.getClientExtensionResults === "function" ? cred.getClientExtensionResults() ?? {} : {}; } catch { ext = {}; }
  const first = toBytes(ext.prf?.results?.first);
  return {
    call,
    attachment: typeof cred.authenticatorAttachment === "string" ? cred.authenticatorAttachment : null,
    transports,
    userPresent: flag(FLAG_UP), userVerified: flag(FLAG_UV), backupEligible: flag(FLAG_BE), backedUp: flag(FLAG_BS),
    prfEnabled: typeof ext.prf?.enabled === "boolean" ? ext.prf.enabled : null,
    firstLength: first ? first.length : null,
    first: first && first.length ? fingerprint(first) : null,
  };
}

// ---- the passkey steps, through passkey.ts ---------------------------------------------------------------------------

export type SpikeStep =
  | { step: "set-up" | "unlock" | "unlock-b"; ok: true; credential: string; output: string; /** set-up only: an output came with create() itself. */ atCreate?: boolean }
  | { step: "set-up" | "unlock" | "unlock-b"; ok: false; code: PasskeyErrorCode; error: string };

function done(step: SpikeStep["step"], r: PasskeyPrf, atCreate?: boolean): SpikeStep {
  const out: SpikeStep = { step, ok: true, credential: fingerprint(r.rawId), output: fingerprint(r.prfOutput), ...(atCreate === undefined ? {} : { atCreate }) };
  r.prfOutput.fill(0);
  return out;
}
function refused(step: SpikeStep["step"], e: unknown): SpikeStep {
  const err = passkeyErrorFrom(e);
  const d = err.detail as { name?: unknown } | undefined;
  return { step, ok: false, code: err.code, error: errorName(d?.name ?? err.name) };
}

/** Makes a test passkey as the private page makes one (createPasskey), with input A. `made` gets its raw id. */
export async function spikeSetUp(p: { rpId: string; credentials: CredentialsLike; made?: (rawId: Uint8Array) => void }): Promise<SpikeStep> {
  let atCreate = false;
  const credentials: CredentialsLike = {
    create: async (o) => { const c = await p.credentials.create(o); atCreate = observe("create", c).first !== null; return c; },
    get: (o) => p.credentials.get(o),
  };
  const id = new Uint8Array(16);
  globalThis.crypto.getRandomValues(id);
  const userName = `ringside-test-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 13)}`;
  try {
    const r = await createPasskey({ rpId: p.rpId, rpName: "Ringside passkey test", userId: id, userName, prfInput: SPIKE_PRF_INPUT_A, credentials });
    p.made?.(r.rawId);
    return done("set-up", r, atCreate);
  } catch (e) {
    return refused("set-up", e);
  }
}

/** Unlocks as the private page does (getPasskeyPrf), with input A or B. No `allow` offers every passkey of the site. */
export async function spikeUnlock(p: { rpId: string; input: "a" | "b"; allow?: Uint8Array[]; credentials: CredentialsLike }): Promise<SpikeStep> {
  const step = p.input === "a" ? "unlock" : "unlock-b";
  try {
    return done(step, await getPasskeyPrf({ rpId: p.rpId, prfInput: p.input === "a" ? SPIKE_PRF_INPUT_A : SPIKE_PRF_INPUT_B, allow: p.allow, credentials: p.credentials }));
  } catch (e) {
    return refused(step, e);
  }
}

// ---- the verdict ------------------------------------------------------------------------------------------------------

/** What the page says about the test passkeys it leaves behind. `made` counts this visit's create() calls that returned a passkey. */
export function cleanupNote(made: number): string {
  return `This visit made ${made} test passkey${made === 1 ? "" : "s"}. When you're done, delete every passkey named ringside-test-<time> in your passkey manager, including any from earlier visits.`;
}

export type PrfVerdict = "works" | "works-after-get" | "no-prf" | "no-uv" | "unstable" | "incomplete" | "failed";

export const VERDICT_COPY: Record<PrfVerdict, string> = {
  works: "PRF works: 32-byte output at set-up and unlock, stable, user verified.",
  "works-after-get": "PRF works, but only from unlock: set-up needs the extra get() (the private page does this).",
  "no-prf": "No usable PRF output: treat this passkey provider as having no PRF.",
  "no-uv": "The passkey didn't verify the user (no face, fingerprint or PIN): the private page refuses it.",
  unstable: "PRF output changed for the same input, or matched for different inputs: don't trust this provider.",
  incomplete: "Not enough runs yet: make a test passkey, unlock with it twice, then unlock with the second input.",
  failed: "The passkey calls did not finish: see the errors.",
};

export function prfVerdict(steps: SpikeStep[]): PrfVerdict {
  const codes = steps.flatMap((s) => (s.ok ? [] : [s.code]));
  if (codes.includes("not-verified")) return "no-uv";
  if (codes.includes("no-prf") || codes.includes("bad-result")) return "no-prf";
  const ok = steps.filter((s): s is Extract<SpikeStep, { ok: true }> => s.ok);
  if (!ok.length) return codes.length ? "failed" : "incomplete";
  const same = ok.filter((s) => s.credential === ok[0].credential);
  const a = new Set(same.filter((s) => s.step !== "unlock-b").map((s) => s.output));
  const b = new Set(same.filter((s) => s.step === "unlock-b").map((s) => s.output));
  if (a.size > 1 || b.size > 1 || [...b].some((x) => a.has(x))) return "unstable";
  if (same.filter((s) => s.step === "unlock").length < 2 || !b.size) return "incomplete";
  return ok.some((s) => s.step === "set-up" && s.atCreate === false) ? "works-after-get" : "works";
}

// ---- wallets: the Sign In With Solana checks ---------------------------------------------------------------------------

const STATEMENT = "Ringside passkey test: checks how this wallet signs. This signature unlocks nothing.";

/** Stands in for a keyring's salt in the text's Nonce line. Not one: no keyring is made with it. */
export const SIWS_SPIKE_SALT = sha256(new TextEncoder().encode("ringside-spike/siws"));

/**
 * The text a wallet is asked to sign: the wallet way in's text (siws.ts) with its statement line replaced. That line is where the real
 * text says what it unlocks and names the program, so no signature over this one opens a keyring.
 */
export function siwsText(domain: string, wallet: string): string {
  const lines = walletKeyText({ owner: new PublicKey(wallet), program: PublicKey.default, cluster: "devnet" }, domain, SIWS_SPIKE_SALT).split("\n");
  if (!lines[3]?.startsWith("Unlock your Ringside")) throw new Error("the sign-in message layout changed: update the passkey spike");
  lines[3] = STATEMENT;
  return lines.join("\n");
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

/**
 * The report is pasted into a repo doc, so of an error it keeps only a name and a code, and only short plain tokens: never the message,
 * which may name the wallet's address. A base58 address is 32 characters or more, so it passes neither.
 */
const errorName = (n: unknown): string => (typeof n === "string" && /^[A-Za-z][A-Za-z0-9_]{0,30}$/.test(n) ? n : "Error");
const errorCode = (c: unknown): string | null => {
  const s = typeof c === "number" || typeof c === "string" ? String(c) : "";
  return /^-?[A-Za-z0-9_]{1,30}$/.test(s) ? s : null;
};

/** One signMessage attempt: a signature fingerprint, or why there is none. */
export type SignAttempt = { ok: true; signature: string; length: number } | { ok: false; name: string; code: string | null };

export function signAttempt(result: unknown, error?: unknown): SignAttempt {
  if (error !== undefined) {
    const o = (error && typeof error === "object" ? error : {}) as { name?: unknown; code?: unknown };
    return { ok: false, name: errorName(o.name), code: errorCode(o.code) };
  }
  const sig = toBytes(result);
  if (!sig || sig.length === 0) return { ok: false, name: "BadResult", code: null };
  return { ok: true, signature: fingerprint(sig), length: sig.length };
}

/** Asks for one signature and checks it against the wallet's key over the exact bytes, as the private page does. */
export async function walletSign(sign: (message: Uint8Array) => Promise<unknown>, message: Uint8Array, publicKey: Uint8Array): Promise<SignAttempt> {
  let result: unknown;
  try { result = await sign(message); } catch (e) { return signAttempt(undefined, e ?? new Error("refused")); }
  const sig = toBytes(result);
  let good = false;
  try { good = !!sig && sig.length === 64 && ed25519.verify(sig, message, publicKey); } catch { good = false; }
  // BadSignature: the signature does not verify over the text that was asked for.
  if (!good) return { ok: false, name: "BadSignature", code: null };
  return signAttempt(sig);
}

export interface WalletRun {
  wallet: string;
  /** Signing the page's own text, twice. */
  own: SignAttempt[];
  /** Signing the same text naming another site. */
  lookalike: SignAttempt | null;
}

/** checksDomain is "yes" when it refused the look-alike text, "no" when it signed it, "unknown" when not tried or its own text failed too. */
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
    parts.push("signs a SIWS text with a fixed nonce and no time");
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
  version: 2;
  at: string;
  host: string;
  rpId: string;
  /** What the tester typed: which phone or computer, and which passkey manager. */
  deviceLabel: string;
  provider: string;
  device: DeviceInfo;
  passkey: { verdict: PrfVerdict; steps: SpikeStep[]; observed: Observation[] };
  wallets: (WalletRun & { verdict: WalletVerdict })[];
}

export function buildReport(p: Omit<SpikeReport, "version" | "passkey" | "wallets"> & { steps: SpikeStep[]; observed: Observation[]; wallets: WalletRun[] }): SpikeReport {
  return {
    version: 2,
    at: p.at, host: p.host, rpId: p.rpId,
    deviceLabel: p.deviceLabel.trim().slice(0, 80),
    provider: p.provider.trim().slice(0, 80),
    device: p.device,
    passkey: { verdict: prfVerdict(p.steps), steps: p.steps, observed: p.observed },
    wallets: p.wallets.map((w) => ({ ...w, verdict: walletVerdict(w) })),
  };
}

const cell = (s: string) => s.replace(/[|\n\r]/g, " ").replace(/\s+/g, " ").trim() || "?";

/** The device table row for the results doc. */
export function deviceRow(r: SpikeReport): string {
  const { steps, observed } = r.passkey;
  const synced = observed.some((x) => x.backedUp === true) ? "synced" : observed.some((x) => x.backupEligible === false) ? "device-bound" : "?";
  const setUp = steps.find((s) => s.step === "set-up");
  const fp = steps.flatMap((s) => (s.ok && s.step !== "unlock-b" ? [s.output] : []))[0] ?? "none";
  const notes = [
    !setUp ? "no set-up run" : !setUp.ok ? `set-up: ${setUp.code}` : `PRF at set-up: ${setUp.atCreate ? "yes" : "only from get"}`,
    `${steps.filter((s) => s.step === "unlock" && s.ok).length} unlocks`,
    r.device.prfCapability === null ? "capability flag: not reported" : `capability flag: ${r.device.prfCapability}`,
    r.device.iosPrfBug ? `iOS ${r.device.ios} (enrolment refused)` : "",
    ...steps.flatMap((s) => (!s.ok && s.step !== "set-up" ? [`${s.step}: ${s.code} (${s.error})`] : [])),
  ].filter(Boolean).join("; ");
  return `| ${r.at.slice(0, 10)} | ${cell(r.deviceLabel)} | ${cell(r.provider)} | ${r.passkey.verdict} | ${synced} | ${fp} | ${cell(notes)} |`;
}

/** One wallet table row per wallet tried. */
export function walletRows(r: SpikeReport): string[] {
  return r.wallets.map((w) => `| ${r.at.slice(0, 10)} | ${cell(w.wallet)} | ${cell(r.deviceLabel)} | ${w.verdict.signsOwn ? "yes" : "no"} | ${w.verdict.stable === null ? "?" : w.verdict.stable ? "yes" : "no"} | ${w.verdict.checksDomain} | ${cell(w.verdict.note)} |`);
}
