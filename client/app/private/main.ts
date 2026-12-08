/**
 * Private perps market screen (devnet/localnet work in progress). Served at /private.html.
 *
 * Flow: connect a wallet -> sign one free message to unlock your order key (src/private/keys.ts) -> the ticket
 * encrypts side, margin, size, entry and funding snapshot in this browser with Arcium's RescueCipher to the MXE
 * key -> the client submits the ciphertext. Your own positions are decrypted locally from your own submitted
 * orders; everyone else (and the chain) sees only the public fields, which every row labels.
 *
 * STUB: the private-market program is not deployed, so the client is the in-memory StubPrivateMarketClient with a
 * stub MXE key generated in this tab. No transaction is built or signed on this screen.
 * ?cipher=mock swaps the real Arcium cipher for the MOCK one (no encryption) for UI debugging.
 */
import "../polyfills";
import { h, clear, shortAddr, fmt } from "../social/dom";
import { createWallets, type StdWallet } from "./wallet";
import { privacyTag, privRow, visibilityPanel, masked } from "./privacy";
import {
  MARKET_VISIBILITY, POSITION_VISIBILITY, MockOrderCipher, StubPrivateMarketClient, deriveOwnerKey, liquidationMarkQ64, pnl, fundingOwed,
  q64ToNumber, usdc, type OrderCipher, type X25519Keypair, type PrivateMarketView, type EncPositionView, type SubmittedOrder, type PositionPlaintext, type EncryptedOrder,
} from "../../src/private/index";
import { ArciumOrderCipher, arciumMxeDecrypt } from "../../src/private/arcium";

const $ = (id: string) => document.getElementById(id)!;
const params = new URLSearchParams(location.search);
const MARKET_ID = 1;
const SYMBOL = "BONK-PERP (private)";

// ---- cipher + client. REAL Arcium cipher by default; the program/MXE are STUBS.
const cipher: OrderCipher = params.get("cipher") === "mock" ? new MockOrderCipher() : new ArciumOrderCipher();
const stubMxe = cipher.randomKeypair(); // STUB MXE key, lives only in this tab
const client = new StubPrivateMarketClient({
  mxe: { publicKey: stubMxe.publicKey, decrypt: (o) => (cipher.real ? arciumMxeDecrypt(o, stubMxe.secretKey) : cipher.decryptPosition(o, stubMxe.publicKey, stubMxe)) },
  callbackMs: Number(params.get("mpcMs") ?? 1500),
});

// ---- state
let ownerKey: X25519Keypair | null = null;
let mxeKey: Uint8Array | null = null;
let market: PrivateMarketView | null = null;
let positions: EncPositionView[] = [];
let orders: SubmittedOrder[] = [];
let side: 0 | 1 = 0;
let lastPayload: EncryptedOrder | null = null;
let busy = false;
let watching: bigint | null = null; // last submitted order, for the status line
const wallets = createWallets(() => { if (!wallets.address) ownerKey = null; paint(); });

const keyStore = { get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } } };

// ---- formatting
const price = (q: bigint) => { const x = q64ToNumber(q); return `$${x < 1 ? x.toPrecision(5) : fmt(x, 4)}`; };
const money = (b: bigint) => `${fmt(usdc(b), 2)} USDC`;
const hex = (b: ArrayLike<number>, n = 8) => Array.from(b).slice(0, n).map((x) => x.toString(16).padStart(2, "0")).join("") + "…";

// ---- header + banners
function paintHeader() {
  const btn = $("connect") as HTMLButtonElement;
  btn.textContent = wallets.address ? `${shortAddr(wallets.address)} · disconnect` : "Connect wallet";
  const modes = $("modes"); clear(modes);
  modes.append(
    h("span", { class: "pill", title: "Cluster" }, "Localnet · stub"),
    h("span", { class: `pill ${cipher.real ? "shield" : "warnpill"}`, id: "cipherPill", title: cipher.real ? "Orders are encrypted in this browser with @arcium-hq/client (RescueCipher, x25519)." : "MOCK cipher: orders are NOT encrypted." }, cipher.real ? "Arcium encryption · real" : "Encryption · MOCK"),
  );
  const ban = $("banner"); clear(ban);
  ban.append(h("p", { class: "warn", role: "note", id: "stubBanner" },
    h("b", null, "Preview. "), "The private market program is not deployed yet: this screen runs against an in-memory stub program and a stub MPC key in this tab. ",
    cipher.real ? "Encryption itself is the real Arcium client." : "Encryption is MOCKED (?cipher=mock): nothing is encrypted.",
    " No transaction is sent."));
}

// ---- market card
function paintMarket() {
  const box = $("marketCard"); clear(box);
  box.append(h("div", { class: "mhead" }, h("h2", null, SYMBOL), privacyTag("public")));
  if (!market) { box.append(h("p", { class: "muted" }, "Loading market…")); return; }
  const m = market;
  box.append(h("div", { class: "prows" },
    privRow("Mark price", price(m.markQ64), "public", "mark"),
    privRow("Funding index", m.fundingIndex.toString(), "public", "funding"),
    privRow("Max leverage", `${m.maxLeverage}x`, "public", "maxlev"),
    privRow("Maintenance", `${fmt(Number(m.maintenanceBps) / 100, 2)}%`, "public", "maint"),
    privRow("Open positions", String(m.openPositions), "public", "count"),
    privRow("Pending MPC checks", m.reduceOnly ? `${m.pending} · REDUCE-ONLY` : String(m.pending), "public", "pending"),
  ));
  box.append(h("p", { class: "note" }, "Open interest by side, sizes and liquidation levels are not published. Only the count of positions is."));
}

// ---- ticket
function ticketInputs() {
  const col = Number(($("col") as HTMLInputElement).value);
  const lev = Number(($("lev") as HTMLInputElement).value);
  return { col, lev };
}
function draft(): PositionPlaintext | null {
  if (!market) return null;
  const { col, lev } = ticketInputs();
  if (!(col > 0) || !(lev >= 1)) return null;
  const collateral = BigInt(Math.round(col * 1e6));
  const sizeUsd = BigInt(Math.round(col * lev * 1e6));
  // The spike's open_position takes entry and funding snapshot from the client: we use the public mark and index.
  return { side, collateral, sizeUsd, entryPriceQ64: market.markQ64, fundingSnapshot: market.fundingIndex };
}
function paintTicket() {
  const box = $("ticket");
  const maxLev = market ? Number(market.maxLeverage) : 5;
  const lev = $("lev") as HTMLInputElement; lev.max = String(maxLev);
  if (Number(lev.value) > maxLev) lev.value = String(maxLev);
  $("levV").textContent = `${Number(lev.value).toFixed(1)}x`;
  for (const b of box.querySelectorAll<HTMLButtonElement>("[data-side]")) b.setAttribute("aria-pressed", String(Number(b.dataset.side) === side));
  const p = draft();
  const prev = $("preview"); clear(prev);
  if (p && market) {
    const liq = liquidationMarkQ64(p, market.fundingIndex, market.maintenanceBps);
    prev.append(
      privRow("Size", money(p.sizeUsd), "revealed-on-liq", "size"),
      privRow("Margin", money(p.collateral), "revealed-on-liq", "collateral"),
      privRow("Entry (≈ mark)", price(p.entryPriceQ64), "revealed-on-liq", "entry"),
      privRow("Liquidation price", liq === null ? "none" : price(liq), "local", "liq"),
    );
  }
  const open = $("open") as HTMLButtonElement;
  open.className = side === 0 ? "long wide" : "short wide";
  const why = $("why");
  if (!wallets.address) { open.textContent = "Connect wallet"; open.disabled = false; why.textContent = ""; }
  else if (!ownerKey) { open.textContent = "Unlock private trading"; open.disabled = busy; why.textContent = "One free signature derives your order key. It is not a transaction."; }
  else {
    open.textContent = `Encrypt & open ${side === 0 ? "long" : "short"}`;
    const over = p && market && p.sizeUsd > p.collateral * market.maxLeverage;
    open.disabled = busy || !p || !!over || !!market?.reduceOnly;
    why.textContent = !p ? "Enter a margin amount." : over ? `Above the ${market!.maxLeverage}x maximum.` : market?.reduceOnly ? "Market is reduce-only while the MPC cluster is stalled." : "Encrypted in this browser before it is sent.";
  }
  const pay = $("payload"); clear(pay);
  if (lastPayload) {
    pay.append(h("details", { id: "payloadBox" }, h("summary", null, "Last encrypted order (what the program receives)"),
      h("div", { class: "mono small" },
        h("div", null, `scheme: ${lastPayload.scheme}`),
        h("div", null, `client x25519 pubkey: ${hex(lastPayload.clientPubkey, 12)}`),
        h("div", null, `nonce (u128): ${lastPayload.nonceU128.toString()}`),
        ...lastPayload.ciphertexts.map((c, i) => h("div", null, `ct[${i}] ${["side", "collateral", "size_usd", "entry_price_q64", "funding_snapshot"][i]}: ${hex(c, 12)}`)))));
  }
}

async function onOpen() {
  if (!wallets.address) return startConnect();
  if (!ownerKey) return unlock();
  const p = draft();
  if (!p || !market || busy) return;
  if (!cipher.real && client.mode !== "stub") { $("why").textContent = "Refusing to send a MOCK-encrypted order to a real program."; return; }
  busy = true; paintTicket();
  try {
    const mxe = await client.mxePublicKey();
    const order = cipher.encryptPosition(p, mxe, ownerKey);
    lastPayload = order;
    const r = await client.openPosition({ owner: wallets.address, marketId: MARKET_ID, order });
    watching = r.positionId;
    setStatus(`Order #${r.positionId} submitted encrypted · waiting for the MPC margin check…`);
    await refresh();
  } catch (e) { setStatus((e as Error).message || "Could not submit.", true); }
  finally { busy = false; paintTicket(); }
}

async function unlock() {
  if (!wallets.address || busy) return;
  busy = true; paintTicket();
  try {
    ownerKey = await deriveOwnerKey((m) => wallets.signMessage(m), wallets.address, client.cluster, cipher, keyStore);
    setStatus("Private view unlocked. Your key stays in this tab's memory.");
  } catch (e) { setStatus((e as Error).message || "Could not unlock.", true); }
  finally { busy = false; paint(); }
}

function setStatus(msg: string, err = false) { const s = $("status"); s.textContent = msg; s.className = err ? "err" : "muted"; }

// ---- positions
function decryptMine(o: SubmittedOrder | undefined): PositionPlaintext | null {
  if (!o || !ownerKey || !mxeKey) return null;
  try { return cipher.decryptPosition(o.order, mxeKey, ownerKey); } catch { return null; }
}
function paintPositions() {
  const box = $("positions"); clear(box);
  box.append(h("div", { class: "mhead" }, h("h3", null, "Your private positions"), privacyTag("local", "Decrypted in this browser with your key.")));
  if (!wallets.address) { box.append(h("p", { class: "muted" }, "Connect a wallet to see your private positions.")); return; }
  if (!positions.length) { box.append(h("p", { class: "muted", id: "noPos" }, "No private positions yet.")); return; }
  if (!ownerKey) box.append(h("p", { class: "muted" }, "Unlock private trading to decrypt your positions."));
  for (const pos of positions.slice().reverse()) {
    const o = orders.find((x) => x.positionId === pos.id);
    const p = decryptMine(o);
    const card = h("div", { class: "pcard", "data-pos": pos.id.toString(), "data-state": pos.state });
    const sideTxt = p ? (p.side === 0 ? "Long" : "Short") : null;
    card.append(h("div", { class: "pc-head" },
      h("b", { class: p ? (p.side === 0 ? "up" : "down") : "" }, sideTxt ?? "Encrypted position"), h("span", { class: "muted" }, ` #${pos.id}`),
      h("span", { class: `state st-${pos.state}` }, pos.state === "opening" ? "MPC margin check…" : pos.state)));
    const val = (s: string | null) => (s === null ? masked() : s);
    const liq = p && market ? liquidationMarkQ64(p, market.fundingIndex, market.maintenanceBps) : null;
    const upnl = p && market && pos.state === "open" ? pnl(p, market.markQ64) - fundingOwed(p, market.fundingIndex) : null;
    card.append(h("div", { class: "prows" },
      privRow("Side", val(sideTxt), "revealed-on-liq", "side"),
      privRow("Size", val(p ? money(p.sizeUsd) : null), "revealed-on-liq", "size"),
      privRow("Margin", val(p ? money(p.collateral) : null), "revealed-on-liq", "collateral"),
      privRow("Entry", val(p ? price(p.entryPriceQ64) : null), "revealed-on-liq", "entry"),
      privRow("Liquidation price", val(p ? (liq === null ? "none" : price(liq)) : null), "local", "liq"),
      privRow("Unrealised PnL", val(upnl === null ? (p ? "–" : null) : `${upnl >= 0n ? "+" : "−"}${money(upnl < 0n ? -upnl : upnl)}`), "local", "pnl"),
    ));
    card.append(h("details", { class: "onchain" }, h("summary", null, "What everyone else sees"),
      h("div", { class: "prows" },
        privRow("Owner", shortAddr(pos.owner), "public", "owner"),
        privRow("Position account", shortAddr(pos.address), "public", "address"),
        privRow("Status", pos.state, "public", "state"),
        privRow("State ciphertext", pos.mxeCiphertexts.length ? `${pos.mxeCiphertexts.length} × 32 bytes · ${hex(pos.mxeCiphertexts[0])}` : "pending", "hidden", "ct"))));
    box.append(card);
  }
}

// ---- connect
function startConnect() {
  const ws = wallets.usable();
  if (ws.length === 1) { void doConnect(ws[0]); return; }
  const box = $("walletList"); clear(box);
  if (!ws.length) box.append(h("p", { class: "muted" }, "No Solana wallet found. Install Phantom, Solflare or Backpack, then refresh."));
  for (const w of ws) box.append(h("button", { class: "wide", onclick: () => void doConnect(w) }, `Connect ${w.name}`));
}
async function doConnect(w: StdWallet) {
  try { await wallets.connect(w); clear($("walletList")); await refresh(); } catch (e) { setStatus((e as Error).message || "Could not connect.", true); }
}

// ---- refresh loop
async function refresh() {
  mxeKey ??= await client.mxePublicKey();
  market = await client.market(MARKET_ID);
  positions = wallets.address ? await client.positionsOf(wallets.address) : [];
  orders = wallets.address ? await client.submittedOrders(wallets.address) : [];
  const w = positions.find((p) => p.id === watching);
  if (w && w.state !== "opening") {
    setStatus(w.state === "open" ? `Order #${w.id} passed the MPC margin check and is open.` : `Order #${w.id} was rejected by the MPC margin check.`, w.state !== "open");
    watching = null;
  }
  paint();
}
function paint() { paintHeader(); paintMarket(); paintTicket(); paintPositions(); }

$("connect").addEventListener("click", () => { if (wallets.address) { wallets.disconnect(); void refresh(); } else startConnect(); });
$("open").addEventListener("click", () => void onOpen());
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-side]")) b.addEventListener("click", () => { side = Number(b.dataset.side) as 0 | 1; paintTicket(); });
for (const id of ["col", "lev"]) $(id).addEventListener("input", () => paintTicket());
const vis = $("visibility");
vis.append(visibilityPanel("Your position", POSITION_VISIBILITY), visibilityPanel("Market", MARKET_VISIBILITY));

wallets.listen();
void refresh();
setInterval(() => { if (positions.some((p) => p.state === "opening")) void refresh(); }, 500);
