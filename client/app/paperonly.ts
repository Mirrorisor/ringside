/**
 * Paper-only entry (VITE_PAPER_ONLY=1; vite.config.ts swaps it in for main.ts in index.html).
 *
 * Opens straight into paper perps. It never imports the launch or perps programs, Anchor or a Solana RPC
 * connection, so nothing here can build or send a transaction. The only thing the wallet does is sign the
 * sign-in message (a free signature). Markets and prices come from the social backend's /social/paper API.
 */
import "./polyfills";
import { createPaperUi, icon, paperBadge } from "./paper/ui";
import { probePaper, paperApi } from "./paper/api";
import { openAdmin } from "./paper/admin";
import { clearToken, signedIn, type Signer } from "./social/auth";
import { captureRefFromUrl, pendingRef } from "./social/ref";
import { withRef } from "../src/growth/refcode";
import { clear, h, shortAddr } from "./social/dom";
import { guardTx } from "./social/config";
import { INSTALL_LINKS, canUseMwa, isMobileUA, openInLinks, pageUrl } from "../src/walletlinks";

captureRefFromUrl(); // a ?ref= invite code is kept for the next sign-in and removed from the address bar; the page never shows whether it was valid

const $ = (id: string) => document.getElementById(id)!;
const root = document.documentElement;
root.classList.add("paper-only", "no-perps", "paper");
document.title = "Ringside · paper perps";

// ---------------------------------------------------------------------------
// Wallet Standard discovery (Phantom, Backpack, Solflare...), message signing only.
// ---------------------------------------------------------------------------
type StdAccount = { address: string };
type StdWallet = { name: string; features: Record<string, any>; chains: string[] }; // eslint-disable-line @typescript-eslint/no-explicit-any
let external: { wallet: StdWallet; account: StdAccount } | null = null;
const registered: StdWallet[] = [];
let mwaPending = false; // true while the Android Mobile Wallet Adapter module is loading
const LAST = "ringside.paperonly.wallet";
const register = (...ws: StdWallet[]) => {
  let added = false;
  for (const w of ws) if (!registered.includes(w)) { registered.push(w); added = true; void silentReconnect(w); }
  if (added && !external) drawPrompt(); // a wallet that registers late replaces the "no wallet" help
  return () => {};
};
const usable = () => registered.filter((w) => "standard:connect" in w.features && "solana:signMessage" in w.features && w.chains.some((c) => c.startsWith("solana:")));

const signer: Signer = {
  address: () => external?.account.address ?? "",
  async signMessage(msg) {
    if (!external) throw new Error("Connect a wallet first.");
    const f = external.wallet.features["solana:signMessage"];
    if (!f) throw new Error(`${external.wallet.name} cannot sign messages. Try another wallet.`);
    const [{ signature }] = await f.signMessage({ account: external.account, message: msg });
    return signature as Uint8Array;
  },
  async signTransaction() {
    guardTx("signing a transaction"); // always throws in this build
    throw new Error("unreachable");
  },
};

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
const paperUi = createPaperUi({ signer, getMint: () => null, onChange: () => paintBadge(), onConnect: () => startConnect(), onScreen: (home) => prompt.classList.toggle("on-market", !home) });
$("paperBox").append(paperUi.ticket);
$("paperPosHost").append(paperUi.posCard);

const connectBtn = $("connect") as HTMLButtonElement;
$("hdrPill").append(paperBadge());
const prompt = h("div", { class: "card connect", id: "connectPrompt" });
$("paperBox").before(prompt);
type View = "trade" | "positions" | "leaders" | "vault";
let view: View = "trade";
let renderId = 0;

function drawPrompt(msg = "") {
  clear(prompt);
  prompt.hidden = !!external;
  if (external) return;
  const wallets = usable();
  prompt.append(h("h3", null, "Connect a wallet to start paper trading"),
    h("p", { class: "muted" }, "Trade simulated perpetuals on real memecoin pools and majors with paper USDC. You sign one free message to sign in. No transaction is ever sent and nothing real is at stake."));
  for (const w of wallets) prompt.append(h("button", { class: "primary wide", style: "margin-top:12px", onclick: () => void connect(w) }, `Connect ${w.name}`));
  if (!wallets.length && !mwaPending) prompt.append(noWalletHelp());
  if (msg) prompt.append(h("p", { class: "err", role: "alert" }, msg));
}

// ---------------------------------------------------------------------------
// No wallet found: on a phone, open the page inside a wallet app; on a desktop, install an extension.
// ---------------------------------------------------------------------------
/** The page address handed to a wallet app: the same page, plus a pending invite code (the wallet's in-app browser has its own storage). */
const walletLoc = () => ({ origin: location.origin, pathname: location.pathname, search: withRef(location.search, pendingRef()) });
const WORKS_WITH = "Works with Phantom, Solflare, Backpack, Jupiter, OKX and any Wallet Standard wallet.";

function noWalletHelp(): HTMLElement {
  const box = h("div", { id: "noWallet", style: "margin-top:8px" });
  if (isMobileUA(navigator.userAgent)) {
    box.append(h("p", { style: "margin:0 0 4px" }, "Open this page in your wallet app:"));
    for (const l of openInLinks(walletLoc())) box.append(h("a", { class: "open-in btn wide", href: l.href, rel: "noopener noreferrer" }, `Open in ${l.name}`));
    box.append(jupiterRow());
  } else {
    box.append(h("p", { style: "margin:0 0 4px" }, "Install a Solana wallet extension, then refresh:"));
    for (const l of INSTALL_LINKS) box.append(h("a", { class: "install btn wide", href: l.href, target: "_blank", rel: "noopener noreferrer" }, l.name));
  }
  box.append(h("p", { class: "muted", style: "margin:10px 0 0" }, WORKS_WITH));
  return box;
}

/** Jupiter Mobile has no browse deeplink: copy the address and paste it into its in-app browser. */
function jupiterRow(): HTMLElement {
  const addr = pageUrl(walletLoc());
  const input = h("input", { type: "text", readonly: true, value: addr, "aria-label": "This page's address", style: "margin-top:6px" }) as HTMLInputElement;
  const note = h("span", { class: "muted", role: "status" });
  const copy = h("button", { class: "wide", style: "margin-top:6px", onclick: () => void copyAddr(addr, input, note) }, "Copy link");
  return h("div", { id: "jupiterRow", style: "margin-top:12px" },
    h("b", null, "Jupiter Mobile"),
    h("p", { class: "muted", style: "margin:2px 0 0" }, "Open Jupiter Mobile → globe icon → paste this address"),
    input, copy, note);
}
async function copyAddr(text: string, input: HTMLInputElement, note: HTMLElement) {
  try {
    await navigator.clipboard.writeText(text);
    note.textContent = "Copied.";
    return;
  } catch { /* no clipboard permission or insecure context: fall back to selecting the field */ }
  input.focus(); input.select(); input.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { /* ignore */ }
  note.textContent = ok ? "Copied." : "Address selected. Press and hold, then copy.";
}

// Android Chrome: Solana Mobile Wallet Adapter shows up as a Wallet Standard wallet, so Jupiter Mobile, Phantom, Solflare and
// other MWA wallets installed on the phone can connect from plain Chrome. It talks to the wallet over a local ws://localhost
// socket (remote / reflector association is not configured). Loaded on demand so other browsers never download it.
async function registerMobileWalletAdapter() {
  if (!canUseMwa(navigator.userAgent)) return; // not Android Chrome, or already inside a wallet's in-app browser / a WebView
  mwaPending = true;
  try {
    const m = await import("@solana-mobile/wallet-standard-mobile");
    m.registerMwa({
      appIdentity: { name: "Ringside", uri: location.origin, icon: "icon.svg" }, // relative to uri
      chains: ["solana:mainnet"],
      authorizationCache: m.createDefaultAuthorizationCache(),
      chainSelector: m.createDefaultChainSelector(),
      onWalletNotFound: m.createDefaultWalletNotFoundHandler(),
    });
  } catch { /* unsupported environment: the open-in-wallet buttons remain */ }
  finally { mwaPending = false; if (!external) drawPrompt(); }
}

async function connect(w: StdWallet, silent = false) {
  try {
    const { accounts } = await w.features["standard:connect"].connect(silent ? { silent: true } : undefined);
    if (!accounts?.length) { if (!silent) drawPrompt(`${w.name} returned no account.`); return; }
    external = { wallet: w, account: accounts[0] };
    try { localStorage.setItem(LAST, w.name); } catch { /* ignore */ }
    afterWalletChange();
  } catch (e) { if (!silent) drawPrompt((e as Error).message || "Could not connect."); }
}
async function silentReconnect(w: StdWallet) {
  let last: string | null = null;
  try { last = localStorage.getItem(LAST); } catch { /* ignore */ }
  if (!external && last === w.name && usable().includes(w)) await connect(w, true);
}
function disconnect() {
  external = null; clearToken();
  try { localStorage.removeItem(LAST); } catch { /* ignore */ }
  afterWalletChange();
}
function afterWalletChange() {
  connectBtn.textContent = external ? `${shortAddr(external.account.address)} · disconnect` : "Connect wallet";
  paintBadge();
  drawPrompt();
  paperUi.setVisible(true); // signed out it is the read-only market preview
  void paperUi.refresh();
  if (view === "leaders" || view === "vault") void renderPaperTab();
}
/** Connect flow: one wallet connects at once; several (or none) show the wallet options card. Used by the header button and the signed-out ticket button. */
function startConnect() {
  const w = usable();
  if (w.length === 1) void connect(w[0]);
  else { show("trade"); drawPrompt(); prompt.classList.remove("on-market"); prompt.scrollIntoView?.({ block: "start", behavior: "smooth" }); }
}
connectBtn.addEventListener("click", () => {
  if (external) return disconnect();
  startConnect();
});

// Tabs: Trade, Positions, Leaders, Vault. A fixed bar at the bottom on phones, a row at the top on desktop (where positions sit beside the ticket).
const tabs = $("tabs");
const TABS: [View, string][] = [["trade", "Trade"], ["positions", "Positions"], ["leaders", "Leaders"], ["vault", "Vault"]];
const posBadge = h("span", { class: "badge", hidden: true });
for (const [id, label] of TABS) tabs.append(h("button", { "data-tab": id, "aria-pressed": "false", onclick: () => show(id) }, icon(id, 22), h("span", null, label), id === "positions" ? posBadge : null));
function paintBadge() {
  const n = paperUi.positionCount; posBadge.textContent = String(n); posBadge.hidden = !n; acctBtn.hidden = !(external && signedIn(signer));
  if (!acctBtn.hidden && external) probeAdmin(external.account.address);
}
// One quiet probe per session and wallet: GET /paper/admin/stats answers 200 to an admin wallet and 403 to everyone else. Only a 200 adds the Admin entry to the account menu.
let adminFor: string | null = null, isAdmin = false, adminProbe: Promise<void> = Promise.resolve();
function probeAdmin(addr: string) {
  if (adminFor === addr) return;
  adminFor = addr; isAdmin = false;
  adminProbe = paperApi.adminStats().then(() => { isAdmin = adminFor === addr; }, () => { isAdmin = false; });
}

// Account menu (signed in): the wallet, the invite card and disconnect, in a bottom sheet.
const acctBtn = $("acctBtn") as HTMLButtonElement;
acctBtn.append(icon("user", 20));
const acctHost = h("div", null);
document.body.append(acctHost);
function closeAcct() { clear(acctHost); document.body.classList.remove("noscroll"); acctBtn.focus(); }
acctBtn.addEventListener("click", async () => {
  if (!external) return;
  await adminProbe; // the quiet admin probe has answered (it usually has long ago), so the menu knows whether to offer the Admin entry
  if (!external) return;
  const x = h("button", { class: "iconbtn", "aria-label": "Close", onclick: closeAcct }, icon("close"));
  const sheet = h("div", { class: "sheet acct-sheet", id: "acctSheet", role: "dialog", "aria-modal": "true", "aria-label": "Account" },
    h("div", { class: "sheet-grab", "aria-hidden": "true" }),
    h("div", { class: "sheet-h" }, h("h3", null, "Account"), x),
    h("p", { class: "muted small mono" }, `${external.wallet.name} · ${shortAddr(external.account.address)}`),
    paperUi.inviteCard(),
    isAdmin ? h("button", { class: "wide", id: "acctAdmin", onclick: () => { closeAcct(); openAdminPage(); } }, "Admin statistics") : null,
    h("button", { class: "wide", onclick: () => { closeAcct(); disconnect(); } }, "Disconnect"));
  sheet.addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Escape") closeAcct(); });
  clear(acctHost);
  acctHost.append(h("div", { class: "sheet-back", onclick: closeAcct }), sheet);
  document.body.classList.add("noscroll");
  x.focus();
});
const adminHost = h("div", null);
document.body.append(adminHost);
function openAdminPage() { openAdmin(adminHost, () => paperApi.adminStats(), () => acctBtn.focus()); }
function show(v: View) {
  view = v;
  const onTrade = v === "trade" || v === "positions";
  const trade = $("trade") as HTMLElement;
  trade.hidden = !onTrade; trade.setAttribute("data-view", v);
  ($("social") as HTMLElement).hidden = onTrade;
  for (const b of Array.from(tabs.children)) b.setAttribute("aria-pressed", String(b.getAttribute("data-tab") === v));
  document.documentElement.setAttribute("data-view", v);
  window.scrollTo?.(0, 0);
  if (!onTrade) void renderPaperTab();
}
async function renderPaperTab() {
  const box = $("social"), id = ++renderId;
  clear(box);
  const inner = h("div", { class: "pane" });
  box.append(inner);
  try { await paperUi.tabView(inner, () => id === renderId, () => { clear(inner); void renderPaperTab(); }, view === "vault" ? "vault" : "leaders"); }
  catch (e) { if (id === renderId) inner.append(h("p", { class: "err", role: "alert" }, (e as Error).message || "Could not load paper data.")); }
}

$("paperBox").hidden = false;
show("trade");
afterWalletChange();
// Last, so the page above exists before any wallet can register and reconnect.
window.addEventListener("wallet-standard:register-wallet", (e: Event) => (e as CustomEvent).detail?.({ register }));
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));

void registerMobileWalletAdapter();

paperUi.start();
void probePaper().then((ok) => {
  if (!ok) prompt.before(h("p", { class: "warn", role: "alert" }, "The paper trading service is not reachable right now. Try again in a minute."));
});
