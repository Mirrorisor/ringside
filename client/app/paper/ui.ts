import { clear, h as hh, shortAddr } from "../social/dom";
import { signIn, signedIn, type Signer } from "../social/auth";
import { PaperApiError, paperApi } from "./api";
import {
  bpsPct, exceedsRoom, fmtDuration, fmtPct, fmtPctFrom, fmtSigned, fmtPrice, fmtSol, fmtUsd, orderReasonWords, parsePriceInput, parseUsdc, previewOpen, q64ToSolPerToken, refusalWords, roomText, slippageBps, tierFeeBps, tierMaxLeverage, unitLabel, usdcToString, type PriceUnit,
} from "../../src/paper/view";
import { triggerProblem } from "../../src/paper/triggers";
import { cardFileName, drawPnlCard, xIntentUrl, type CardCanvas, type PnlCardInput } from "../../src/paper/pnlcard";

type Kid = Node | string | number | null | undefined | false;
const h = (tag: string, attrs?: Parameters<typeof hh>[1], ...kids: Kid[]) => hh(tag, attrs ?? null, ...kids);
// PAPER perps screens. Everything is built with the dom.ts `h` helper (text nodes only), so server strings (token names, display names) can never inject markup.
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const errMsg = (e: unknown) => (e instanceof PaperApiError ? (e.code === "leverage" ? "Above this market's maximum leverage. Lower the leverage and try again." : refusalWords(e.code) ?? e.message) : (e as Error)?.message ?? "Something went wrong.");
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
/** Tag for a Hyperliquid market. */
export const hlTag = (m: Json | null | undefined): HTMLElement | null => (m?.hyperliquid === true ? h("span", { class: "pbadge", style: "margin-left:6px;font-size:10px;padding:0 6px", title: "Hyperliquid's price, not a Ringside launch" }, "Hyperliquid") : null);
/** The tag for an external pool market or a Hyperliquid market; null for a Ringside launch. */
export const marketTag = (m: Json | null | undefined): HTMLElement | null => hlTag(m) ?? externalTag(m);
/** The sentence the ticket shows for a market that is not a Ringside launch. */
export const marketNote = (m: Json | null | undefined): string => (m?.hyperliquid === true ? "Simulated on Hyperliquid's price; not a Ringside launch." : externalNote(m));
/** The unit of a market's / position's / order's Q64 prices: "usd" (USD per coin, Hyperliquid) or the token's decimals (SOL per token). Anything unrecognised reads as a 6-decimal SOL price. */
const decOf = (m: Json | null | undefined): PriceUnit => (m?.quote === "usd" ? "usd" : m?.external === true && Number.isInteger(m.decimals) ? Number(m.decimals) : 6);
/** The market's max leverage as the server computed it (the tier's, lowered to Hyperliquid's own limit where that is lower). */
const marketMaxLeverage = (m: Json): number => { const v = Number(m.limits?.maxLeverage); return Number.isFinite(v) && v >= 1 ? v : tierMaxLeverage(Number(m.tier ?? 0)); };
/** A price in the unit of `m`, ready to show. */
const px = (q: unknown, m: Json | null | undefined): string => fmtPrice(q64ToSolPerToken(str(q), decOf(m)), decOf(m));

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
  let orderType: "market" | "limit" = "market";
  /** The caller's open limit orders, and the stop-loss / take-profit being edited per position (kept across the 5 s redraws). */
  let orders: Json[] = [];
  let closedTrades: Json[] = [];
  const editState = new Map<string, { sl: string; tp: string }>();
  let editingKey: string | null = null;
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
  const mktB = h("button", { "aria-pressed": "true", onclick: () => { orderType = "market"; drawTicket(); } }, "Market");
  const limB = h("button", { "aria-pressed": "false", onclick: () => { orderType = "limit"; drawTicket(); } }, "Limit");
  /** The unit of the current market's prices, kept in every label that names one (SOL per token, or USD per coin on Hyperliquid). */
  const unitL = h("span", null, "SOL per token"), unitSl = h("span", null, "SOL per token"), unitTp = h("span", null, "SOL per token"), unitFill = h("span", null, "SOL per token"), unitLiq = h("span", null, "SOL per token");
  const limPx = h("input", { id: "pLim", class: "num", inputmode: "decimal", placeholder: "SOL per token", "aria-label": "Limit price", oninput: () => drawTicket() }) as HTMLInputElement;
  const limWrap = h("div", { hidden: true }, h("label", { for: "pLim" }, "Limit price (", unitL, ")"), limPx,
    h("p", { class: "muted", style: "margin:4px 0 0;font-size:12px" }, "Rests until the mark crosses it (a long buys at or below, a short sells at or above). Collateral is reserved now; it returns if you cancel or after 7 days."));
  const slIn = h("input", { id: "pSl", class: "num", inputmode: "decimal", placeholder: "optional", "aria-label": "Stop-loss price", oninput: () => drawTicket() }) as HTMLInputElement;
  const tpIn = h("input", { id: "pTp", class: "num", inputmode: "decimal", placeholder: "optional", "aria-label": "Take-profit price", oninput: () => drawTicket() }) as HTMLInputElement;
  const slPct = h("span", { class: "muted" }), tpPct = h("span", { class: "muted" });
  const trigNote = h("p", { class: "muted", style: "margin:4px 0 0;font-size:12px", role: "status" });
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
          `${str(m.symbol) || shortAddr(str(m.mint))} `, h("span", { class: "muted" }, str(m.name) && str(m.name) !== str(m.symbol) ? str(m.name) : shortAddr(str(m.mint))), marketTag(m)),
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
    h("div", { class: "seg", role: "group", "aria-label": "Order type", style: "margin-top:6px" }, mktB, limB), limWrap,
    h("label", { for: "pCol" }, "Paper collateral (USDC)"), col,
    h("label", { for: "pLev" }, "Leverage ", levV, " · ", levMax), lev,
    h("label", { for: "pSlip" }, "Slippage (%, default 1, max 5)"), slip,
    h("label", { for: "pSl" }, "Stop-loss (", unitSl, ") ", slPct), slIn,
    h("label", { for: "pTp" }, "Take-profit (", unitTp, ") ", tpPct), tpIn, trigNote,
    h("div", { class: "rows" },
      h("div", null, h("span", null, "Size"), pv.size),
      h("div", null, h("span", null, "Fee"), pv.fee),
      h("div", null, h("span", null, "Fill price (engine price, ", unitFill, ")"), pv.px),
      h("div", null, h("span", null, "Liquidation price (", unitLiq, ")"), pv.liq),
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
    mktName.textContent = m ? str(m.symbol) || shortAddr(str(m.mint)) : ""; const tag = marketTag(m); if (tag) mktName.append(tag);
    extNote.hidden = !m || (m.external !== true && m.hyperliquid !== true); extNote.textContent = marketNote(m);
    const ul = unitLabel(decOf(m));
    for (const e of [unitL, unitSl, unitTp, unitFill, unitLiq]) e.textContent = ul;
    limPx.placeholder = ul; slIn.setAttribute("aria-label", `Stop-loss price (${ul})`); tpIn.setAttribute("aria-label", `Take-profit price (${ul})`); limPx.setAttribute("aria-label", `Limit price (${ul})`);
    openB.className = side === "long" ? "long" : "short";
    mktB.setAttribute("aria-pressed", String(orderType === "market")); limB.setAttribute("aria-pressed", String(orderType === "limit"));
    limWrap.hidden = orderType !== "limit"; slip.disabled = orderType === "limit";
    const pos = mySide();
    openB.textContent = orderType === "limit" ? `Place limit paper ${side}` : `${pos ? "Increase" : "Open"} paper ${side}`;
    closeB.hidden = !pos; closeB.textContent = `Close paper ${side}`;
    if (!m) { for (const e of Object.values(pv)) e.textContent = "–"; roomNote.textContent = ""; capNote.hidden = true; mktNote.textContent = marketMint ? "Loading the paper market…" : "Pick a market."; openB.disabled = true; return; }
    const tier = Number(m.tier ?? 0), maxL = marketMaxLeverage(m);
    lev.max = String(maxL); if (Number(lev.value) > maxL) lev.value = String(maxL);
    levMax.textContent = `${m.hyperliquid === true ? "Hyperliquid" : `Tier ${tier}`} max ${maxL}x · fee ${bpsPct(tierFeeBps(tier))}`;
    levV.textContent = `${Number(lev.value).toFixed(1)}x`;
    const dec = decOf(m);
    const limitQ = orderType === "limit" ? parsePriceInput(limPx.value, dec) : null;
    const marketFill = BigInt(str(side === "long" ? m.fillQ64?.openLong : m.fillQ64?.openShort) || "0");
    const fill = orderType === "limit" ? limitQ ?? 0n : marketFill; // a limit order is previewed at its limit price
    const c = parseUsdc(col.value);
    const p = previewOpen({ side, tier, collateral: c ?? 0n, leverageX100: Math.round(Number(lev.value) * 100), fillQ64: fill, maxLeverage: maxL });
    const tg = triggerState(m, dec, limitQ);
    slPct.textContent = tg.slText; tpPct.textContent = tg.tpText;
    trigNote.textContent = tg.problem; trigNote.className = tg.problem ? "err" : "muted";
    pv.px.textContent = fill > 0n ? fmtPrice(q64ToSolPerToken(fill, dec), dec) : "–";
    pv.size.textContent = p.ok ? `${fmtUsd(usdcToString(p.sizeUsd))} USDC` : "–";
    pv.fee.textContent = p.ok ? `${fmtUsd(usdcToString(p.fee))} USDC` : "–";
    pv.liq.textContent = p.ok && p.liquidationQ64 !== null ? `${fmtPrice(q64ToSolPerToken(p.liquidationQ64, dec), dec)} (${fmtPct(p.liquidationDistancePct, 1)} away)` : "–";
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
    openB.disabled = busy || !p.ok || !m.tradable || (c ?? 0n) <= 0n || over || !!tg.problem || (orderType === "limit" && limitQ === null);
    openB.title = over ? roomText(room) : "";
    closeB.disabled = busy;
    if (!p.ok && p.reason && (c ?? 0n) > 0n) setMsgIfIdle(p.reason);
  }
  /** The ticket's stop-loss / take-profit inputs: parsed levels, "% from entry" text, and the first problem against the mark (and the limit price). */
  function triggerState(m: Json, dec: PriceUnit, limitQ: bigint | null) {
    const sl = parsePriceInput(slIn.value, dec), tp = parsePriceInput(tpIn.value, dec);
    const mark = BigInt(str(m.markQ64) || "0"), entry = orderType === "limit" ? limitQ : BigInt(str(side === "long" ? m.fillQ64?.openLong : m.fillQ64?.openShort) || "0");
    const refs = [mark, ...(orderType === "limit" && limitQ ? [limitQ] : [])].filter((x) => x > 0n);
    const sd = side === "long" ? 0 : 1;
    let problem = "";
    if (slIn.value.trim() && sl === null) problem = "Stop-loss is not a valid price.";
    else if (tpIn.value.trim() && tp === null) problem = "Take-profit is not a valid price.";
    else if (sl !== null && triggerProblem(sd, "sl", sl, refs)) problem = `Stop-loss ${triggerProblem(sd, "sl", sl, refs)}.`;
    else if (tp !== null && triggerProblem(sd, "tp", tp, refs)) problem = `Take-profit ${triggerProblem(sd, "tp", tp, refs)}.`;
    return { sl, tp, problem, slText: sl !== null && entry ? fmtPctFrom(sl, entry) && `(${fmtPctFrom(sl, entry)} from entry)` : "", tpText: tp !== null && entry ? fmtPctFrom(tp, entry) && `(${fmtPctFrom(tp, entry)} from entry)` : "" };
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
      const limitMode = !closing && orderType === "limit";
      const limitQ = limitMode ? parsePriceInput(limPx.value, decOf(m)) : null;
      if (limitMode && limitQ === null) throw new Error(`Enter a limit price (${unitLabel(decOf(m))}).`);
      const body: Record<string, unknown> = limitMode
        ? { mint, side, action: pos ? "increase" : "open", type: "limit", limitPriceQ64: limitQ!.toString() }
        : { mint, side, action: closing ? "close" : pos ? "increase" : "open", referencePriceQ64: fill.toString(), slippageBps: slippageBps(slip.value) };
      if (!closing) {
        const c = parseUsdc(col.value);
        const p = previewOpen({ side, tier: Number(m.tier ?? 0), collateral: c ?? 0n, leverageX100: Math.round(Number(lev.value) * 100), fillQ64: limitMode ? limitQ! : fill, maxLeverage: marketMaxLeverage(m) });
        if (!c || !p.ok) throw new Error(p.reason ?? "Enter paper collateral.");
        body.collateral = usdcToString(c); body.size = usdcToString(p.sizeUsd);
        const tg = triggerState(m, decOf(m), limitQ);
        if (tg.problem) throw new Error(tg.problem);
        if (tg.sl !== null) body.stopLossQ64 = tg.sl.toString();
        if (tg.tp !== null) body.takeProfitQ64 = tg.tp.toString();
      }
      const r = await paperApi.order(body);
      if (r.status === "placed") { setMsg(`Limit order placed (paper): ${fmtUsd(r.order?.sizeUsd)} USDC ${side}. ${fmtUsd(r.order?.collateral)} USDC is reserved until it fills, you cancel it or it expires.`); slIn.value = ""; tpIn.value = ""; }
      else if (r.status === "rejected") setMsg(r.reason === "price_out_of_bounds" ? "The price moved outside your slippage limit. Nothing was taken; try again." : "This market is warming up. Nothing was taken.", true);
      else { if (!closing) { slIn.value = ""; tpIn.value = ""; } setMsg(closing ? `Closed (paper). Realised ${fmtSigned(r.realizedPnl)} USDC, fee ${fmtUsd(r.fee)}.` : `Filled (paper): ${fmtUsd(r.sizeUsd)} USDC ${side} at ${px(r.fillQ64, m)}${decOf(m) === "usd" ? " USD" : " SOL"}, fee ${fmtUsd(r.fee)}.${r.triggerNote ? ` (${str(r.triggerNote)})` : ""}`); }
    } catch (e) { setMsg(errMsg(e), true); }
    busy = false;
    await refresh();
  }

  // ---- positions panel ------------------------------------------------------------------------------------------
  const posCard = h("div", { id: "paperPos" });
  const posKey = (p: Json) => `${str(p.mint)}:${str(p.side)}`;
  /** One level cell: price, % from entry, and why it is retrying if the last attempt was refused. */
  const levelCell = (q: unknown, p: Json): (HTMLElement | string)[] => (q ? [px(q, p), h("span", { class: "muted" }, ` ${fmtPctFrom(str(q), str(p.entryQ64))}`)] : ["–"]);
  function triggerEditor(p: Json): HTMLElement {
    const key = posKey(p), dec = decOf(p);
    const st = editState.get(key) ?? { sl: p.stopLossQ64 ? String(dec === "usd" ? p.stopLossUsd : p.stopLossSol) : "", tp: p.takeProfitQ64 ? String(dec === "usd" ? p.takeProfitUsd : p.takeProfitSol) : "" };
    editState.set(key, st);
    const note = h("span", { class: "muted", role: "status" });
    const slI = h("input", { class: "num", inputmode: "decimal", placeholder: "stop-loss", "aria-label": `Stop-loss price (${unitLabel(dec)})`, value: st.sl, oninput: (e: Event) => { st.sl = (e.target as HTMLInputElement).value; hint(); } }) as HTMLInputElement;
    const tpI = h("input", { class: "num", inputmode: "decimal", placeholder: "take-profit", "aria-label": `Take-profit price (${unitLabel(dec)})`, value: st.tp, oninput: (e: Event) => { st.tp = (e.target as HTMLInputElement).value; hint(); } }) as HTMLInputElement;
    const sd = p.side === "long" ? 0 : 1, mark = BigInt(str(p.markQ64) || "0");
    function hint() {
      const sl = parsePriceInput(st.sl, dec), tp = parsePriceInput(st.tp, dec);
      const bad = st.sl.trim() && !sl ? "Stop-loss is not a valid price." : st.tp.trim() && !tp ? "Take-profit is not a valid price."
        : sl && triggerProblem(sd, "sl", sl, [mark]) ? `Stop-loss ${triggerProblem(sd, "sl", sl, [mark])}.` : tp && triggerProblem(sd, "tp", tp, [mark]) ? `Take-profit ${triggerProblem(sd, "tp", tp, [mark])}.` : "";
      note.className = bad ? "err" : "muted";
      note.textContent = bad || [sl ? `SL ${fmtPctFrom(sl, str(p.entryQ64))} from entry` : "", tp ? `TP ${fmtPctFrom(tp, str(p.entryQ64))} from entry` : ""].filter(Boolean).join(" · ");
    }
    const save = async () => {
      const sl = parsePriceInput(st.sl, dec), tp = parsePriceInput(st.tp, dec);
      try {
        await paperApi.setTriggers(str(p.mint), str(p.side), { stopLossQ64: sl === null ? null : sl.toString(), takeProfitQ64: tp === null ? null : tp.toString() });
        editState.delete(key); editingKey = null; setMsg("Stop-loss / take-profit saved (paper).");
      } catch (e) { note.className = "err"; note.textContent = errMsg(e); return; }
      await refresh();
    };
    hint();
    return h("div", { class: "two", style: "align-items:center;gap:6px;flex-wrap:wrap" }, slI, tpI, h("button", { class: "primary", onclick: () => void save() }, "Save"),
      h("button", { onclick: () => { editState.delete(key); editingKey = null; drawPositions(); } }, "Cancel"), note);
  }
  function posTable(list: Json[], withToken: boolean): HTMLElement {
    if (!list.length) return h("p", { class: "muted" }, "No open paper positions.");
    const headers = [withToken ? "Token" : "Side", "Size", "Collateral", "Entry", "PnL", "Liq.", "SL", "TP"];
    return h("div", { class: "scroll" }, h("table", null,
      h("thead", null, h("tr", null, ...headers.map((t, i) => h("th", { class: i ? "n" : "" }, t)), h("th"))),
      h("tbody", null, ...list.flatMap((p) => {
        const pnl = Number(p.unrealizedPnl), key = posKey(p);
        const refusal = p.triggerRefusal ? h("div", { class: "err", style: "font-size:12px" }, `SL/TP not filled: ${orderReasonWords(str(p.triggerRefusal.reason))}`) : null;
        const rows: HTMLElement[] = [h("tr", null,
          h("td", null, withToken ? `${str(p.symbol) || shortAddr(str(p.mint))} ` : "", withToken ? marketTag(p) : null, h("b", { class: p.side === "long" ? "up" : "down" }, `${str(p.side)} ${Number(p.leverage).toFixed(1)}x`), refusal),
          h("td", { class: "n" }, fmtUsd(p.sizeUsd)), h("td", { class: "n" }, fmtUsd(p.collateral)), h("td", { class: "n" }, px(p.entryQ64, p)),
          h("td", { class: `n ${cls(pnl)}` }, fmtSigned(p.unrealizedPnl)), h("td", { class: "n" }, p.liquidationQ64 ? px(p.liquidationQ64, p) : "–"),
          h("td", { class: "n" }, ...levelCell(p.stopLossQ64, p)), h("td", { class: "n" }, ...levelCell(p.takeProfitQ64, p)),
          h("td", null, h("button", { onclick: () => void closePos(p) }, "Close"), " ", h("button", { "aria-expanded": String(editingKey === key), onclick: () => { editingKey = editingKey === key ? null : key; drawPositions(); } }, "SL/TP"), " ", h("button", { onclick: () => openCard(positionCard(p)) }, "Share")))];
        if (editingKey === key) rows.push(h("tr", null, h("td", { colspan: "10" }, triggerEditor(p))));
        return rows;
      }))));
  }
  /** Open limit orders with their last refusal and a cancel button. */
  function ordersTable(): HTMLElement {
    if (!orders.length) return h("p", { class: "muted" }, "No open limit orders.");
    const now = Date.now() / 1000;
    return h("div", { class: "scroll" }, h("table", null,
      h("thead", null, h("tr", null, ...["Order", "Limit", "Size", "Collateral", "Expires", "Status"].map((t, i) => h("th", { class: i ? "n" : "" }, t)), h("th"))),
      h("tbody", null, ...orders.map((o) => h("tr", null,
        h("td", null, `${str(o.symbol) || shortAddr(str(o.mint))} `, marketTag(o), h("b", { class: o.side === "long" ? "up" : "down" }, str(o.side))),
        h("td", { class: "n" }, px(o.limitQ64, o)), h("td", { class: "n" }, fmtUsd(o.sizeUsd)), h("td", { class: "n" }, fmtUsd(o.collateral)),
        h("td", { class: "n" }, `in ${fmtDuration(Number(o.expiresTs) - now)}`), h("td", { class: "n" }, orderReasonWords(o.reason ? str(o.reason) : null)),
        h("td", null, h("button", { onclick: () => void cancelOrder(o) }, "Cancel")))))));
  }
  // ---- shareable PnL card (client-side canvas, nothing leaves the browser) ---------------------------------------
  const num = (v: unknown): number => Number(v);
  function positionCard(p: Json): PnlCardInput {
    const basis = num(p.basis), pnl = num(p.unrealizedPnl);
    return { symbol: str(p.symbol) || shortAddr(str(p.mint)), side: p.side === "short" ? "short" : "long", leverage: num(p.leverage), roiPct: basis > 0 ? (pnl / basis) * 100 : NaN, pnlUsd: pnl,
      entry: q64ToSolPerToken(str(p.entryQ64), decOf(p)), exit: q64ToSolPerToken(str(p.markQ64), decOf(p)), quote: p.quote === "usd" ? "usd" : "sol", status: "open", wallet: signer.address(), ts: Math.floor(Date.now() / 1000) };
  }
  function tradeCard(t: Json): PnlCardInput {
    const basis = num(t.basis), col = num(t.collateral), dec: PriceUnit = t.quote === "usd" ? "usd" : Number.isInteger(t.decimals) ? Number(t.decimals) : 6;
    return { symbol: str(t.symbol) || shortAddr(str(t.mint)), side: t.side === "short" ? "short" : "long", leverage: col > 0 ? num(t.sizeUsd) / col : NaN, roiPct: basis > 0 ? (num(t.pnl) / basis) * 100 : NaN, pnlUsd: num(t.pnl),
      entry: t.entryQ64 ? q64ToSolPerToken(str(t.entryQ64), dec) : null, exit: q64ToSolPerToken(str(t.fillQ64), dec), quote: t.quote === "usd" ? "usd" : "sol", status: "closed", wallet: signer.address(), ts: num(t.ts) };
  }
  function closedTable(): HTMLElement {
    if (!closedTrades.length) return h("p", { class: "muted" }, "No closed paper trades yet.");
    return table(["Closed", "Token", "Result", "ROI", ""], closedTrades.map((t) => {
      const basis = num(t.basis);
      return [fmtAgo(num(t.ts)), `${str(t.symbol) || shortAddr(str(t.mint))} ${str(t.side)}${t.kind === "liquidation" ? " (liquidated)" : t.kind === "adl" ? " (ADL)" : ""}${t.trigger ? ` · ${str(t.trigger)}` : ""}`,
        h("b", { class: cls(t.pnl) }, `${fmtSigned(t.pnl)} USDC`), basis > 0 ? fmtPct((num(t.pnl) / basis) * 100, 1) : "–", h("button", { onclick: () => openCard(tradeCard(t)) }, "Share")];
    }), 2);
  }
  const fmtAgo = (ts: number): string => `${fmtDuration(Math.max(0, Date.now() / 1000 - ts))} ago`;
  /** A modal with the card on a 1200x630 canvas: download, copy (where the browser allows it) and a share-to-X link whose text we generate. */
  function openCard(base: PnlCardInput) {
    const opener = document.activeElement as HTMLElement | null;
    const input: PnlCardInput = { ...base };
    const canvas = document.createElement("canvas");
    canvas.setAttribute("role", "img"); canvas.setAttribute("aria-label", "Paper trade PnL card preview");
    canvas.style.cssText = "width:100%;max-width:600px;height:auto;border-radius:12px;display:block";
    const nameIn = h("input", { class: "num", placeholder: "Name on the card (optional)", maxlength: "24", "aria-label": "Name on the card", oninput: () => redraw() }) as HTMLInputElement;
    const note = h("p", { class: "muted", role: "status", style: "margin:6px 0 0" });
    const xLink = h("a", { class: "btn", target: "_blank", rel: "noopener noreferrer" }, "Share on X");
    const toBlob = () => new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), "image/png"));
    function redraw() {
      input.name = nameIn.value;
      if (!drawPnlCard(canvas as unknown as CardCanvas, input)) { note.textContent = "This browser cannot draw the card."; return; }
      xLink.setAttribute("href", xIntentUrl(input));
    }
    const dl = h("button", { class: "primary", onclick: async () => {
      const b = await toBlob();
      if (!b) { note.textContent = "Could not make the image."; return; }
      const url = URL.createObjectURL(b);
      const a = h("a", { href: url, download: cardFileName(input) });
      document.body.append(a); (a as HTMLAnchorElement).click(); a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      note.textContent = "Downloaded.";
    } }, "Download PNG");
    const canCopy = typeof navigator !== "undefined" && !!navigator.clipboard && typeof navigator.clipboard.write === "function" && typeof ClipboardItem !== "undefined";
    const copy = canCopy ? h("button", { onclick: async () => {
      const b = await toBlob();
      if (!b) { note.textContent = "Could not make the image."; return; }
      try { await navigator.clipboard.write([new ClipboardItem({ "image/png": b })]); note.textContent = "Image copied."; } catch { note.textContent = "Your browser blocked copying the image; use Download."; }
    } }, "Copy image") : null;
    const close = () => { window.removeEventListener("keydown", onKey); overlay.remove(); opener?.focus?.(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    const closeB = h("button", { onclick: close }, "Close");
    const overlay = h("div", { role: "dialog", "aria-modal": "true", "aria-label": "Share your paper PnL card", style: "position:fixed;inset:0;z-index:1000;background:#000a;display:flex;align-items:center;justify-content:center;padding:12px;overflow:auto",
      onclick: (e: MouseEvent) => { if (e.target === overlay) close(); } },
      h("div", { class: "card", style: "max-width:640px;width:100%" }, h("div", { class: "phead" }, h("h3", null, "Share your PnL card"), paperBadge()), canvas,
        h("div", { style: "margin:10px 0 0" }, nameIn), h("div", { class: "two", style: "margin-top:8px;gap:6px;flex-wrap:wrap" }, dl, copy, xLink, closeB), note,
        h("p", { class: "note" }, "The card is drawn in your browser and says it is a simulated paper trade. Nothing is uploaded; the X link opens a post with text we wrote, and you choose whether to attach the image.")));
    document.body.append(overlay);
    window.addEventListener("keydown", onKey);
    redraw();
    closeB.focus();
  }
  async function cancelOrder(o: Json) {
    try { await paperApi.cancelOrder(Number(o.id)); setMsg("Limit order cancelled; the collateral is back in your paper cash."); } catch (e) { setMsg(errMsg(e), true); }
    await refresh();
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
      h("h4", null, "Selected token"), posTable(here, false), h("h4", null, `All paper positions (${all.length})`), posTable(all, true),
      h("h4", null, `Open limit orders (${orders.length})`), ordersTable(),
      h("h4", null, "Recent closed trades"), closedTable());
  }

  // ---- data loop ------------------------------------------------------------------------------------------------
  async function refresh() {
    if (!signedIn(signer)) { account = null; orders = []; closedTrades = []; market = null; drawTicket(); drawPositions(); return; }
    try {
      account = await paperApi.account();
      orders = asArr((await paperApi.orders().catch(() => ({ orders: [] }))).orders);
      closedTrades = asArr((await paperApi.trades(40).catch(() => ({ trades: [] }))).trades).filter((t) => t.kind === "close" || t.kind === "reduce" || t.kind === "liquidation" || t.kind === "adl").slice(0, 10);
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
  let lbMetric = "pnl", lbSeason = "current";
  async function tabView(box: HTMLElement, live: () => boolean, again: () => void) {
    box.append(h("div", { class: "sh" }, h("h2", null, "Paper"), paperBadge()),
      h("p", { class: "warn" }, "Paper trading only. No deposits, no prizes."));
    if (!gate(box, signer, again)) return;
    const out = h("p", { class: "muted", role: "status" });
    const act = (f: () => Promise<unknown>, ok: string) => async () => { try { await f(); out.className = "muted"; out.textContent = ok; } catch (e) { out.className = "err"; out.textContent = errMsg(e); } if (live()) { clear(box); again(); } };
    const [lp, stats, board, acc, seasons] = await Promise.all([paperApi.lp(), paperApi.stats(), paperApi.leaderboard(lbMetric, lbSeason).catch(() => paperApi.leaderboard(lbMetric, "all")), paperApi.account(), paperApi.seasons().catch(() => ({}) as Json)]);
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
    const seg = (opts: string[], cur: string, set: (s: string) => void, labels: Record<string, string> = {}) => h("div", { class: "seg3", style: `grid-template-columns:repeat(${opts.length},1fr)` }, ...opts.map((o) => h("button", { "aria-pressed": String(o === cur), onclick: () => { set(o); clear(box); again(); } }, labels[o] ?? o)));
    // Season switcher: the current season, the last few finished ones, and all time. The countdown ticks while the tab is shown.
    const past = asArr(seasons.past).slice(0, 3), curS: Json | null = seasons.current ?? null;
    const seasonOpts = ["current", ...past.map((s) => String(s.index)), "all"];
    const seasonLabels: Record<string, string> = { current: curS ? `Season ${curS.index}` : "Current", all: "All time", ...Object.fromEntries(past.map((s) => [String(s.index), `Season ${s.index}`])) };
    if (!seasonOpts.includes(lbSeason)) lbSeason = "current";
    const countdown = h("p", { class: "muted", style: "margin:6px 0", role: "timer" });
    const endTs = Number(board.endTs ?? 0), startTs = Number(board.startTs ?? seasons.upcoming?.startTs ?? 0);
    const paintCountdown = () => {
      const now = Date.now() / 1000;
      countdown.textContent = board.season === "all" ? "All time: every closed paper trade counts."
        : board.upcoming || (board.season === "current" && !curS) ? `The first season starts in ${fmtDuration(startTs - now)}.`
        : board.current && endTs > now ? `Season ${board.season} ends in ${fmtDuration(endTs - now)}. Accounts are not reset; seasons only scope this board.`
        : board.season !== undefined ? `Season ${board.season} has ended (trades closed ${new Date(Number(board.startTs) * 1000).toISOString().slice(0, 10)} to ${new Date((endTs - 1) * 1000).toISOString().slice(0, 10)}).` : "";
    };
    paintCountdown();
    const cdTimer = window.setInterval(() => { if (!live() || !countdown.isConnected) window.clearInterval(cdTimer); else paintCountdown(); }, 1000);
    const rows = asArr(board.leaders);
    const lbRow = (r: Json, i: number | string) => [String(i), str(r.displayName) || shortAddr(str(r.wallet)), h("b", { class: cls(r.pnl) }, fmtSigned(r.pnl)), bpsPct(r.roiBps), fmtPct(Number(r.winRate) * 100, 0), String(r.trades)];
    box.append(h("div", { class: "card" }, h("div", { class: "phead" }, h("h3", null, "Paper leaderboard"), paperBadge()),
      seg(["pnl", "roi", "winrate"], lbMetric, (s) => { lbMetric = s; }), seg(seasonOpts, lbSeason, (s) => { lbSeason = s; }, seasonLabels), countdown,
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
