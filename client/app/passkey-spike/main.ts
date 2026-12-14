/// <reference types="vite/client" />
// Passkey spike page (passkey plan PR 0). Throwaway: it exists to fill in the results doc
// (docs/superpowers/specs/2026-12-14-passkey-spike.md) on real phones, computers and wallets, and goes once those results
// are in. Built only with VITE_PASSKEY_SPIKE=1 (see vite.config.ts); the logic and every check live in src/zk/passkey-spike.ts.
import {
  SPIKE_RP_ID, rpIdCovers, readDevice, createOptions, getOptions, observe, callError, prfVerdict, VERDICT_COPY,
  siwsText, lookalikeDomain, signAttempt, walletVerdict, buildReport, deviceRow, walletRows, randomBytes,
  type PasskeyObservation, type CallError, type WalletRun, type DeviceInfo, type SignAttempt,
} from "../../src/zk/passkey-spike";

// A build may name another RP ID for a local test (the browser end-to-end test uses localhost); the default is Ringside's.
const RP_ID = (((import.meta.env.VITE_PASSKEY_SPIKE_RP_ID ?? "") as string).trim() || SPIKE_RP_ID).toLowerCase();
const host = location.host;
const covered = rpIdCovers(RP_ID, location.hostname);

const runs: PasskeyObservation[] = [];
const errors: CallError[] = [];
const walletRuns: WalletRun[] = [];
let device: DeviceInfo | null = null;
let made: Uint8Array | null = null; // raw id of the passkey made on this page, kept only to ask for it again
let busy = false;
let started = false; // a wallet can register while this module is still loading: paint only once everything below exists
let deviceLabel = "";
let provider = "";

// ---- tiny DOM helpers (textContent only: wallet names come from extensions) ---------------------------------------------
type Kids = (Node | string | null | false)[];
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> } = {}, kids: Kids = []): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  const { dataset, ...rest } = props;
  Object.assign(e, rest);
  if (dataset) for (const [k, v] of Object.entries(dataset)) e.dataset[k] = v;
  for (const k of kids) if (k) e.append(k);
  return e;
}
const app = document.getElementById("app")!;

// ---- wallets (Wallet Standard, as the other pages do) --------------------------------------------------------------------
type StdAccount = { address: string; publicKey: Uint8Array };
type StdWallet = { name: string; features: Record<string, any>; chains: string[] }; // eslint-disable-line @typescript-eslint/no-explicit-any
const wallets: StdWallet[] = [];
const register = (...ws: StdWallet[]) => { for (const w of ws) if (!wallets.includes(w)) wallets.push(w); if (started) paint(); return () => {}; };
window.addEventListener("wallet-standard:register-wallet", (e: Event) => (e as CustomEvent).detail?.({ register }));
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));
const signers = () => wallets.filter((w) => "standard:connect" in w.features && "solana:signMessage" in w.features && w.chains.some((c) => c.startsWith("solana:")));

async function sign(w: StdWallet, account: StdAccount, text: string): Promise<SignAttempt> {
  try {
    const [out] = await w.features["solana:signMessage"].signMessage({ account, message: new TextEncoder().encode(text) });
    return signAttempt(out?.signature);
  } catch (e) {
    return signAttempt(undefined, e);
  }
}

async function checkWallet(w: StdWallet) {
  if (busy) return;
  busy = true; paint();
  const run: WalletRun = { wallet: w.name, own: [], lookalike: null };
  try {
    const { accounts } = await w.features["standard:connect"].connect();
    const account: StdAccount | undefined = accounts?.[0];
    if (!account) throw Object.assign(new Error("the wallet shared no account"), { name: "NoAccount" });
    const own = siwsText(host, account.address);
    run.own.push(await sign(w, account, own));
    if (run.own[0].ok) {
      run.own.push(await sign(w, account, own));
      run.lookalike = await sign(w, account, siwsText(lookalikeDomain(host), account.address));
    }
  } catch (e) {
    run.own.push(signAttempt(undefined, e));
  }
  walletRuns.push(run);
  busy = false; paint();
}

// ---- passkeys ------------------------------------------------------------------------------------------------------------
async function makePasskey() {
  if (busy) return;
  busy = true; paint();
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13);
  try {
    const cred = await navigator.credentials.create(createOptions({ rpId: RP_ID, userId: randomBytes(16), userName: `ringside-test-${stamp}` }));
    const o = observe("create", cred);
    runs.push(o);
    const raw = (cred as PublicKeyCredential | null)?.rawId;
    made = raw ? new Uint8Array(raw) : null;
  } catch (e) {
    errors.push(callError("create", e));
  }
  busy = false; paint();
}

async function unlock(any: boolean) {
  if (busy) return;
  busy = true; paint();
  try {
    const cred = await navigator.credentials.get(getOptions({ rpId: RP_ID, allow: !any && made ? [made] : undefined }));
    runs.push(observe("get", cred));
  } catch (e) {
    errors.push(callError("get", e));
  }
  busy = false; paint();
}

// ---- report ---------------------------------------------------------------------------------------------------------------
const field = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
function report() {
  return buildReport({
    at: new Date().toISOString(), host, rpId: RP_ID, deviceLabel, provider,
    device: device ?? { userAgent: navigator.userAgent, ios: null, iosPrfBug: false, platform: "", prfCapability: null, platformAuthenticator: null },
    runs, errors, wallets: walletRuns,
  });
}

function reportText(): string {
  const r = report();
  return [
    "Device row:", deviceRow(r), "",
    ...(r.wallets.length ? ["Wallet rows:", ...walletRows(r), ""] : []),
    "Full report:", JSON.stringify(r, null, 2),
  ].join("\n");
}

// ---- paint ----------------------------------------------------------------------------------------------------------------
function paint() {
  deviceLabel = field("deviceLabel") || deviceLabel;
  provider = field("provider") || provider;
  const verdict = prfVerdict(runs, errors);
  const good = verdict === "works" || verdict === "works-after-get";
  const cards: HTMLElement[] = [];

  cards.push(el("div", { className: "card", id: "env" }, [
    el("h2", { textContent: "This browser" }),
    el("ul", {}, [
      el("li", { textContent: `Page: ${host}` }),
      el("li", { textContent: `Passkey domain: ${RP_ID}` }, [covered ? null : el("span", { className: "bad", textContent: " (doesn't cover this page: passkeys will fail here)" })]),
      device ? el("li", { textContent: `PRF capability flag: ${device.prfCapability === null ? "not reported" : String(device.prfCapability)} (recorded only, not trusted)` }) : null,
      device ? el("li", { textContent: `Built-in passkey support: ${device.platformAuthenticator === null ? "unknown" : device.platformAuthenticator ? "yes" : "no"}` }) : null,
      device?.iosPrfBug ? el("li", { className: "bad", textContent: `iOS ${device.ios}: passkeys over QR from this version have a known PRF bug; the real set-up will refuse it.` }) : null,
    ]),
    el("label", { htmlFor: "deviceLabel", textContent: "Which phone or computer is this? (e.g. iPhone 15, iOS 18.5)" }),
    el("input", { id: "deviceLabel", value: deviceLabel, oninput: () => { deviceLabel = field("deviceLabel"); } }),
    el("label", { htmlFor: "provider", textContent: "Which passkey manager will you use? (e.g. Apple Passwords, 1Password, Windows Hello)" }),
    el("input", { id: "provider", value: provider, oninput: () => { provider = field("provider"); } }),
  ]));

  const getCount = runs.filter((r) => r.call === "get").length;
  cards.push(el("div", { className: "card", id: "passkey" }, [
    el("h2", { textContent: "1. Passkey" }),
    el("p", { className: "muted", textContent: "Make a test passkey, then unlock with it twice. Each step asks for your face, fingerprint or PIN. You can delete the test passkey from your passkey manager afterwards: it's named ringside-test." }),
    el("div", { className: "row" }, [
      el("button", { id: "make", className: runs.some((r) => r.call === "create") ? "" : "primary", textContent: "Make a test passkey", disabled: busy || !covered, onclick: () => void makePasskey() }),
      el("button", { id: "unlock", className: runs.some((r) => r.call === "create") ? "primary" : "", textContent: `Unlock with it${getCount ? ` (${getCount} done)` : ""}`, disabled: busy || !covered, onclick: () => void unlock(false) }),
      el("button", { id: "unlockAny", textContent: "Unlock with any passkey", disabled: busy || !covered, onclick: () => void unlock(true) }),
    ]),
    el("p", { id: "verdict", className: good ? "ok" : verdict === "incomplete" ? "muted" : "bad", textContent: VERDICT_COPY[verdict], dataset: { verdict } }),
    errors.length ? el("ul", { id: "errors" }, errors.map((e) => el("li", { className: "bad", textContent: `${e.call}: ${e.name}: ${e.message}` }))) : null,
  ]));

  const list = signers();
  cards.push(el("div", { className: "card", id: "wallets" }, [
    el("h2", { textContent: "2. Wallet" }),
    el("p", { className: "muted", textContent: "Optional. Your wallet is asked to sign the same test message twice, then once more for a different site. A wallet that checks sites should refuse the last one. None of these signatures unlocks anything." }),
    list.length
      ? el("div", { className: "row", id: "walletList" }, list.map((w) => el("button", { textContent: `Check ${w.name}`, disabled: busy, dataset: { wallet: w.name }, onclick: () => void checkWallet(w) })))
      : el("p", { className: "muted", textContent: "No Solana wallet found in this browser." }),
    walletRuns.length ? el("ul", { id: "walletResults" }, walletRuns.map((w) => { const v = walletVerdict(w); return el("li", { dataset: { checks: v.checksDomain }, textContent: `${w.wallet}: ${v.note}` }); })) : null,
  ]));

  const text = reportText();
  cards.push(el("div", { className: "card" }, [
    el("h2", { textContent: "3. Report" }),
    el("p", { className: "muted", textContent: "Copy this into the results doc. It holds fingerprints only, never a passkey output or a signature." }),
    el("div", { className: "row" }, [el("button", { id: "copy", textContent: "Copy report", onclick: () => { void navigator.clipboard?.writeText(text).catch(() => {}); } })]),
    el("pre", { id: "report", textContent: text }),
  ]));

  const focus = document.activeElement?.id;
  app.querySelectorAll(":scope > .card:not(:first-child)").forEach((c) => c.remove());
  app.append(...cards);
  if (focus) (document.getElementById(focus) as HTMLElement | null)?.focus();
}

started = true;
paint();
void readDevice(navigator.userAgent, navigator.platform ?? "", (window as { PublicKeyCredential?: unknown }).PublicKeyCredential).then((d) => { device = d; paint(); });
