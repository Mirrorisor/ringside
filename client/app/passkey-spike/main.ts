/// <reference types="vite/client" />
// Passkey spike page (passkey plan PR 0). Throwaway: it exists to fill in the results doc
// (docs/superpowers/specs/2026-12-14-passkey-spike.md) on real phones, computers and wallets, and goes once those results
// are in. Built only with VITE_PASSKEY_SPIKE=1 (see vite.config.ts); the logic and every check live in src/zk/passkey-spike.ts.
import "../polyfills";
import {
  spikeSite, readDevice, observe, spikeSetUp, spikeUnlock, prfVerdict, VERDICT_COPY, siwsText, lookalikeDomain, signAttempt, walletSign,
  walletVerdict, buildReport, deviceRow, walletRows, cleanupNote,
  type Observation, type SpikeStep, type WalletRun, type DeviceInfo,
} from "../../src/zk/passkey-spike";
import type { CredentialsLike } from "../../src/zk/passkey";

// The private page's own settings (docs/zk-devnet.md): with no passkey domain set, or on the wrong host, passkeys are off.
const host = location.host;
const site = spikeSite({
  rpSetting: (import.meta.env.VITE_ZK_PASSKEY_RP_ID ?? "") as string, domainSetting: (import.meta.env.VITE_RINGSIDE_DOMAIN ?? "") as string,
  host, hostname: location.hostname,
});
const RP_ID = site.rpId;

const steps: SpikeStep[] = [];
const observed: Observation[] = [];
const walletRuns: WalletRun[] = [];
// navigator.credentials, noting what each credential carried for the report.
const credentials: CredentialsLike = {
  create: async (o) => { const c = await navigator.credentials.create(o as CredentialCreationOptions); observed.push(observe("create", c)); return c; },
  get: async (o) => { const c = await navigator.credentials.get(o as CredentialRequestOptions); observed.push(observe("get", c)); return c; },
};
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

async function checkWallet(w: StdWallet) {
  if (busy) return;
  busy = true; paint();
  const run: WalletRun = { wallet: w.name, own: [], lookalike: null };
  try {
    const { accounts } = await w.features["standard:connect"].connect();
    const account: StdAccount | undefined = accounts?.[0];
    if (!account) throw Object.assign(new Error("the wallet shared no account"), { name: "NoAccount" });
    const ask = (domain: string) => walletSign(
      async (message) => (await w.features["solana:signMessage"].signMessage({ account, message }))[0]?.signature,
      new TextEncoder().encode(siwsText(domain, account.address)), account.publicKey,
    );
    run.own.push(await ask(host));
    if (run.own[0].ok) {
      run.own.push(await ask(host));
      run.lookalike = await ask(lookalikeDomain(host));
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
  steps.push(await spikeSetUp({ rpId: RP_ID, credentials, made: (id) => { made = id; } }));
  busy = false; paint();
}

async function unlock(input: "a" | "b", any = false) {
  if (busy) return;
  busy = true; paint();
  steps.push(await spikeUnlock({ rpId: RP_ID, input, allow: !any && made ? [made] : undefined, credentials }));
  busy = false; paint();
}

// ---- report ---------------------------------------------------------------------------------------------------------------
const field = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
function report() {
  return buildReport({
    at: new Date().toISOString(), host, rpId: RP_ID, deviceLabel, provider,
    device: device ?? { userAgent: navigator.userAgent, ios: null, iosPrfBug: false, platform: "", prfCapability: null, platformAuthenticator: null },
    steps, observed, wallets: walletRuns,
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
  const verdict = prfVerdict(steps);
  const good = verdict === "works" || verdict === "works-after-get";
  const cards: HTMLElement[] = [];

  cards.push(el("div", { className: "card", id: "env" }, [
    el("h2", { textContent: "This browser" }),
    el("ul", {}, [
      el("li", { textContent: `Page: ${host}` }),
      site.on
        ? el("li", { textContent: `Passkey domain: ${RP_ID}` })
        : el("li", { className: "bad", textContent: "Passkeys are off: this build names no passkey domain for this address (VITE_ZK_PASSKEY_RP_ID, VITE_RINGSIDE_DOMAIN)." }),
      device ? el("li", { textContent: `PRF capability flag: ${device.prfCapability === null ? "not reported" : String(device.prfCapability)} (recorded only, not trusted)` }) : null,
      device ? el("li", { textContent: `Built-in passkey support: ${device.platformAuthenticator === null ? "unknown" : device.platformAuthenticator ? "yes" : "no"}` }) : null,
      device?.iosPrfBug ? el("li", { className: "bad", textContent: `iOS ${device.ios}: passkeys over QR from this version have a known PRF bug; the real set-up will refuse it.` }) : null,
    ]),
    el("label", { htmlFor: "deviceLabel", textContent: "Which phone or computer is this? (e.g. iPhone 15, iOS 18.5)" }),
    el("input", { id: "deviceLabel", value: deviceLabel, oninput: () => { deviceLabel = field("deviceLabel"); } }),
    el("label", { htmlFor: "provider", textContent: "Which passkey manager will you use? (e.g. Apple Passwords, 1Password, Windows Hello)" }),
    el("input", { id: "provider", value: provider, oninput: () => { provider = field("provider"); } }),
  ]));

  const getCount = steps.filter((s) => s.step === "unlock" && s.ok).length;
  const madeOne = steps.some((s) => s.step === "set-up" && s.ok);
  const errors = steps.flatMap((s) => (s.ok ? [] : [s]));
  cards.push(el("div", { className: "card", id: "passkey" }, [
    el("h2", { textContent: "1. Passkey" }),
    el("p", { className: "muted", textContent: "Make a test passkey, unlock with it twice, then once with the second input. Each step asks for your face, fingerprint or PIN." }),
    el("p", { id: "cleanup", className: "muted", textContent: cleanupNote(observed.filter((o) => o.call === "create").length) }),
    el("div", { className: "row" }, [
      el("button", { id: "make", className: madeOne ? "" : "primary", textContent: "Make a test passkey", disabled: busy || !site.on, onclick: () => void makePasskey() }),
      el("button", { id: "unlock", className: madeOne ? "primary" : "", textContent: `Unlock with it${getCount ? ` (${getCount} done)` : ""}`, disabled: busy || !site.on, onclick: () => void unlock("a") }),
      el("button", { id: "unlockB", textContent: "Unlock with the second input", disabled: busy || !site.on, onclick: () => void unlock("b") }),
      el("button", { id: "unlockAny", textContent: "Unlock with any passkey", disabled: busy || !site.on, onclick: () => void unlock("a", true) }),
    ]),
    el("p", { id: "verdict", className: good ? "ok" : verdict === "incomplete" ? "muted" : "bad", textContent: VERDICT_COPY[verdict], dataset: { verdict } }),
    errors.length ? el("ul", { id: "errors" }, errors.map((e) => el("li", { className: "bad", textContent: `${e.step}: ${e.code} (${e.error})` }))) : null,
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
