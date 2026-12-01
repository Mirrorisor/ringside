/**
 * Paper-only entry (VITE_PAPER_ONLY=1; vite.config.ts swaps it in for main.ts in index.html).
 *
 * Opens straight into paper perps. It never imports the launch or perps programs, Anchor or a Solana RPC
 * connection, so nothing here can build or send a transaction. The only thing the wallet does is sign the
 * sign-in message (a free signature). Markets and prices come from the social backend's /social/paper API.
 */
import "./polyfills";
import { createPaperUi } from "./paper/ui";
import { probePaper } from "./paper/api";
import { clearToken, type Signer } from "./social/auth";
import { clear, h, shortAddr } from "./social/dom";
import { guardTx } from "./social/config";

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
const LAST = "ringside.paperonly.wallet";
const register = (...ws: StdWallet[]) => {
  for (const w of ws) if (!registered.includes(w)) { registered.push(w); void silentReconnect(w); }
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
const paperUi = createPaperUi({ signer, getMint: () => null });
$("paperBox").append(paperUi.ticket);
$("paperPosHost").append(paperUi.posCard);

const connectBtn = $("connect") as HTMLButtonElement;
const prompt = h("div", { class: "card", id: "connectPrompt" });
$("paperBox").before(prompt);
let view: "trade" | "paper" = "trade";
let renderId = 0;

function drawPrompt(msg = "") {
  clear(prompt);
  prompt.hidden = !!external;
  if (external) return;
  const wallets = usable();
  prompt.append(h("h3", null, "Paper perps"),
    h("p", { class: "muted" }, "Trade simulated perpetuals on real memecoin pools with paper USDC. Connect a Solana wallet and sign one free message to sign in. No transaction is ever sent and nothing real is at stake."));
  if (!wallets.length) prompt.append(h("p", { class: "err", role: "alert" }, "No Solana wallet found. Install Phantom, Backpack or Solflare (on a phone, open this page in the wallet's own browser)."));
  for (const w of wallets) prompt.append(h("button", { class: "primary", style: "width:100%;margin-top:8px", onclick: () => void connect(w) }, `Connect ${w.name}`));
  if (msg) prompt.append(h("p", { class: "err", role: "alert" }, msg));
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
  drawPrompt();
  paperUi.setVisible(!!external);
  void paperUi.refresh();
  if (view === "paper") void renderPaperTab();
}
connectBtn.addEventListener("click", () => {
  if (external) return disconnect();
  const w = usable();
  if (w.length === 1) void connect(w[0]);
  else { show("trade"); drawPrompt(); }
});

// Tabs: the trade ticket and the Paper screens (vault, leaderboard, stats). The Feed, Leaders and Copy tabs do not exist here.
const tabs = $("tabs");
for (const [id, label] of [["trade", "Trade"], ["paper", "Leaderboard & vault"]] as const) tabs.append(h("button", { "data-tab": id, "aria-pressed": "false", onclick: () => show(id) }, label));
function show(v: "trade" | "paper") {
  view = v;
  ($("trade") as HTMLElement).hidden = v !== "trade";
  ($("social") as HTMLElement).hidden = v !== "paper";
  for (const b of Array.from(tabs.children)) b.setAttribute("aria-pressed", String(b.getAttribute("data-tab") === v));
  if (v === "paper") void renderPaperTab();
}
async function renderPaperTab() {
  const box = $("social"), id = ++renderId;
  clear(box);
  if (!external) { box.append(h("div", { class: "card" }, h("p", { class: "muted" }, "Connect a wallet to see the paper leaderboard and vault."))); return; }
  const inner = h("div", { class: "pane" });
  box.append(inner);
  try { await paperUi.tabView(inner, () => id === renderId, () => { clear(inner); void renderPaperTab(); }); }
  catch (e) { if (id === renderId) inner.append(h("p", { class: "err", role: "alert" }, (e as Error).message || "Could not load paper data.")); }
}

$("paperBox").hidden = false;
show("trade");
afterWalletChange();
// Last, so the page above exists before any wallet can register and reconnect.
window.addEventListener("wallet-standard:register-wallet", (e: Event) => (e as CustomEvent).detail?.({ register }));
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));

paperUi.start();
void probePaper().then((ok) => {
  if (!ok) prompt.before(h("p", { class: "warn", role: "alert" }, "The paper trading service is not reachable right now. Try again in a minute."));
});
