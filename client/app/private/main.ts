/**
 * Private perps market screen (devnet/localnet preview). Served at /private.html.
 *
 * Flow (INTERFACE.md v1, PROVISIONAL, see src/private/layout.ts):
 *   connect -> [create private account: sign once for THIS position's key, deposit] -> [order: encrypt side/qty/collateral/binding to the
 *   MPC cluster's key with a fresh per-order key, submit ciphertext] -> [reveal my position: MPC re-encrypts the stored state to my
 *   per-position view key, I decrypt it here]. Hidden state is never read from anything the user typed: the positions view shows the
 *   MPC-revealed copy, and the locally remembered order only as a labelled "as submitted" fallback.
 *
 * STUB: the program is not deployed, so the client is an in-memory StubPrivateMarketClient (stub program + stub MPC key in this tab).
 * No transaction is built or signed. The Arcium dev adapter is lazy-loaded on connect (GPL-3.0 library: a devDependency, only ever in this dev page, never in a shipped bundle);
 * ?cipher=mock uses the MOCK cipher instead (no encryption). ?minAnon=N sets the low-anonymity threshold, ?mpcMs=N the stub latency.
 * Devnet/localnet only: ?network=mainnet is refused.
 */
import "../polyfills";
import { h, clear, shortAddr, fmt } from "../social/dom";
import { createWallets, type StdWallet } from "./wallet";
import { privacyTag, privRow, visibilityPanel, masked, lowAnonymity, signatureNote } from "./privacy";
import {
  ACCOUNT_VISIBILITY, MARKET_VISIBILITY, MockCipher, StubPrivateMarketClient, LocalKeyVault, indexedDbWrapKey, memoryWrapKey, loadCipher, assertDevnetOnly,
  accountStatus, anonymityThreshold, copyIsCurrent, decodeView, encodeOrder, liquidationMark, markToUsdc, marketMode, microToUsdc, nonceBytes, notionalMicro,
  orderBinding, pnlMicro, randomBytes, sizeOrder, unlockPosition, leToBigInt, S, PROVISIONAL_PROGRAM_ID,
  type AccountStatus, type PrivateCipher, type OpResult, type PositionKeys, type PositionRef, type PrivAccountView, type PrivMarketView, type Sealed, type ViewState,
} from "../../src/private/index";

const $ = (id: string) => document.getElementById(id)!;
const params = new URLSearchParams(location.search);
const MARKET_ID = 1;
const SYMBOL = "BONK-PERP (private)";
const SITE = location.host;
const CLUSTER = "localnet"; // the stub; a real client reports "devnet" or "localnet", never anything else (assertDevnetOnly)
const wantMock = params.get("cipher") === "mock";
const programId = params.get("program") || PROVISIONAL_PROGRAM_ID;
const mpcMs = Number(params.get("mpcMs") ?? 1500);

// ---- state
let cipher: PrivateCipher | null = wantMock ? new MockCipher() : null;
let client = makeClient(new MockCipher()); // read-only market view until a wallet connects (the real cipher is loaded on connect)
let mxeKey: Uint8Array | null = null;
let market: PrivMarketView | null = null;
let accounts: PrivAccountView[] = [];
let results: OpResult[] = [];
const keys = new Map<string, PositionKeys>();                       // unlocked per-position keys, memory only
const revealed = new Map<string, ViewState & { seq: bigint }>();    // decrypted owner copies, memory only
const current = new Map<string, boolean>();                         // owner copy is current for the account's seq
const submitted = new Map<string, { side: 0 | 1; qty: bigint; collateral: bigint; seq: bigint; at: number }>(); // local "as submitted" record
const revealAsked = new Set<string>();
let selected: string | null = null;
let side: 0 | 1 = 0;
let lastPayload: Sealed | null = null;
let busy = false;
let blocked = params.get("network") === "mainnet" || params.get("network") === "mainnet-beta";

const keyStore = { get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } } };
const vault = new LocalKeyVault(keyStore, typeof indexedDB !== "undefined" ? indexedDbWrapKey() : memoryWrapKey());
const wallets = createWallets(() => { if (!wallets.address) { keys.clear(); revealed.clear(); current.clear(); } paint(); });

function makeClient(c: PrivateCipher) {
  const mxe = c.randomKeypair(); // STUB MXE key, lives only in this tab
  return new StubPrivateMarketClient({ cipher: c, mxe, callbackMs: mpcMs, programId });
}
async function ensureReady(): Promise<PrivateCipher> {
  assertDevnetOnly(client.cluster);
  if (blocked) throw new Error("The private market is devnet/localnet only.");
  if (!cipher) {
    cipher = await loadCipher("arcium", client.cluster); // dev/devnet adapter, dynamic import: fetched here, not with the page
    client = makeClient(cipher);
    mxeKey = null;
    await refresh();
  }
  mxeKey ??= await client.mxePublicKey();
  return cipher;
}

// ---- formatting
const price = (m: bigint) => { const x = markToUsdc(m); return `$${x < 1 ? x.toPrecision(5) : fmt(x, 4)}`; };
const money = (micro: bigint) => `${fmt(microToUsdc(micro), 2)} USDC`;
const lots = (n: bigint) => n.toLocaleString("en-US");
const hex = (b: ArrayLike<number>, n = 8) => Array.from(b).slice(0, n).map((x) => x.toString(16).padStart(2, "0")).join("") + "…";
const aid = (a: PrivAccountView) => a.accountId.toString();
const refOf = (accountId: bigint): PositionRef => ({ cluster: client.cluster, wallet: wallets.address, market: market!.address, accountId });
const anon = () => anonymityThreshold({ fromProgram: market?.minOpenForAnonymity ?? null, fromConfig: Number(params.get("minAnon")) || null });
const setStatus = (msg: string, err = false) => { const s = $("status"); s.textContent = msg; s.className = err ? "err" : "muted"; };

// ---- header, banner
function paintHeader() {
  ($("connect") as HTMLButtonElement).textContent = wallets.address ? `${shortAddr(wallets.address)} · disconnect` : "Connect wallet";
  const modes = $("modes"); clear(modes);
  const real = !!cipher?.real;
  modes.append(
    h("span", { class: "pill", title: "Cluster" }, "Localnet · stub"),
    h("span", { class: `pill ${real ? "shield" : cipher ? "warnpill" : ""}`, id: "cipherPill", title: real ? "Dev/devnet adapter: orders are encrypted in this browser with Arcium's client (RescueCipher, x25519). A permissively licensed client will replace it." : cipher ? "MOCK cipher: orders are NOT encrypted." : "The Arcium encryption library is loaded when you connect a wallet." },
      real ? "Arcium encryption · real" : cipher ? "Encryption · MOCK" : "Arcium encryption · loads on connect"),
    h("span", { class: "pill warnpill-soft", id: "layoutPill", title: "The program interface is a draft (INTERFACE.md v1, not yet published on grok/private-market)." }, "Interface · provisional"),
  );
  const ban = $("banner"); clear(ban);
  if (blocked) ban.append(h("p", { class: "err", role: "alert", id: "devnetOnly" }, "The private market is devnet/localnet only. Mainnet is refused."));
  ban.append(h("p", { class: "warn", role: "note", id: "stubBanner" },
    h("b", null, "Preview. "), "The private market program is not deployed yet: this screen runs against an in-memory stub program and a stub MPC key in this tab, using a provisional interface. ",
    cipher ? (cipher.real ? "Encryption itself is Arcium's real client, as a dev/devnet adapter that will be replaced." : "Encryption is MOCKED (?cipher=mock): nothing is encrypted.") : "Encryption is Arcium's real client (dev/devnet adapter), loaded when you connect.",
    " No transaction is sent."));
}

// ---- market
function paintMarket() {
  const box = $("marketCard"); clear(box);
  box.append(h("div", { class: "mhead" }, h("h2", null, SYMBOL), privacyTag("public")));
  if (!market) { box.append(h("p", { class: "muted" }, "Loading market…")); return; }
  const m = market, t = anon();
  if (m.nOpen < BigInt(t.value)) box.append(lowAnonymity(m.nOpen, t));
  box.append(h("div", { class: "prows" },
    privRow("Mark price (per lot)", price(m.mark), "public", "mark"),
    privRow("Funding index", m.index.toString(), "public", "funding"),
    privRow("Max leverage", `${m.maxLeverage}x`, "public", "maxlev"),
    privRow("Maintenance", `${fmt(Number(m.maintenanceBps) / 100, 2)}%`, "public", "maint"),
    privRow("Open positions", m.nOpen.toString(), "public", "count"),
    privRow("Accounts", m.nAccounts.toString(), "public", "accounts"),
    privRow("Mode", marketMode(m), "public", "mode"),
    privRow("MPC operation", m.busy ? "in flight" : "idle", "public", "pending"),
  ));
  box.append(h("p", { class: "note" }, "Long and short open interest and sizes are not published. The counts above are."));
}

// ---- ticket
const intIn = (id: string) => Number(($(id) as HTMLInputElement).value);
function draft() {
  if (!market) return null;
  const col = intIn("col"), lev = intIn("lev");
  if (!(col > 0) || !(lev >= 1)) return null;
  const collateral = BigInt(Math.round(col * 1e6));
  const qty = sizeOrder(collateral, lev, market.mark, market.maxLeverage, market.maxQty);
  return qty > 0n ? { collateral, qty, side } : null;
}
function paintTicket() {
  const box = $("ticket");
  const maxLev = market ? Number(market.maxLeverage) : 5;
  const lev = $("lev") as HTMLInputElement; lev.max = String(maxLev);
  if (Number(lev.value) > maxLev) lev.value = String(maxLev);
  $("levV").textContent = `${Number(lev.value).toFixed(1)}x`;
  for (const b of box.querySelectorAll<HTMLButtonElement>("[data-side]")) b.setAttribute("aria-pressed", String(Number(b.dataset.side) === side));
  // account picker
  const sel = $("acctSel") as HTMLSelectElement; clear(sel);
  for (const a of accounts) sel.append(h("option", { value: aid(a), selected: aid(a) === selected }, `Account #${aid(a)}`));
  if (!accounts.length) sel.append(h("option", { value: "" }, "No private account yet"));
  sel.disabled = !accounts.length;
  const d = draft();
  const prev = $("preview"); clear(prev);
  if (d && market) {
    const pos = d.side === 0 ? BigInt(d.qty) : -BigInt(d.qty);
    const basis = market.mark - market.index;
    const liq = liquidationMark({ collateral: d.collateral * S, pos, basis }, market.index, market.maintenanceBps);
    prev.append(
      privRow("Size", `${lots(d.qty)} lots · ${money(notionalMicro({ collateral: 0n, pos, basis }, market.mark))}`, "hidden", "size"),
      privRow("Collateral", money(d.collateral), "hidden", "collateral"),
      privRow("Entry basis", h("span", null, "set by the program"), "public", "basis"),
      privRow("Liquidation price (est.)", liq === null ? "none" : price(liq), "local", "liq"),
    );
    prev.append(h("p", { class: "note", id: "entryNote" }, "Entry price and funding are not sent by you: the program sets the basis (mark − funding index) when the order executes. The estimate uses the current mark and index and is provisional."));
  }
  const create = $("createAcct") as HTMLButtonElement;
  create.disabled = busy || !wallets.address || !!blocked;
  const open = $("open") as HTMLButtonElement;
  open.className = side === 0 ? "long wide" : "short wide";
  const why = $("why");
  if (!wallets.address) { open.textContent = "Connect wallet"; open.disabled = !!blocked; why.textContent = ""; }
  else {
    open.textContent = `Encrypt & open ${side === 0 ? "long" : "short"}`;
    const acct = accounts.find((a) => aid(a) === selected);
    const st = acct ? statusOf(acct) : null;
    open.disabled = busy || !d || !acct || !!market?.busy || st === "initialising" || market?.mode !== 0;
    why.textContent = !acct ? "Create a private account first." : !d ? "Enter a collateral amount." : market?.mode !== 0 ? `Market is ${marketMode(market!)}.` : market.busy ? "Waiting for the MPC cluster to finish the current operation…" : "Encrypted in this browser before it is sent.";
  }
  const lowBox = $("ticketLow"); clear(lowBox);
  if (market && market.nOpen < BigInt(anon().value)) lowBox.append(lowAnonymity(market.nOpen, anon()));
  const pay = $("payload"); clear(pay);
  if (lastPayload) {
    pay.append(h("details", { id: "payloadBox" }, h("summary", null, "Last encrypted order (what the program receives)"),
      h("div", { class: "mono small" },
        h("div", null, `scheme: ${lastPayload.scheme}`),
        h("div", null, `nonce (u128): ${lastPayload.nonceU128.toString()}`),
        ...lastPayload.ciphertexts.map((c, i) => h("div", null, `ct[${i}] ${["side", "qty", "collateral", "binding"][i]}: ${hex(c, 12)}`)))));
  }
}

// ---- actions
function wrap<T>(f: () => Promise<T>, errPrefix = "") { return async () => { if (busy) return; busy = true; paintTicket(); try { await f(); } catch (e) { setStatus(errPrefix + ((e as Error).message || "Something went wrong."), true); } finally { busy = false; paint(); } }; }

async function unlock(accountId: bigint, create: boolean, expectViewPubkey?: Uint8Array): Promise<PositionKeys> {
  const c = await ensureReady();
  const have = keys.get(accountId.toString());
  if (have) return have;
  setStatus("Your wallet will ask you to sign a message (not a transaction) to unlock this position's key…");
  const k = await unlockPosition({ ref: refOf(accountId), site: SITE, sign: (m) => wallets.signMessage(m), cipher: c, store: keyStore, vault, create, expectViewPubkey });
  keys.set(accountId.toString(), k);
  return k;
}

const createAccount = wrap(async () => {
  const c = await ensureReady(); await refresh();
  const accountId = leToBigInt(randomBytes(8)); // random u64: unique per position, public on chain, also the HKDF nonce
  const k = await unlock(accountId, true);
  const dep = BigInt(Math.round(intIn("dep") * 1e6));
  if (dep <= 0n) throw new Error("Enter a deposit amount.");
  await client.openAccount({ owner: wallets.address, marketId: MARKET_ID, accountId, viewPubkey: (await k.view()).publicKey, amountMicro: dep });
  selected = accountId.toString();
  setStatus(`Account #${accountId} created with a ${k.source === "wallet-signature" ? "key derived from your wallet signature" : "key stored encrypted on this device"}. The deposit amount is public; waiting for the MPC cluster…`);
  void c; await refresh();
}, "");

const openPosition = wrap(async () => {
  if (!wallets.address) return startConnect();
  const c = await ensureReady();
  const acct = accounts.find((a) => aid(a) === selected), d = draft();
  if (!acct || !d || !market || !mxeKey) return;
  const k = await unlock(acct.accountId, false, acct.viewPubkey);
  const order = await k.order(acct.seq); // fresh key for this order
  const binding = await orderBinding({ programId: client.programId, market: market.address, account: acct.address, owner: wallets.address, seq: acct.seq });
  const sealedOrder = c.encrypt(encodeOrder({ side: d.side, qty: d.qty, collateral: d.collateral, binding }), order.secretKey, mxeKey);
  lastPayload = sealedOrder;
  await client.openPosition({ owner: wallets.address, marketId: MARKET_ID, accountId: acct.accountId, clientPubkey: order.publicKey, clientNonce: sealedOrder.nonceU128, orderCt: sealedOrder.ciphertexts });
  submitted.set(aid(acct), { side: d.side, qty: d.qty, collateral: d.collateral, seq: acct.seq, at: Date.now() });
  setStatus(`Order sent encrypted for account #${aid(acct)}. Waiting for the MPC cluster to check it…`);
  await refresh();
});

const reveal = (a: PrivAccountView) => wrap(async () => {
  await ensureReady();
  const k = await unlock(a.accountId, false, a.viewPubkey);
  const st = accountStatus(a, market!, { decryptedSeq: revealed.get(aid(a))?.seq ?? null, copyCurrent: current.get(aid(a)) ?? false });
  if (st !== "copy-ready") {
    await client.requestReveal({ owner: wallets.address, marketId: MARKET_ID, accountId: a.accountId });
    revealAsked.add(aid(a));
    setStatus(`Reveal requested for account #${aid(a)}. Waiting for the MPC cluster to re-encrypt it to your key…`);
  }
  void k; await refresh();
});

// ---- positions
const statusOf = (a: PrivAccountView): AccountStatus => accountStatus(a, market!, { decryptedSeq: revealed.get(aid(a))?.seq ?? null, copyCurrent: current.get(aid(a)) ?? false });
const STATUS_TEXT: Record<AccountStatus, string> = {
  initialising: "Setting up (MPC)…", "op-pending": "MPC operation in flight…", "reveal-pending": "Reveal pending…", revealed: "Revealed", stale: "Revealed copy out of date", "copy-ready": "Reveal ready to decrypt", hidden: "Hidden",
};

function paintPositions() {
  const box = $("positions"); clear(box);
  box.append(h("div", { class: "mhead" }, h("h3", null, "Your private positions"), privacyTag("local", "Decrypted in this browser from the copy the MPC cluster re-encrypts to your key.")));
  if (!wallets.address) { box.append(h("p", { class: "muted" }, "Connect a wallet to see your private positions.")); return; }
  if (!accounts.length) { box.append(h("p", { class: "muted", id: "noPos" }, "No private accounts yet. Create one to deposit and trade.")); return; }
  for (const a of accounts.slice().reverse()) {
    const id = aid(a), st = statusOf(a), v = revealed.get(id);
    const card = h("div", { class: "pcard", "data-pos": id, "data-status": st });
    const k = keys.get(id);
    card.append(h("div", { class: "pc-head" },
      h("b", null, `Account #${id}`),
      h("span", { class: `state st-${st}`, "data-testid": "status" }, STATUS_TEXT[st])));
    if (v) {
      const long = v.pos > 0n, flat = v.pos === 0n;
      const p = { collateral: v.collateral, pos: v.pos, basis: a.basis };
      const liq = market && !flat ? liquidationMark(p, market.index, market.maintenanceBps) : null;
      const upnl = market && !flat ? pnlMicro(p, market.mark, market.index) : null;
      card.append(h("div", { class: "prows" },
        privRow("Side", flat ? "No open position" : long ? "Long" : "Short", "hidden", "side"),
        privRow("Size", flat ? "–" : `${lots(v.pos < 0n ? -v.pos : v.pos)} lots · ${market ? money(notionalMicro(p, market.mark)) : ""}`, "hidden", "size"),
        privRow("Collateral", money(v.collateral / S), "hidden", "collateral"),
        privRow("Free balance", money(v.free / S), "hidden", "free"),
        privRow("Liquidation price", flat ? "–" : liq === null ? "none" : price(liq), "local", "liq"),
        privRow("Unrealised PnL", upnl === null ? "–" : `${upnl >= 0n ? "+" : "−"}${money(upnl < 0n ? -upnl : upnl)}`, "local", "pnl"),
        privRow("Entry basis", `${a.basis.toString()}`, "public", "basis"),
      ));
      card.append(h("p", { class: st === "stale" ? "warn-inline" : "muted small", "data-testid": "provenance" },
        st === "stale" ? "This is an older revealed copy: the account has changed since. Reveal again for current values. " : "",
        `Decrypted here from the MPC re-encryption at account op #${v.seq}. Key: ${k ? (k.source === "wallet-signature" ? "derived from your wallet signature" : "stored encrypted on this device") : "unlocked earlier"}.`));
    } else {
      card.append(h("div", { class: "prows" },
        privRow("Side", masked(), "hidden", "side"), privRow("Size", masked(), "hidden", "size"), privRow("Collateral", masked(), "hidden", "collateral"),
        privRow("Free balance", masked(), "hidden", "free"), privRow("Liquidation price", masked(), "local", "liq"), privRow("Unrealised PnL", masked(), "local", "pnl")));
    }
    const actionable = st === "hidden" || st === "stale" || st === "copy-ready";
    const btn = h("button", { class: "wide reveal", "data-reveal": id, onclick: () => void reveal(a)() },
      st === "copy-ready" ? "Decrypt my position" : st === "stale" ? "Reveal again" : "Reveal my position");
    (btn as HTMLButtonElement).disabled = !actionable || busy || (!!market?.busy && st !== "copy-ready");
    if (st === "reveal-pending") card.append(h("p", { class: "muted", id: `revealPending-${id}` }, "Reveal pending: waiting for the MPC cluster to re-encrypt this position to your key. Nothing is shown until it arrives."));
    if (st !== "revealed" && st !== "initialising") card.append(btn);
    // fallback: the order as this browser remembers sending it
    const sub = submitted.get(id);
    if (sub) {
      const r = results.filter((x) => x.accountId === a.accountId && x.kind === "open").at(-1);
      card.append(h("details", { class: "asub", "data-testid": "as-submitted" }, h("summary", null, "As submitted (this browser's own record, not verified by the MPC cluster)"),
        h("div", { class: "prows" },
          privRow("Side", sub.side === 0 ? "Long" : "Short", "local", "sub-side"),
          privRow("Size", `${lots(sub.qty)} lots`, "local", "sub-size"),
          privRow("Collateral", money(sub.collateral), "local", "sub-collateral"),
          privRow("MPC check", r ? (r.ok ? "passed" : "rejected") : "pending", "public", "sub-result")),
        h("p", { class: "muted small" }, "Funding, liquidations and later orders change your position, so only the revealed copy above is current.")));
    }
    card.append(h("details", { class: "onchain" }, h("summary", null, "What everyone else sees"),
      h("div", { class: "prows" },
        privRow("Owner", shortAddr(a.owner), "public", "owner"),
        privRow("Account", shortAddr(a.address), "public", "address"),
        privRow("Entry basis", a.ctVersion ? (a.basis === 0n ? "none yet" : a.basis.toString()) : "–", "public", "basis"),
        privRow("Commitment", a.ctVersion ? hex(a.commitment) : "–", "public", "commitment"),
        privRow("Operations", `${a.seq} queued`, "public", "ops"),
        privRow("Side, size, collateral", a.ct.length ? `3 × 32 bytes · ${hex(a.ct[0])}` : "pending", "hidden", "ct"))));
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
  try { await wallets.connect(w); clear($("walletList")); await ensureReady(); await refresh(); } catch (e) { setStatus((e as Error).message || "Could not connect.", true); }
}

// ---- refresh loop
async function refresh() {
  mxeKey ??= await client.mxePublicKey();
  market = await client.market(MARKET_ID);
  accounts = wallets.address ? await client.accountsOf(wallets.address) : [];
  results = wallets.address ? await client.opResults(wallets.address) : [];
  if (selected === null || !accounts.some((a) => aid(a) === selected)) selected = accounts.length ? aid(accounts[accounts.length - 1]) : null;
  for (const a of accounts) {
    const id = aid(a);
    current.set(id, await copyIsCurrent(a));
    const k = keys.get(id);
    // decrypt a current owner copy automatically once its key is unlocked
    if (k && current.get(id) && revealed.get(id)?.seq !== a.seq && mxeKey && cipher) {
      try { revealed.set(id, { ...decodeView(cipher.decrypt({ ciphertexts: a.viewCt, nonce: nonceBytes(a.viewNonce) }, (await k.view()).secretKey, mxeKey)), seq: a.seq }); }
      catch { setStatus("Could not decrypt the revealed copy with this wallet's key.", true); }
    }
    if (revealAsked.has(id) && revealed.get(id)?.seq === a.seq) { revealAsked.delete(id); setStatus(`Account #${id} revealed: decrypted here from the MPC re-encryption.`); }
  }
  const done = results.at(-1);
  if (done && done.kind === "open" && !market.busy && /Waiting for the MPC cluster to check/.test($("status").textContent ?? ""))
    setStatus(done.ok ? "The MPC check passed: the position is open. Reveal it to see it." : "The MPC check rejected the order (no state changed).", !done.ok);
  if (done && done.kind === "open_account" && !market.busy && /waiting for the MPC cluster/.test($("status").textContent ?? "")) setStatus(`Account ready. Deposit amounts are public; your balance and positions are not.`);
  paint();
}
function paint() { paintHeader(); paintMarket(); paintTicket(); paintPositions(); }

$("connect").addEventListener("click", () => { if (wallets.address) { wallets.disconnect(); void refresh(); } else startConnect(); });
$("open").addEventListener("click", () => void openPosition());
$("createAcct").addEventListener("click", () => void createAccount());
$("acctSel").addEventListener("change", (e) => { selected = (e.target as HTMLSelectElement).value || null; paint(); });
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-side]")) b.addEventListener("click", () => { side = Number(b.dataset.side) as 0 | 1; paintTicket(); });
for (const id of ["col", "lev"]) $(id).addEventListener("input", () => paintTicket());
$("visibility").append(visibilityPanel("Your account and position", ACCOUNT_VISIBILITY), visibilityPanel("Market", MARKET_VISIBILITY));
$("sigHost").append(signatureNote());

wallets.listen();
void refresh();
setInterval(() => { if (market?.busy || accounts.some((a) => a.ctVersion === 0)) void refresh(); }, 500);
