import { clear, h as hh, shortAddr } from "../social/dom";
import { signIn, signedIn, type Signer } from "../social/auth";
import { PaperApiError, paperApi } from "./api";
import {
  bpsPct, exceedsRoom, fmtDuration, fmtPct, fmtSigned, fmtSol, fmtUsd, parseUsdc, previewOpen, q64ToSolPerToken, refusalWords, roomText, slippageBps, tierFeeBps, tierMaxLeverage, usdcToString,
} from "../../src/paper/view";

type Kid = Node | string | number | null | undefined | false;
const h = (tag: string, attrs?: Parameters<typeof hh>[1], ...kids: Kid[]) => hh(tag, attrs ?? null, ...kids);
// PAPER perps screens. Everything is built with the dom.ts `h` helper (text nodes only), so server strings (token names, display names) can never inject markup.
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const errMsg = (e: unknown) => (e instanceof PaperApiError ? refusalWords(e.code) ?? e.message : (e as Error)?.message ?? "Something went wrong.");
const asArr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const cls = (s: string | number) => (Number(s) > 0 ? "up" : Number(s) < 0 ? "down" : "");

export const BADGE_TEXT = "PAPER — simulated, no real money";
export const paperBadge = () => h("span", { class: "pbadge", title: "Paper trading only. No deposits, no prizes." }, BADGE_TEXT);

export const venueName = (v: unknown): string => (v === "pumpswap" ? "PumpSwap" : v === "raydium-cpswap" ? "Raydium CP-Swap" : str(v));
/** Small tag for an external market ("external · PumpSwap"); null for a Ringside launch. */
export const externalTag = (m: Json | null | undefined): HTMLElement | null => (m?.external === true ? h("span", { class: "pbadge", style: "margin-left:6px;font-size:10px;padding:0 6px", title: "A real pool's price, not a Ringside launch" }, `external · ${venueName(m.venue)}`) : null);
/** The sentence the ticket shows for an external market. */
export const externalNote = (m: Json | null | undefined): string => (m?.external === true ? `Simulated on a real ${venueName(m.venue)} pool's price; not a Ringside launch.` : "");
const decOf = (m: Json | null | undefined): number => (m?.external === true && Number.isInteger(m.decimals) ? Number(m.decimals) : 6);

export interface PaperDeps { signer: Signer; getMint: () => string | null; onChange?: () => void }

/** Sign-in prompt for the paper screens (reuses the social session; a free signature, no transaction). */
function gate(box: HTMLElement, signer: Signer, again: () => void): boolean {
  if (signedIn(signer)) return true;
  const out = h("p", { class: "err", role: "alert" });
  const btn = h("button", { class: "primary", onclick: async () => {
    (btn as HTMLButtonElement).disabled = true; out.textContent = "";
    try { await signIn(signer); again(); } catch (e) { out.textContent = errMsg(e); (btn as HTMLButtonElement).disabled = false; }
  } }, `Sign in as ${shortAddr(signer.address())}`);
  box.append(h("div", null, h("p", { class: "muted" }, "Sign in with your wallet to use paper trading. It is a free signature; no transaction is sent and nothing real is at stake."), btn, out));
  return false;
}

function table(headers: string[], rows: (string | number | HTMLElement | null)[][], numFrom = 1): HTMLElement {
  return h("div", { class: "scroll" }, h("table", null,
    h("thead", null, h("tr", null, ...headers.map((t, i) => h("th", { class: i >= numFrom ? "n" : "" }, t)))),
    h("tbody", null, ...rows.map((r) => h("tr", null, ...r.map((c, i) => h("td", { class: i >= numFrom ? "n" : "" }, c)))))));
}
const kv = (rows: [string, string | HTMLElement][]) => h("div", { class: "rows" }, ...rows.map(([k, v]) => h("div", null, h("span", null, k), h("span", null, v))));

/** The paper ticket (Paper perp tab), the positions panel and the account strip, plus the top-level Paper tab. */
export function createPaperUi(deps: PaperDeps) {
  const { signer } = deps;
  let account: Json | null = null;
  let market: Json | null = null;
  let marketMint: string | null = null;
  /** A market picked from the search box (a Ringside launch or an external pool); cleared when the main token selection changes. */
  let picked: string | null = null;
  let lastMain: string | null = deps.getMint();
  const currentMint = (): string | null => picked ?? deps.getMint();
  let side: "long" | "short" = "long";
  let busy = false;
  let timer: number | undefined;
  let visible = false;

  // ---- ticket ---------------------------------------------------------------------------------------------------
  const ticket = h("div", { id: "paperTicket", hidden: true });
  const msg = h("p", { class: "muted", style: "min-height:20px;margin:6px 0 0", role: "status" });
  const setMsg = (t: string, bad = false) => { msg.textContent = t; msg.className = bad ? "err" : "muted"; };
  const gateBox = h("div");
  const form = h("div", { hidden: true });
  const acct = h("div", { class: "rows" });
  const longB = h("button", { "aria-pressed": "true", onclick: () => { side = "long"; drawTicket(); } }, "Long");
  const shortB = h("button", { "aria-pressed": "false", onclick: () => { side = "short"; drawTicket(); } }, "Short");
  const col = h("input", { id: "pCol", class: "num", inputmode: "decimal", value: "100", oninput: () => drawTicket() }) as HTMLInputElement;
  const lev = h("input", { id: "pLev", type: "range", min: "1", max: "2", step: "0.1", value: "1", style: "padding:0", oninput: () => drawTicket() }) as HTMLInputElement;
  const levV = h("b", null, "1.0x");
  const levMax = h("span");
  const slip = h("input", { id: "pSlip", class: "num", inputmode: "decimal", value: "1", oninput: () => drawTicket() }) as HTMLInputElement;
  const pv = { size: h("span"), fee: h("span"), px: h("span"), liq: h("span"), eff: h("span") };
  const mktNote = h("p", { class: "muted", style: "margin:6px 0 0" });
  const extNote = h("p", { class: "muted", style: "margin:6px 0 0;font-size:12px", hidden: true });
  const mktName = h("p", { style: "margin:0 0 6px;font-weight:600" });
  // Search every paper market (Ringside launches and external pools) by mint or symbol.
  const search = h("input", { id: "pSearch", class: "num", placeholder: "Search paper markets: mint or symbol", "aria-label": "Search paper markets by mint or symbol", autocomplete: "off", oninput: () => queueSearch() }) as HTMLInputElement;
  const results = h("div", { class: "rows", role: "list" });
  let searchTimer: number | undefined, searchSeq = 0;
  function queueSearch() {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void runSearch(), 300);
  }
  async function runSearch() {
    const q = search.value.trim(), seq = ++searchSeq;
    clear(results);
    if (!q || !signedIn(signer)) return;
    let list: Json[] = [];
    try { list = asArr((await paperApi.markets(q)).markets); } catch (e) { results.append(h("p", { class: "err" }, errMsg(e))); return; }
    if (seq !== searchSeq) return;
    if (!list.length) { results.append(h("p", { class: "muted" }, "No paper market matches.")); return; }
    for (const m of list.slice(0, 12)) {
      results.append(h("div", { role: "listitem" },
        h("button", { class: "lnk", onclick: () => { picked = str(m.mint); search.value = ""; clear(results); market = null; marketMint = picked; drawTicket(); void refresh(); } },
          `${str(m.symbol) || shortAddr(str(m.mint))} `, h("span", { class: "muted" }, str(m.name) && str(m.name) !== str(m.symbol) ? str(m.name) : shortAddr(str(m.mint))), externalTag(m)),
        h("span", { class: "muted" }, m.tradable ? `tier ${str(m.tier)}` : "not tradable now")));
    }
  }
  const roomNote = h("p", { class: "muted", style: "margin:6px 0 0" });
  const capNote = h("p", { class: "muted", style: "margin:6px 0 0;font-size:12px", hidden: true });
  const openB = h("button", { class: "long", style: "width:100%", onclick: () => void submit("open") }, "Open long") as HTMLButtonElement;
  const closeB = h("button", { style: "width:100%;margin-top:8px", onclick: () => void submit("close") }, "Close") as HTMLButtonElement;
  form.append(
    search, results, mktName,
    h("div", { class: "seg", role: "group", "aria-label": "Side" }, longB, shortB),
    h("label", { for: "pCol" }, "Paper collateral (USDC)"), col,
    h("label", { for: "pLev" }, "Leverage ", levV, " · ", levMax), lev,
    h("label", { for: "pSlip" }, "Slippage (%, default 1, max 5)"), slip,
    h("div", { class: "rows" },
      h("div", null, h("span", null, "Size"), pv.size),
      h("div", null, h("span", null, "Fee"), pv.fee),
      h("div", null, h("span", null, "Fill price (engine price, SOL per token)"), pv.px),
      h("div", null, h("span", null, "Liquidation price (SOL per token)"), pv.liq),
      h("div", null, h("span", null, "Leverage after fee"), pv.eff)),
    roomNote, capNote, extNote, mktNote, openB, closeB, msg,
    h("p", { class: "note" }, "Simulated fills at the engine's price, with no wallet signature or transaction. Orders outside your slippage limit are refused and nothing is taken."));
  ticket.append(
    h("div", { class: "phead" }, h("h3", null, "Paper perp"), paperBadge()),
    acct, gateBox, form);

  const mySide = () => asArr(account?.positions).find((p) => p.mint === marketMint && p.side === side) ?? null;

  function drawAccount() {
    clear(acct);
    if (!account) return;
    const t = account.topup ?? {};
    acct.append(h("div", null, h("span", null, "Paper cash"), h("b", null, `${fmtUsd(account.cash)} USDC`)),
      h("div", null, h("span", null, "Paper equity · PnL"), h("span", null, `${fmtUsd(account.equity)} · `, h("b", { class: cls(account.pnl) }, fmtSigned(account.pnl)))));
    acct.append(topupRow(t));
  }
  function topupRow(t: Json): HTMLElement {
    if (!t.eligible) return h("div", { class: "muted", style: "display:block;font-size:13px" },
      t.nextAt && t.nextAt * 1000 > Date.now() ? `Top-up available again in ${fmtDuration(t.nextAt - Date.now() / 1000)} once your account is worth under ${fmtUsd(t.belowCash, 0)} USDC.` : `Top-up (${fmtUsd(t.amount, 0)} paper USDC) unlocks when your account is worth under ${fmtUsd(t.belowCash, 0)} USDC.`);
    return h("div", null, h("span", null, `Busted? Free top-up of ${fmtUsd(t.amount, 0)} paper USDC`), h("button", { onclick: async () => {
      try { await paperApi.topup(); setMsg("Paper top-up added."); await refresh(); } catch (e) { setMsg(errMsg(e), true); }
    } }, "Top up"));
  }

  function drawTicket() {
    longB.setAttribute("aria-pressed", String(side === "long")); shortB.setAttribute("aria-pressed", String(side === "short"));
    clear(gateBox);
    const ok = gate(gateBox, signer, () => { void refresh(); drawTicket(); });
    form.hidden = !ok; gateBox.hidden = ok;
    if (!ok) return;
    const m = market;
    mktName.textContent = m ? str(m.symbol) || shortAddr(str(m.mint)) : ""; const tag = externalTag(m); if (tag) mktName.append(tag);
    extNote.hidden = m?.external !== true; extNote.textContent = externalNote(m);
    openB.className = side === "long" ? "long" : "short";
    const pos = mySide();
    openB.textContent = `${pos ? "Increase" : "Open"} paper ${side}`;
    closeB.hidden = !pos; closeB.textContent = `Close paper ${side}`;
    if (!m) { for (const e of Object.values(pv)) e.textContent = "–"; roomNote.textContent = ""; capNote.hidden = true; mktNote.textContent = marketMint ? "Loading the paper market…" : "Pick a market."; openB.disabled = true; return; }
    const tier = Number(m.tier ?? 0), maxL = tierMaxLeverage(tier);
    lev.max = String(maxL); if (Number(lev.value) > maxL) lev.value = String(maxL);
    levMax.textContent = `Tier ${tier} max ${maxL}x · fee ${bpsPct(tierFeeBps(tier))}`;
    levV.textContent = `${Number(lev.value).toFixed(1)}x`;
    const fill = BigInt(str(side === "long" ? m.fillQ64?.openLong : m.fillQ64?.openShort) || "0");
    const c = parseUsdc(col.value);
    const p = previewOpen({ side, tier, collateral: c ?? 0n, leverageX100: Math.round(Number(lev.value) * 100), fillQ64: fill });
    const dec = decOf(m);
    pv.px.textContent = fill > 0n ? fmtSol(q64ToSolPerToken(fill, dec)) : "–";
    pv.size.textContent = p.ok ? `${fmtUsd(usdcToString(p.sizeUsd))} USDC` : "–";
    pv.fee.textContent = p.ok ? `${fmtUsd(usdcToString(p.fee))} USDC` : "–";
    pv.liq.textContent = p.ok && p.liquidationQ64 !== null ? `${fmtSol(q64ToSolPerToken(p.liquidationQ64, dec))} (${fmtPct(p.liquidationDistancePct, 1)} away)` : "–";
    pv.eff.textContent = p.ok ? `${p.leverage.toFixed(2)}x` : "–";
    const reasons = asArr(m.reasons as unknown).length ? (m.reasons as string[]).filter((r) => r !== "mark_clamped").join(", ") : "";
    mktNote.textContent = m.tradable ? (m.reduceOnly ? "Reduce-only." : "") : `Not tradable now: ${reasons.replace(/_/g, " ") || "market unavailable"}.`;
    const room = (m.room?.[side] ?? null) as { maxSizeUsd: string; limit: string } | null;
    const over = p.ok && exceedsRoom(p.sizeUsd, room);
    roomNote.textContent = roomText(room);
    roomNote.className = over ? "err" : "muted";
    const cm = Number(m.capMult ?? 1), cs = Number(m.capScale ?? 1);
    const notes = [cs > 1 ? `Paper caps ×${cs}, scaled to your paper balance (same proportions as real trading)` : "", cm > 1 ? `×${cm} devnet test` : ""].filter(Boolean);
    capNote.hidden = notes.length === 0; capNote.textContent = notes.join(" · ");
    openB.disabled = busy || !p.ok || !m.tradable || (c ?? 0n) <= 0n || over;
    openB.title = over ? roomText(room) : "";
    closeB.disabled = busy;
    if (!p.ok && p.reason && (c ?? 0n) > 0n) setMsgIfIdle(p.reason);
  }
  const setMsgIfIdle = (t: string) => { if (!busy && msg.className === "muted") msg.textContent = t; };

  async function submit(action: "open" | "close") {
    const m = market, mint = marketMint;
    if (!m || !mint || busy) return;
    busy = true; setMsg("Sending paper order…"); drawTicket();
    try {
      const pos = mySide();
      const closing = action === "close";
      const fill = BigInt(str(closing ? (side === "long" ? m.fillQ64?.closeLong : m.fillQ64?.closeShort) : (side === "long" ? m.fillQ64?.openLong : m.fillQ64?.openShort)) || "0");
      const body: Record<string, unknown> = { mint, side, action: closing ? "close" : pos ? "increase" : "open", referencePriceQ64: fill.toString(), slippageBps: slippageBps(slip.value) };
      if (!closing) {
        const c = parseUsdc(col.value);
        const p = previewOpen({ side, tier: Number(m.tier ?? 0), collateral: c ?? 0n, leverageX100: Math.round(Number(lev.value) * 100), fillQ64: fill });
        if (!c || !p.ok) throw new Error(p.reason ?? "Enter paper collateral.");
        body.collateral = usdcToString(c); body.size = usdcToString(p.sizeUsd);
      }
      const r = await paperApi.order(body);
      if (r.status === "rejected") setMsg(r.reason === "price_out_of_bounds" ? "The price moved outside your slippage limit. Nothing was taken; try again." : "This market is warming up. Nothing was taken.", true);
      else setMsg(closing ? `Closed (paper). Realised ${fmtSigned(r.realizedPnl)} USDC, fee ${fmtUsd(r.fee)}.` : `Filled (paper): ${fmtUsd(r.sizeUsd)} USDC ${side} at ${fmtSol(q64ToSolPerToken(str(r.fillQ64), decOf(m)))} SOL, fee ${fmtUsd(r.fee)}.`);
    } catch (e) { setMsg(errMsg(e), true); }
    busy = false;
    await refresh();
  }

  // ---- positions panel ------------------------------------------------------------------------------------------
  const posCard = h("div", { id: "paperPos" });
  function posTable(list: Json[], withToken: boolean): HTMLElement {
    if (!list.length) return h("p", { class: "muted" }, "No open paper positions.");
    const headers = [withToken ? "Token" : "Side", "Size", "Collateral", "Entry", "PnL", "Liq."];
    return h("div", { class: "scroll" }, h("table", null,
      h("thead", null, h("tr", null, ...headers.map((t, i) => h("th", { class: i ? "n" : "" }, t)), h("th"))),
      h("tbody", null, ...list.map((p) => {
        const pnl = Number(p.unrealizedPnl);
        return h("tr", null,
          h("td", null, withToken ? `${str(p.symbol) || shortAddr(str(p.mint))} ` : "", withToken ? externalTag(p) : null, h("b", { class: p.side === "long" ? "up" : "down" }, `${str(p.side)} ${Number(p.leverage).toFixed(1)}x`)),
          h("td", { class: "n" }, fmtUsd(p.sizeUsd)), h("td", { class: "n" }, fmtUsd(p.collateral)), h("td", { class: "n" }, fmtSol(q64ToSolPerToken(str(p.entryQ64), decOf(p)))),
          h("td", { class: `n ${cls(pnl)}` }, fmtSigned(p.unrealizedPnl)), h("td", { class: "n" }, p.liquidationQ64 ? fmtSol(q64ToSolPerToken(str(p.liquidationQ64), decOf(p))) : "–"),
          h("td", null, h("button", { onclick: () => void closePos(p) }, "Close")));
      }))));
  }
  async function closePos(p: Json) {
    try {
      const m = await paperApi.market(str(p.mint));
      const fill = str(p.side === "long" ? m.fillQ64?.closeLong : m.fillQ64?.closeShort);
      const r = await paperApi.order({ mint: p.mint, side: p.side, action: "close", referencePriceQ64: fill, slippageBps: slippageBps(slip.value) });
      setMsg(r.status === "rejected" ? "The price moved outside your slippage limit. Nothing was taken." : `Closed (paper). Realised ${fmtSigned(r.realizedPnl)} USDC.`, r.status === "rejected");
    } catch (e) { setMsg(errMsg(e), true); }
    await refresh();
  }
  function drawPositions() {
    clear(posCard);
    posCard.append(h("div", { class: "phead" }, h("h3", null, "Paper positions"), paperBadge()));
    if (!signedIn(signer) || !account) { posCard.append(h("p", { class: "muted" }, "Sign in (Paper perp tab) to see your paper positions.")); return; }
    const all = asArr(account.positions);
    const here = all.filter((p) => p.mint === marketMint);
    posCard.append(h("div", { class: "rows2" }, h("div", null, h("span", null, "Paper cash"), h("b", null, `${fmtUsd(account.cash)} USDC`)), h("div", null, h("span", null, "Positions equity"), h("b", null, `${fmtUsd(account.positionsEquity)} USDC`))),
      h("h4", null, "Selected token"), posTable(here, false), h("h4", null, `All paper positions (${all.length})`), posTable(all, true));
  }

  // ---- data loop ------------------------------------------------------------------------------------------------
  async function refresh() {
    if (!signedIn(signer)) { account = null; market = null; drawTicket(); drawPositions(); return; }
    try {
      account = await paperApi.account();
      const mint = currentMint(); marketMint = mint;
      market = mint ? await paperApi.market(mint).catch(() => null) : null;
    } catch (e) { setMsgIfIdle(errMsg(e)); }
    drawAccount(); drawTicket(); drawPositions();
  }
  function loop() {
    window.clearTimeout(timer);
    if (document.documentElement.classList.contains("paper") && !document.hidden) void refresh();
    timer = window.setTimeout(loop, 5_000);
  }
  const mintChanged = () => {
    const main = deps.getMint();
    if (main !== lastMain) { lastMain = main; picked = null; }
    const m = currentMint();
    if (m !== marketMint) { marketMint = m; market = null; drawTicket(); drawPositions(); void refresh(); } };

  // ---- Paper tab (vault, leaderboard, stats) --------------------------------------------------------------------
  let lbMetric = "pnl", lbWindow = "7d";
  async function tabView(box: HTMLElement, live: () => boolean, again: () => void) {
    box.append(h("div", { class: "sh" }, h("h2", null, "Paper"), paperBadge()),
      h("p", { class: "warn" }, "Paper trading only. No deposits, no prizes."));
    if (!gate(box, signer, again)) return;
    const out = h("p", { class: "muted", role: "status" });
    const act = (f: () => Promise<unknown>, ok: string) => async () => { try { await f(); out.className = "muted"; out.textContent = ok; } catch (e) { out.className = "err"; out.textContent = errMsg(e); } if (live()) { clear(box); again(); } };
    const [lp, stats, board, acc] = await Promise.all([paperApi.lp(), paperApi.stats(), paperApi.leaderboard(lbMetric, lbWindow), paperApi.account()]);
    if (!live()) return;
    const v: Json = lp.vault ?? {}, w: Json | null = lp.withdrawal ?? null;
    box.append(h("div", { class: "row" }, h("span", { class: "grow muted" }, `Paper cash: ${fmtUsd(acc.cash)} USDC · equity ${fmtUsd(acc.equity)} USDC`), h("button", { onclick: () => { clear(box); again(); } }, "Refresh")), out);

    // Vault
    const dep = h("input", { class: "num", inputmode: "decimal", placeholder: "Paper USDC", "aria-label": "Deposit amount (paper USDC)" }) as HTMLInputElement;
    const sh = (() => { try { return BigInt(str(lp.shares) || "0"); } catch { return 0n; } })();
    const pct = (p: bigint) => h("button", { disabled: sh === 0n || !!w, onclick: act(() => paperApi.lpRequest(p === 100n ? "all" : ((sh * p) / 100n).toString()), "Withdrawal requested (paper).") }, `${p}%`);
    const wBox = h("div");
    if (w) {
      const now = Date.now() / 1000, status = str(w.status);
      const line = status === "locked" ? `Locked: claimable in ${fmtDuration(w.unlockAt - now)}, then for ${fmtDuration(w.expiresAt - w.unlockAt)}.`
        : status === "claimable" ? `Claimable now for ${fmtDuration(w.expiresAt - now)}: you receive ${fmtUsd(w.claimableNow ?? w.valueIfPaidNow)} paper USDC.`
        : "The claim window passed. Cancel the request to get your shares back.";
      wBox.append(h("p", null, `Withdrawal of ${Number(w.shares).toLocaleString("en-US")} shares. ${line}`),
        h("div", { class: "two" }, h("button", { class: "primary", disabled: status !== "claimable", onclick: act(() => paperApi.lpComplete(), "Withdrawal completed (paper).") }, "Complete withdrawal"),
          h("button", { onclick: act(() => paperApi.lpCancel(), "Withdrawal cancelled.") }, "Cancel request")));
    } else if (lp.requestCooldownUntil) wBox.append(h("p", { class: "muted" }, `You cancelled a request: wait ${fmtDuration(lp.requestCooldownUntil - Date.now() / 1000)} before requesting again.`));
    box.append(h("div", { class: "card" }, h("div", { class: "phead" }, h("h3", null, "Paper vault"), paperBadge()),
      kv([["LP assets", `${fmtUsd(v.lpAssets)} USDC`], ["Total shares", Number(v.totalShares).toLocaleString("en-US")], ["Share price (per 1,000,000,000 shares)", `${fmtUsd(v.sharePrice, 4)} USDC`],
        ["Trader collateral held", `${fmtUsd(v.traderCollateral)} USDC`], ["LP holders", String(v.lpHolders ?? "–")], ["My LP shares", sh.toLocaleString("en-US")], ["My LP value", `${fmtUsd(lp.value)} USDC`]]),
      h("h4", null, "Deposit paper USDC"),
      h("div", { class: "two" }, dep, h("button", { class: "primary", onclick: act(async () => { const a = parseUsdc(dep.value); if (!a) throw new Error("Enter a paper USDC amount."); await paperApi.lpDeposit(usdcToString(a)); }, "Deposited (paper).") }, "Deposit")),
      h("h4", null, "Withdraw"), wBox,
      w ? null : h("div", { class: "two", style: "grid-template-columns:repeat(4,1fr)" }, pct(25n), pct(50n), pct(75n), pct(100n)),
      h("p", { class: "note" }, "How withdrawals work: request a withdrawal, wait 24 hours, then you have a 24-hour window to complete it. You are paid the lower of the share value at the request and at completion, so you share any loss in between. If you cancel a request you cannot make a new one for 24 hours. Vault profit comes from fees, funding and trader losses; it is all simulated.")));

    // Leaderboard
    const seg = (opts: string[], cur: string, set: (s: string) => void) => h("div", { class: "seg3", style: `grid-template-columns:repeat(${opts.length},1fr)` }, ...opts.map((o) => h("button", { "aria-pressed": String(o === cur), onclick: () => { set(o); clear(box); again(); } }, o)));
    const rows = asArr(board.leaders);
    const lbRow = (r: Json, i: number | string) => [String(i), str(r.displayName) || shortAddr(str(r.wallet)), h("b", { class: cls(r.pnl) }, fmtSigned(r.pnl)), bpsPct(r.roiBps), fmtPct(Number(r.winRate) * 100, 0), String(r.trades)];
    box.append(h("div", { class: "card" }, h("div", { class: "phead" }, h("h3", null, "Paper leaderboard"), paperBadge()),
      seg(["pnl", "roi", "winrate"], lbMetric, (s) => { lbMetric = s; }), seg(["24h", "7d", "all"], lbWindow, (s) => { lbWindow = s; }),
      rows.length ? table(["#", "Trader", "Realised PnL", "ROI", "Win rate", "Trades"], rows.map((r) => lbRow(r, r.rank)), 2) : h("p", { class: "muted" }, `No ranked paper traders yet (minimum ${board.minTrades ?? 3} closed trades).`),
      board.me ? h("p", { class: "muted" }, "You: ", `${fmtSigned(board.me.pnl)} USDC · ${board.me.trades} trades`) : null,
      h("p", { class: "note" }, str(board.note))));

    // Stats
    const o: Json = stats.overall ?? {};
    const mk = asArr(stats.markets);
    box.append(h("div", { class: "card" }, h("div", { class: "phead" }, h("h3", null, "Paper stats"), paperBadge()),
      kv([["Open interest long / short", `${fmtUsd(o.oiLong)} / ${fmtUsd(o.oiShort)} USDC`], ["Net trader PnL (realised)", h("b", { class: cls(o.traderRealizedPnl) }, `${fmtSigned(o.traderRealizedPnl)} USDC`)],
        ["Vault PnL", h("b", { class: cls(o.vaultPnl?.total) }, `${fmtSigned(o.vaultPnl?.total)} USDC`)], ["… from fees", `${fmtSigned(o.vaultPnl?.fromFees)} USDC`],
        ["… from trader losses", `${fmtSigned(o.vaultPnl?.fromTraderLosses)} USDC`], ["… from funding", `${fmtSigned(o.vaultPnl?.fromFunding)} USDC`],
        ["Volume · trades", `${fmtUsd(o.volume, 0)} USDC · ${o.trades ?? 0}`], ["Active traders 24h / 7d", `${o.activeTraders24h ?? 0} / ${o.activeTraders7d ?? 0}`],
        ["Liquidations · ADLs", `${o.liquidations ?? 0} · ${o.adls ?? 0}`]]),
      h("h4", null, "Per market"),
      mk.length ? table(["Market", "Tier", "Long OI", "Short OI", "Net trader PnL", "Vault PnL", "Fees", "Trader losses", "Funding", "Budget used"],
        mk.map((m) => [str(m.symbol) || shortAddr(str(m.mint)), String(m.tier), fmtUsd(m.oiLong), fmtUsd(m.oiShort), fmtSigned(m.netTraderPnl), fmtSigned(m.vaultPnl?.total), fmtSigned(m.vaultPnl?.fromFees),
          fmtSigned(m.vaultPnl?.fromTraderLosses), fmtSigned(m.vaultPnl?.fromFunding), `${bpsPct(m.budgetUsedBps)}${m.adlMode ? " ADL" : m.reduceOnly ? " reduce-only" : ""}`]), 1)
        : h("p", { class: "muted" }, "No paper markets have traded yet."),
      h("p", { class: "note" }, "Net trader PnL is realised and net of fees and funding. Budget used is net trader profit as a share of the market's loss budget; at 100% the market goes reduce-only.")));
  }

  return {
    ticket, posCard, tabView, refresh, mintChanged,
    start() { loop(); },
    setVisible(v: boolean) { visible = v; ticket.hidden = !v; if (v) { drawTicket(); void refresh(); } },
    get visible() { return visible; },
  };
}
