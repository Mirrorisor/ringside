import { clear, h as hh, shortAddr } from "../social/dom";
import { signIn, signedIn, type Signer } from "../social/auth";
import { PaperApiError, paperApi } from "./api";
import {
  accountValueView, bpsPct, exceedsRoom, fmtDuration, fmtPct, fmtPctFrom, fmtSigned, fmtPrice, fmtUsd, levelFromPct, orderReasonWords, parsePriceInput, parseUsdc, previewOpen, riskBadge, fundingLine, adlNote, voidNote, q64ToSolPerToken, refusalWords, roomText, slippageBps, tierFeeBps, tierMaxLeverage, unitLabel, usdcToString, type PriceUnit,
} from "../../src/paper/view";
import { triggerProblem } from "../../src/paper/triggers";
import { parseMintInput } from "../../src/paper/mintparse";
import { INVITE_LEAD, inviteIntentUrl } from "../../src/growth/refcode";
import { aggregate, parseCandles, BUCKET_MS, type Bar } from "./chartdata";
import { createChartView } from "./chartview";
import { NETWORK_LABEL, PAPER_FOOTER, VAULT_RISK, friendlyError, leverageSummary, pickFeatured } from "./help";
import { featuredCard, glossaryCard, onboardingCard, skeletonRows, tip, withTip } from "./helpui";
import type { FeedSource } from "./tvdatafeed";
import { cardFileName, drawPnlCard, xIntentUrl, type CardCanvas, type PnlCardInput } from "../../src/paper/pnlcard";

type Kid = Node | string | number | null | undefined | false;
const h = (tag: string, attrs?: Parameters<typeof hh>[1], ...kids: Kid[]) => hh(tag, attrs ?? null, ...kids);
// PAPER perps screens. Everything is built with the dom.ts `h` helper (text nodes only), so server strings (token names, display names) can never inject markup.
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const errMsg = (e: unknown) => (e instanceof PaperApiError ? (e.code === "leverage" ? "Above this market's maximum leverage. Lower the leverage and try again." : refusalWords(e.code) ?? e.message) : friendlyError(e));
const asArr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const cls = (s: string | number) => (Number(s) > 0 ? "up" : Number(s) < 0 ? "down" : "");
const mono = (t: string | number, c = "") => h("span", { class: `mono ${c}`.trim() }, t);

/** The PAPER label: a compact pill. The long wording is hidden on phones (the header pill is always visible there). */
export const BADGE_TEXT = "PAPER — simulated, no real money";
export const paperBadge = () => h("span", { class: "pbadge", title: `${NETWORK_LABEL}. No deposits, no prizes.` }, h("span", null, "PAPER"), h("span", { class: "pb-l" }, "\u00a0— simulated, no real money"));

// ---- small SVG icons (built with createElementNS; no innerHTML) --------------------------------------------------------
const ICONS = {
  trade: "M3 17l6-6 4 4 8-8M15 7h6v6", positions: "M12 3l9 5-9 5-9-5 9-5zM3 13l9 5 9-5", leaders: "M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4zM7 6H4v2a3 3 0 0 0 3 3M17 6h3v2a3 3 0 0 1-3 3",
  trophy: "M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4zM7 6H4v2a3 3 0 0 0 3 3M17 6h3v2a3 3 0 0 1-3 3", next: "M9 5l7 7-7 7", user: "M17 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM21 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8", copy: "M9 9h11v11H9zM5 15V4h11", share: "M12 3v12M7 8l5-5 5 5M5 14v6h14v-6",
  vault: "M3 20h18M5 10v10M19 10v10M9 14v6M15 14v6M12 3l9 5H3l9-5z", back: "M15 5l-7 7 7 7", close: "M6 6l12 12M18 6L6 18", chev: "M6 9l6 6 6-6", search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5",
} as const;
export function icon(name: keyof typeof ICONS, size = 22): SVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", width: String(size), height: String(size), fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false" })) s.setAttribute(k, v);
  const p = document.createElementNS(ns, "path"); p.setAttribute("d", ICONS[name]); s.append(p);
  return s;
}
/** A generated token avatar: a colour from the symbol and its first letters. (Markets carry no image metadata.) */
export function tokenAvatar(symbol: string, size = 40, imageUrl?: unknown): HTMLElement {
  let hash = 0; for (const c of symbol) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  const hue = hash % 360;
  const av = h("span", { class: "tav", "aria-hidden": "true", style: `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.38)}px;background:hsl(${hue} 55% 22%);color:hsl(${hue} 95% 82%);border-color:hsl(${hue} 55% 34%)` }, (symbol.replace(/[^A-Za-z0-9]/g, "").slice(0, 2) || "?").toUpperCase());
  const src = httpsOnly(imageUrl);
  if (src) { // the token's logo, round, over the letters; if it does not load the letters stay (the URL is only ever an <img src>)
    const img = h("img", { class: "tav-img", alt: "", width: size, height: size, referrerpolicy: "no-referrer", loading: "lazy", decoding: "async" }) as HTMLImageElement;
    img.addEventListener("error", () => img.remove());
    img.src = src;
    av.append(img);
  }
  return av;
}
/** An https URL as the browser writes it, or null (anything else is never put in an href or src). */
function httpsOnly(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 300) return null;
  try { const u = new URL(v); return u.protocol === "https:" && !u.username && !u.password ? u.href : null; } catch { return null; }
}

export const venueName = (v: unknown): string => (v === "pumpswap" ? "PumpSwap" : v === "raydium-cpswap" ? "Raydium CP-Swap" : v === "raydium-amm" ? "Raydium AMM" : v === "meteora-damm2" ? "Meteora DAMM v2" : v === "meteora-dlmm" ? "Meteora DLMM" : str(v));
/** Small tag for an external market ("external · PumpSwap"); null for a Ringside launch. */
export const externalTag = (m: Json | null | undefined): HTMLElement | null => (m?.external === true ? h("span", { class: "pbadge tag2", title: "A real pool's price, not a Ringside launch" }, `external · ${venueName(m.venue)}`) : null);
/** The sentence the ticket shows for an external market. */
export const externalNote = (m: Json | null | undefined): string => (m?.external === true ? `Simulated on a real ${venueName(m.venue)} pool's price; not a Ringside launch.` : "");
/** Tag for a Hyperliquid market. */
export const hlTag = (m: Json | null | undefined): HTMLElement | null => (m?.hyperliquid === true ? h("span", { class: "pbadge tag2", title: "Hyperliquid's price, not a Ringside launch" }, "Hyperliquid") : null);
/** The tag for an external pool market or a Hyperliquid market; null for a Ringside launch. */
/** A small "Volatile" tag on a market whose volatility overlay is on (risk level 1 or more); the position and order cards do not carry a `risk`, so they get none. */
export const riskTag = (m: Json | null | undefined): HTMLElement | null => { const b = riskBadge(m?.risk as never); return b ? h("span", { class: `pbadge tag2 vtag vr${b.level}`, title: b.text }, str((m?.risk as Json).label)) : null; };
export const marketTag = (m: Json | null | undefined): HTMLElement | null => hlTag(m) ?? externalTag(m);
/** The sentence the ticket shows for a market that is not a Ringside launch. */
export const marketNote = (m: Json | null | undefined): string => (m?.hyperliquid === true ? "Simulated on Hyperliquid's price; not a Ringside launch." : externalNote(m));
/** The unit of a market's / position's / order's Q64 prices: "usd" (USD per coin, Hyperliquid) or the token's decimals (SOL per token). Anything unrecognised reads as a 6-decimal SOL price. */
const decOf = (m: Json | null | undefined): PriceUnit => (m?.quote === "usd" ? "usd" : m?.external === true && Number.isInteger(m.decimals) ? Number(m.decimals) : 6);
/** The market's max leverage as the server computed it (the tier's, lowered to Hyperliquid's own limit where that is lower). */
const marketMaxLeverage = (m: Json): number => { const v = Number(m.limits?.maxLeverage); return Number.isFinite(v) && v >= 1 ? v : tierMaxLeverage(Number(m.tier ?? 0)); };
/** A price in the unit of `m`, ready to show. */
const px = (q: unknown, m: Json | null | undefined): string => fmtPrice(q64ToSolPerToken(str(q), decOf(m)), decOf(m));
/** A headline price: "$65,000.00" for a USD market, "0.0004123 SOL" for a token priced in SOL. */
const headPx = (q: unknown, m: Json | null | undefined): string => { const t = px(q, m); return t === "–" ? t : decOf(m) === "usd" ? `$${t}` : `${t} SOL`; };
const symOf = (m: Json | null | undefined): string => (m ? str(m.symbol) || shortAddr(str(m.mint)) : "");
const pctText = (v: number, d = 2): string => (Number.isFinite(v) ? `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(d)}%` : "–");

// ---- chart data: the server keeps the candles (1-minute for 24 h, 15-minute for 7 d); the page only draws them ----
export interface Sample { t: number; v: number }
const TFS = [["5m", "5m", 300_000], ["1h", "1h", 3_600_000], ["6h", "6h", 21_600_000], ["24h", "24h", 86_400_000], ["7d", "7d", 604_800_000]] as const;
type Tf = (typeof TFS)[number][0];
const tfMs = (tf: Tf): number => TFS.find((x) => x[0] === tf)![2];
/** The closes of the server's candles `[tMs, o, h, l, c]` as chart points, in the market's price unit. */
function candlePts(cs: unknown, m: Json | null | undefined): Sample[] {
  const out: Sample[] = [];
  if (!Array.isArray(cs)) return out;
  for (const c of cs) {
    if (!Array.isArray(c) || c.length < 5) continue;
    const t = Number(c[0]), v = q64ToSolPerToken(str(c[4]), decOf(m));
    if (Number.isFinite(t) && v > 0) out.push({ t, v });
  }
  return out;
}
/** Percent change across the points (first to last); NaN with fewer than two. */
const changeOf = (a: Sample[]): number => (a.length >= 2 && a[0].v > 0 ? ((a[a.length - 1].v / a[0].v) - 1) * 100 : NaN);
/** A server fraction string ("0.012345") as a percent number; NaN when null. */
const fracPct = (v: unknown): number => (typeof v === "string" && v !== "" ? Number(v) * 100 : NaN);
const chgText = (v: number): string => (Number.isFinite(v) ? `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}%` : "—");
const chgClass = (v: number): string => (Number.isFinite(v) && Math.abs(v) >= 0.005 ? (v > 0 ? "up" : "down") : "");
/** A compact dollar figure: $1.2M, $340K, $12. "—" when unknown. */
const money = (v: unknown): string => { const n = typeof v === "number" ? v : NaN; return !Number.isFinite(n) ? "—" : n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`; };
const sinceText = (t: number, spanMs: number): string => { const d = new Date(t); return spanMs > 86_400_000 ? d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" }); };

/** Line + area chart on a canvas (no chart library). Green when the window is up, red when down. */
export function drawChart(cv: HTMLCanvasElement, pts: Sample[]) {
  const w = cv.clientWidth, ht = cv.clientHeight;
  if (!w || !ht) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  cv.width = Math.round(w * dpr); cv.height = Math.round(ht * dpr);
  const g = cv.getContext("2d");
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, ht);
  if (pts.length < 2) return;
  const vs = pts.map((p) => p.v); let lo = Math.min(...vs), hi = Math.max(...vs);
  if (hi - lo < hi * 1e-6) { lo -= hi * 0.002; hi += hi * 0.002; }
  const padT = 14, padB = 14, t0 = pts[0].t, t1 = pts[pts.length - 1].t, span = Math.max(1, t1 - t0);
  const X = (t: number) => ((t - t0) / span) * (w - 8) + 2, Y = (v: number) => padT + (1 - (v - lo) / (hi - lo)) * (ht - padT - padB);
  const up = pts[pts.length - 1].v >= pts[0].v, col = up ? "57,255,136" : "255,77,109";
  g.strokeStyle = "rgba(255,255,255,.07)"; g.lineWidth = 1; g.setLineDash([3, 5]);
  g.beginPath(); g.moveTo(0, Y(pts[0].v)); g.lineTo(w, Y(pts[0].v)); g.stroke(); g.setLineDash([]);
  const grad = g.createLinearGradient(0, 0, 0, ht); grad.addColorStop(0, `rgba(${col},.28)`); grad.addColorStop(1, `rgba(${col},0)`);
  g.beginPath(); pts.forEach((p, i) => (i ? g.lineTo(X(p.t), Y(p.v)) : g.moveTo(X(p.t), Y(p.v))));
  g.lineTo(X(t1), ht); g.lineTo(X(t0), ht); g.closePath(); g.fillStyle = grad; g.fill();
  g.beginPath(); pts.forEach((p, i) => (i ? g.lineTo(X(p.t), Y(p.v)) : g.moveTo(X(p.t), Y(p.v))));
  g.strokeStyle = `rgb(${col})`; g.lineWidth = 2; g.lineJoin = "round"; g.stroke();
  const lx = X(t1), ly = Y(pts[pts.length - 1].v);
  g.beginPath(); g.arc(lx, ly, 6, 0, Math.PI * 2); g.fillStyle = `rgba(${col},.25)`; g.fill();
  g.beginPath(); g.arc(lx, ly, 3, 0, Math.PI * 2); g.fillStyle = `rgb(${col})`; g.fill();
}

export interface PaperDeps { signer: Signer; getMint: () => string | null; onChange?: () => void; /** Opens the wallet connect flow (the signed-out ticket button). */ onConnect?: () => void; /** Called when the screen changes between the market list (true) and a market (false). */ onScreen?: (home: boolean) => void }

/** Sign-in prompt for the paper screens (reuses the social session; a free signature, no transaction). */
function gate(box: HTMLElement, signer: Signer, again: () => void): boolean {
  if (signedIn(signer)) return true;
  const out = h("p", { class: "err", role: "alert" });
  const btn = h("button", { class: "primary", style: "width:100%", onclick: async () => {
    (btn as HTMLButtonElement).disabled = true; out.textContent = "";
    try { await signIn(signer); again(); } catch (e) { out.textContent = errMsg(e); (btn as HTMLButtonElement).disabled = false; }
  } }, `Sign in as ${shortAddr(signer.address())}`);
  box.append(h("div", { class: "gate pt-card" }, h("h3", null, "Sign in to start paper trading"), h("p", { class: "muted" }, "It is one free signature from your wallet. No transaction is sent and nothing real is at stake."), btn, out));
  return false;
}

const kv = (rows: [string, string | HTMLElement][]) => h("div", { class: "rows" }, ...rows.map(([k, v]) => h("div", null, h("span", null, k), h("span", { class: "mono" }, v))));

/** The paper ticket, the positions panel and the account strip, plus the leaderboard / vault screens. */
export function createPaperUi(deps: PaperDeps) {
  const { signer } = deps;
  let account: Json | null = null;
  let market: Json | null = null;
  let marketMint: string | null = null;
  /** The market row last tapped, shown in the header while the full market loads. */
  let hint: Json | null = null;
  /** A market picked from the list (a Ringside launch, an external pool or a Hyperliquid coin); cleared when the main token selection changes. */
  let picked: string | null = null;
  let lastMain: string | null = deps.getMint();
  const currentMint = (): string | null => picked ?? deps.getMint();
  let side: "long" | "short" = "long";
  let orderType: "market" | "limit" = "market";
  let tf: Tf = "24h";
  /** The candles last loaded for the chart: which market, which range, when. */
  let chart: { mint: string; tf: Tf; at: number; candles: unknown } | null = null;
  /** The caller's open limit orders. */
  let orders: Json[] = [];
  let closedTrades: Json[] = [];
  let busy = false;
  let timer: number | undefined, mTimer: number | undefined;
  let visible = false;
  let lastPx = new Map<string, number>();

  // ---- toast ----------------------------------------------------------------------------------------------------
  let toastEl: HTMLElement | null = null, toastTimer: number | undefined;
  function toast(text: string, bad = false) {
    toastEl?.remove(); window.clearTimeout(toastTimer);
    toastEl = h("div", { class: `toast${bad ? " bad" : ""}`, role: bad ? "alert" : "status", "data-toast": "" }, text);
    document.body.append(toastEl);
    toastTimer = window.setTimeout(() => { toastEl?.remove(); toastEl = null; }, 4_000);
  }

  // ---- ticket ---------------------------------------------------------------------------------------------------
  const ticket = h("div", { id: "paperTicket", hidden: true });
  const msg = h("p", { class: "muted msg", role: "status" });
  const setMsg = (t: string, bad = false) => { msg.textContent = t; msg.className = bad ? "err msg" : "muted msg"; };
  /** Outcome of an action. Successes also pop a toast; failures from outside the ticket (positions tab) do too, since the inline text is not on screen there. */
  const notify = (t: string, bad = false, fromTicket = false) => { setMsg(t, bad); if (!bad || !fromTicket) toast(t, bad); };
  const gateBox = h("div");
  const form = h("div", { hidden: true });

  // market header + chart
  const mhAv = h("span", { class: "mh-av" }), mhSym = h("span", { class: "mh-symt" }), mhTags = h("span", { class: "mh-tags" });
  const mhPrice = h("div", { class: "mh-price mono", id: "pPrice" }, "–"), mhChg = h("span", { class: "chg mono", id: "pChg" }, "—"), mhChgK = h("span", { class: "k" }, "");
  const backB = h("button", { class: "iconbtn", "aria-label": "Back to the market list", onclick: () => goHome() }, icon("back"));
  const marketBtn = h("button", { id: "pMarketBtn", class: "mh-sym", "aria-haspopup": "dialog", "aria-label": "Switch market", onclick: () => openSheet() },
    mhAv, h("span", { class: "mh-col" }, h("span", { class: "mh-line" }, mhSym, icon("chev", 18)), mhTags));
  const marketHead = h("div", { class: "pt-card mh" }, h("div", { class: "mh-top" }, backB, marketBtn),
    h("div", { class: "mh-px" }, mhPrice, h("div", { class: "mh-chg" }, mhChg, mhChgK)),
    h("div", { class: "muted small mh-help", "aria-label": "How prices work" }, withTip("Mark price", "mark"), withTip("Spot", "spot"), withTip("Worse-of fill", "fill"), withTip("TWAP ±15%", "twap")));
  const chartNote = h("p", { class: "chart-note muted" }, "Loading price history…");
  const chartHL = h("div", { class: "chart-hl mono" }), chartSince = h("div", { class: "chart-since muted", id: "pSince" });
  const tfBtns = TFS.map(([id, label]) => h("button", { class: "chip sm", "aria-pressed": String(id === tf), "data-tf": id, onclick: () => { tf = id; drawChartNow(); drawHeader(); void pollMarket(true); } }, label));
  const chartCard = h("div", { class: "pt-card chart" });
  // What the chart shows: a Solana market's price in USD (SOL price x the server's SOL/USD), a Hyperliquid market's in USD as it is.
  const usdPerSol = (m: Json | null | undefined): number => { const v = Number(m?.solUsdPx); return Number.isFinite(v) && v > 0 ? v : 0; };
  const chartScale = (m: Json | null | undefined): number => (decOf(m) === "usd" ? 1 : usdPerSol(m) || 1);
  const chartUnit = (m: Json | null | undefined): PriceUnit => (decOf(m) === "usd" || usdPerSol(m) > 0 ? "usd" : decOf(m));
  const toChart = (m: Json | null | undefined) => (q: string) => q64ToSolPerToken(q, decOf(m)) * chartScale(m);
  /** Candles of one base resolution for the Advanced Charts datafeed, re-read at most every 30 s. */
  const feedCache = new Map<string, { at: number; bars: Promise<Bar[]> }>();
  const feedSrc: FeedSource = {
    describe: (t) => { const m = t === marketMint ? (market ?? hint) : null; if (!m) return null; return { name: symOf(m), description: str(m.name) || symOf(m), price: q64ToSolPerToken(str(m.markQ64), decOf(m)) * chartScale(m) }; },
    search: () => [],
    candles: (t, base) => {
      const k = `${t}|${base}`, c = feedCache.get(k);
      if (c && Date.now() - c.at < 30_000) return c.bars;
      const bars = paperApi.market(t, base === 1 ? "24h" : "7d").then((m) => parseCandles(m.candles, toChart(m)));
      bars.catch(() => feedCache.delete(k));
      feedCache.set(k, { at: Date.now(), bars });
      return bars;
    },
  };
  const view = createChartView({ h, card: chartCard, feed: feedSrc, drawFallback: (cv, bars) => drawChart(cv, bars.map((b) => ({ t: b.time, v: b.close }))) });
  chartCard.append(h("div", { class: "chart-box" }, view.box, chartNote), h("div", { class: "chart-foot" }, h("div", { class: "chart-meta" }, chartHL, chartSince),
    h("div", { class: "chart-bar" }, view.controls, h("div", { class: "chips tight tfs", role: "group", "aria-label": "Chart range" }, ...tfBtns))));
  let chartBars: Bar[] = [], chartKey = "";
  function drawChartNow() {
    for (const b of tfBtns) b.setAttribute("aria-pressed", String(b.getAttribute("data-tf") === tf));
    const mint = marketMint, m = market ?? hint, have = !!chart && chart.mint === mint && chart.tf === tf && !!mint;
    const k = chartScale(market ?? hint), shown = chartUnit(market ?? hint), bucket = BUCKET_MS[tf];
    let liveOk = false;
    if (!have) { chartBars = []; chartKey = ""; view.clear(); }
    else {
      // a young history is reloaded as it grows; an older one only follows the live price (so the user's zoom and scroll stay)
      const n = Array.isArray(chart!.candles) ? chart!.candles.length : 0, key = `${mint}|${tf}|${k}|${n < 20 ? chart!.at : 0}`;
      if (key !== chartKey) { chartKey = key; chartBars = aggregate(parseCandles(chart!.candles, toChart(m)), bucket); view.setData(key, mint!, chartBars.slice(), bucket); }
      liveOk = !!market?.markQ64 && toChart(market)(str(market.markQ64)) > 0;
      if (liveOk) view.live(mint!, toChart(market)(str(market!.markQ64)), Date.now());
    }
    view.redraw();
    const enough = chartBars.length >= 2 || (chartBars.length === 1 && liveOk); // the chart's last point is the live price
    chartNote.hidden = enough;
    chartNote.textContent = have ? "Price history is still building for this market." : "Loading price history…";
    chartSince.textContent = "";
    if (enough) {
      chartHL.textContent = `L ${fmtPrice(Math.min(...chartBars.map((b) => b.low)), shown)} · H ${fmtPrice(Math.max(...chartBars.map((b) => b.high)), shown)}${shown === "usd" ? " USD" : " SOL"}`;
      const first = chartBars[0].time, span = tfMs(tf);
      if (first > Date.now() - span * 0.9) chartSince.textContent = `History since ${sinceText(first, span)}`; // Solana pools build their history from the server's own samples
    } else chartHL.textContent = "";
  }

  // account strip
  const acctTicket = h("div", { class: "strip" }), acctHome = h("div", { class: "strip" }), acctPos = h("div", { class: "strip" }), topupBox = h("div");
  const stripCell = (k: string, v: string | HTMLElement, hook: string, sub?: string | null) => h("div", { class: "cell", "data-acct": hook }, h("span", { class: "k" }, k), h("span", { class: "mono v" }, v), sub ? h("span", { class: "sub", "data-open-orders": "" }, sub) : null);
  function drawAccount() {
    for (const box of [acctTicket, acctHome, acctPos]) {
      clear(box);
      box.hidden = !signedIn(signer); // the signed-out preview has no account to show
      if (!account) { box.append(stripCell("Equity", "–", "equity"), stripCell("Cash", "–", "cash"), stripCell("Unrealised", "–", "upnl")); continue; }
      const upnl = asArr(account.positions).reduce((s, p) => s + Number(p.unrealizedPnl || 0), 0);
      const av = accountValueView(account);
      box.append(stripCell("Equity", av.equity ?? "–", "equity", av.note), stripCell("Cash", fmtUsd(account.cash), "cash"), stripCell("Unrealised", h("span", { class: cls(upnl) }, fmtSigned(upnl)), "upnl"));
    }
    clear(topupBox);
    if (account) topupBox.append(topupRow(account.topup ?? {}));
  }
  function topupRow(t: Json): HTMLElement {
    if (!t.eligible) return h("p", { class: "muted small hide-m" }, t.nextAt && t.nextAt * 1000 > Date.now() ? `Top-up available again in ${fmtDuration(t.nextAt - Date.now() / 1000)} once your account is worth under ${fmtUsd(t.belowCash, 0)} USDC.` : `Free top-up (${fmtUsd(t.amount, 0)} paper USDC) unlocks when your account is worth under ${fmtUsd(t.belowCash, 0)} USDC.`);
    return h("div", { class: "topup pt-card" }, h("span", null, `Busted? Free top-up of ${fmtUsd(t.amount, 0)} paper USDC`), h("button", { class: "primary", onclick: async () => {
      try { await paperApi.topup(); notify("Paper top-up added."); await refresh(); } catch (e) { notify(errMsg(e), true); }
    } }, "Top up"));
  }

  // ticket form
  const longB = h("button", { class: "sb sbl", "aria-pressed": "true", onclick: () => { side = "long"; drawTicket(); } }, "Long");
  const shortB = h("button", { class: "sb sbs", "aria-pressed": "false", onclick: () => { side = "short"; drawTicket(); } }, "Short");
  const mktB = h("button", { "aria-pressed": "true", onclick: () => { orderType = "market"; drawTicket(); } }, "Market");
  const limB = h("button", { "aria-pressed": "false", onclick: () => { orderType = "limit"; drawTicket(); } }, "Limit");
  const limPx = h("input", { id: "pLim", class: "num", inputmode: "decimal", placeholder: "SOL per token", "aria-label": "Limit price", oninput: () => drawTicket() }) as HTMLInputElement;
  const limWrap = h("div", { class: "fld", hidden: true }, h("label", { for: "pLim" }, "Limit price"), limPx,
    h("p", { class: "muted small" }, "Rests until the mark crosses it (a long buys at or below, a short sells at or above). Collateral is reserved now; it returns if you cancel or after 7 days."));
  const col = h("input", { id: "pCol", class: "num", inputmode: "decimal", value: "100", autocomplete: "off", "aria-label": "Amount in USDC", oninput: () => drawTicket() }) as HTMLInputElement;
  const colChips = h("div", { class: "chips five" });
  const lev = h("input", { id: "pLev", type: "range", min: "1", max: "2", step: "0.1", value: "1", "aria-label": "Leverage", oninput: () => drawTicket() }) as HTMLInputElement;
  const levV = h("b", { class: "levv mono" }, "1.0x"), levMax = h("span", { class: "muted small" }), levMaxRow = h("span", { class: "tipline" }, levMax, tip("tier"));
  /** Volatility risk badge under the leverage slider: a compact line, expandable to the reasons (level 0: hidden). */
  const riskSum = h("summary", { class: "vr-sum" }), riskList = h("ul", { class: "vr-why small" }), riskNote = h("p", { class: "muted small vr-note" });
  const riskBox = h("details", { class: "vrisk", id: "pRisk", hidden: true }, riskSum, riskList, riskNote);
  /** "Funding: longs pay 0.42%/h (10.08%/day) — volatile ×8": the market's funding now (server `funding` block), with the volatility multiplier while it applies. */
  const fundLine = h("p", { class: "muted small fund-line", id: "pFunding", hidden: true });
  const levTicks = h("div", { class: "ticks", "aria-hidden": "true" }), levChips = h("div", { class: "chips four" });
  let levKey = "";
  const slip = h("input", { id: "pSlip", class: "num", inputmode: "decimal", value: "1", "aria-label": "Slippage percent", oninput: () => drawTicket() }) as HTMLInputElement;
  const slIn = h("input", { id: "pSl", class: "num", inputmode: "decimal", placeholder: "optional", "aria-label": "Stop-loss price", oninput: () => drawTicket() }) as HTMLInputElement;
  const tpIn = h("input", { id: "pTp", class: "num", inputmode: "decimal", placeholder: "optional", "aria-label": "Take-profit price", oninput: () => drawTicket() }) as HTMLInputElement;
  const slPct = h("span", { class: "muted" }), tpPct = h("span", { class: "muted" });
  const trigNote = h("p", { class: "muted small", role: "status" });
  const unitNote = h("p", { class: "muted small unitnote" });
  const pv = { size: h("span", { class: "mono" }), fee: h("span", { class: "mono" }), px: h("span", { class: "mono" }), liq: h("span", { class: "mono" }) };
  /** "Warming up: ready to trade in 4:12" for a market still collecting its 5 minutes of prices; null otherwise. */
  const warmingNote = (m: Json): string | null => (m.__warmAt !== undefined && (Array.isArray(m.reasons) && m.reasons.includes("warming_up")) ? `Warming up (collecting prices): ready to trade in ${clock((Number(m.__warmAt) - Date.now()) / 1000)}.` : null);
  const mktNote = h("p", { class: "muted small", id: "pMktNote" }), extNote = h("p", { class: "muted small", hidden: true }), roomNote = h("p", { class: "muted small" }), capNote = h("p", { class: "muted small", hidden: true });
  const det = (title: string, ...kids: Kid[]) => h("details", { class: "p-det" }, h("summary", null, h("span", null, title), icon("chev", 18)), h("div", { class: "p-det-body" }, ...kids));
  const trigDet = det("Take profit / Stop loss",
    h("div", { class: "fld" }, h("label", { for: "pTp" }, "Take-profit price ", tpPct), tpIn), h("div", { class: "fld" }, h("label", { for: "pSl" }, "Stop-loss price ", slPct), slIn), trigNote);
  const advDet = det("Slippage", h("div", { class: "fld" }, h("span", { class: "tipline" }, h("label", { for: "pSlip" }, "Max slippage (%, default 1, max 5)"), tip("slippage")), slip));
  const openB = h("button", { id: "pAction", class: "cta ctal", onclick: () => (signedIn(signer) ? void submit("open") : void needWallet()) }, "Long") as HTMLButtonElement;
  const closeB = h("button", { class: "closeb", onclick: () => void submit("close") }, "Close") as HTMLButtonElement;
  const actionBar = h("div", { class: "actionbar" }, msg, openB);

  // ---- growth: invite card, daily challenge (banner on the market home + sheet) --------------------------------------
  /** Copies with the async clipboard, else with a hidden textarea and execCommand (older browsers, insecure origins). */
  async function copyText(text: string): Promise<boolean> {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* no permission or no secure context: fall back */ }
    const ta = h("textarea", { readonly: true, "aria-hidden": "true", tabindex: "-1", style: "position:fixed;left:-9999px;top:0;opacity:0" }) as HTMLTextAreaElement;
    ta.value = text; document.body.append(ta); ta.select(); ta.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { /* ignore */ }
    ta.remove();
    return ok;
  }
  /** "Invite friends": the caller's link, Copy, Share, and the counts. Hides itself when the server has no invite API. */
  /**
   * Privacy settings (docs/privacy.md). Private by default: the leaderboard shows a pseudonym that changes every season, PnL cards never show
   * the wallet, and nobody can copy your trades. Making the profile public shows your display name and wallet; copying is a further opt-in.
   */
  function privacyCard(acc: Json, again: () => void): HTMLElement {
    const id: Json = acc.identity ?? {};
    const box = h("div", { class: "card pt-card", id: "privacyCard", "data-privacy": "" }, h("div", { class: "phead" }, h("h3", null, "Privacy"), paperBadge()),
      h("p", { class: "muted small" }, id.public ? `Public: others see your name and wallet.` : `Private: the leaderboard shows you as ${str(id.pseudonym) || "a pseudonym"} this season.`));
    const out = h("p", { class: "muted small", role: "status" });
    void paperApi.me().then((p) => {
      const row = (key: string, label: string, help: string, checked: boolean, disabled = false) => {
        const input = h("input", { type: "checkbox", "data-privacy-key": key, checked, disabled }) as HTMLInputElement;
        input.addEventListener("change", async () => {
          input.disabled = true;
          try {
            await paperApi.putMe({ [key]: input.checked });
            out.className = "muted small"; out.textContent = "Saved.";
            clear(box.parentElement ?? box); again();
          } catch (e) { input.checked = !input.checked; out.className = "err small"; out.textContent = errMsg(e); input.disabled = false; }
        });
        return h("label", { class: "chk" }, input, h("span", null, h("b", null, label), h("span", { class: "muted small" }, ` ${help}`)));
      };
      box.append(
        row("public", "Public profile", "Show my display name and wallet on the leaderboard and my profile.", p.public === true),
        row("allowCopy", "Let others copy my trades", "Needs a public profile. Followers see your trades after a delay.", p.allowCopy === true, p.public !== true),
        row("hideFromLeaderboard", "Hide me from the leaderboard", "Not even under a pseudonym. You still see your own rank.", p.hideFromLeaderboard === true),
        out);
    }).catch(() => { box.append(h("p", { class: "muted small" }, "Privacy settings are unavailable right now.")); });
    return box;
  }
  function inviteCard(): HTMLElement {
    let url = "";
    const link = h("input", { class: "inv-link mono", readonly: true, value: "", placeholder: "Loading…", "aria-label": "Your invite link", onclick: (e: MouseEvent) => (e.target as HTMLInputElement).select() }) as HTMLInputElement;
    const counts = h("p", { class: "inv-counts mono", "data-invite-counts": "" }, "Invited – · Active – (3+ trades)");
    const note = h("p", { class: "muted small", role: "status" });
    const copyB = h("button", { class: "inv-btn", disabled: true, onclick: async () => { note.textContent = (await copyText(url)) ? "Link copied." : "Press and hold the link to copy it."; } }, icon("copy", 18), "Copy") as HTMLButtonElement;
    const shareB = h("button", { class: "inv-btn primary", disabled: true, onclick: async () => {
      if (typeof navigator.share === "function") {
        try { await navigator.share({ text: INVITE_LEAD, url }); return; } catch (e) { if ((e as Error)?.name === "AbortError") return; /* cannot share here: use the X link */ }
      }
      window.open(inviteIntentUrl(url), "_blank", "noopener,noreferrer");
    } }, icon("share", 18), "Share") as HTMLButtonElement;
    const card = h("div", { class: "pt-card inv", "data-invite": "" },
      h("div", { class: "phead" }, h("h3", null, "Invite friends")),
      h("p", { class: "muted small" }, "Share your link. It is free and paper only: nobody risks real money."),
      link, h("div", { class: "two" }, copyB, shareB), counts, note);
    void paperApi.invite().then((d) => {
      url = str(d.url);
      if (!url) { card.hidden = true; return; }
      link.value = url; copyB.disabled = shareB.disabled = false;
      counts.textContent = `Invited ${Number(d.invited) || 0} · Active ${Number(d.active) || 0} (${Number(d.minTrades) || 3}+ trades)`;
    }).catch(() => { card.hidden = true; });
    return card;
  }

  let chal: Json | null = null, chalHist: Json[] = [], chalWho: string | null = null, chalAdmin = false, probedFor: string | null = null;
  const chalIc = h("span", { class: "chal-ic" }, icon("trophy", 20)), chalTitle = h("b", { class: "chal-title" }), chalCd = h("span", { class: "chal-cd muted small", role: "timer" });
  const chalMe = h("span", { class: "chal-me mono", hidden: true }), chalGo = h("span", { class: "chal-go", "aria-hidden": "true" }, icon("next", 18));
  const chalBanner = h("button", { class: "chal", id: "chalBanner", hidden: true, "aria-haspopup": "dialog", onclick: () => openChallenge() }, chalIc, h("span", { class: "chal-t" }, chalTitle, chalCd), chalMe, chalGo);
  const chalHost = h("div");
  /** "5h 12m", "12m", "<1m". */
  const endsIn = (sec: number): string => { const m = Math.max(0, Math.floor(sec / 60)); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : m > 0 ? `${m}m` : "<1m"; };
  const chalLeft = (): number => (chal ? Math.max(0, Number(chal.endsAt) - Date.now() / 1000) : 0);
  const chalRank = (): number | null => (signedIn(signer) && Number(chal?.me?.rank) > 0 ? Number(chal!.me.rank) : null);
  function paintBanner() {
    chalBanner.hidden = !chal;
    if (!chal) return;
    chalTitle.textContent = str(chal.title);
    chalCd.textContent = chalLeft() > 0 ? `ends in ${endsIn(chalLeft())}` : "ended · new challenge soon";
    const r = chalRank();
    chalMe.hidden = r === null; chalMe.textContent = r === null ? "" : `#${r} you`; chalGo.hidden = r !== null;
    chalBanner.setAttribute("aria-label", `Daily challenge: ${str(chal.title)}, ${chalCd.textContent}${r === null ? "" : `, you are number ${r}`}`);
  }
  async function loadChallenge() {
    const who = chalWho;
    try { const c = await paperApi.challenge(); if (who === chalWho) chal = c; } catch { if (who === chalWho) chal = null; } // no growth API on this server: no banner
    paintBanner();
    if (chalBody) paintChallenge();
    if (who && probedFor !== who && chal) void probeAdmin(who);
  }
  /** One quiet probe per signed-in wallet: GET /paper/challenge/post answers 403 to everyone but the admin wallets. */
  async function probeAdmin(who: string) {
    probedFor = who; chalAdmin = false;
    try {
      const hist = asArr((await paperApi.challengeHistory(1)).history);
      if (!hist[0]) return;
      try { await paperApi.challengePost(str(hist[0].date)); chalAdmin = true; }
      catch (e) { chalAdmin = e instanceof PaperApiError && e.status === 404; } // 404 "no winner" still proves an admin; 403 and anything else: not one
    } catch { chalAdmin = false; }
    if (chalBody) paintChallenge();
  }
  let chalBody: HTMLElement | null = null, chalNote: HTMLElement | null = null;
  const dayLabel = (date: string, i: number) => (i === 0 ? "Yesterday" : new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }));
  function paintChallenge() {
    const body = chalBody;
    if (!body) return;
    clear(body);
    if (!chal) { body.append(h("p", { class: "muted empty" }, "Loading…")); return; }
    const r = chalRank(), rows = asArr(chal.leaders).slice(0, 10), ok = signedIn(signer);
    body.append(h("h4", { class: "chal-name" }, str(chal.title)),
      h("p", { class: "pill-timer", role: "timer" }, chalLeft() > 0 ? `Ends in ${endsIn(chalLeft())}` : "This challenge has ended"),
      h("p", { class: "muted small chal-rule" }, str(chal.rule)),
      h("h4", null, "Top 10 today"),
      rows.length ? h("div", { class: "lrows" }, ...rows.map((e) => {
        const name = str(e.displayName) || str(e.shortWallet), mine = r !== null && Number(e.rank) === r;
        return h("div", { class: `lrow${mine ? " mine" : ""}${Number(e.rank) <= 3 ? ` top${e.rank}` : ""}`, "data-chal-row": "" },
          h("span", { class: "lrank mono" }, String(e.rank)), tokenAvatar(name, 38),
          h("span", { class: "ln" }, h("b", null, mine ? `${name} (you)` : name)), h("span", { class: "lr" }, h("b", { class: "mono up" }, str(e.valueText))));
      })) : h("p", { class: "muted empty" }, "Nobody has a winning trade yet today. Close one in profit to take the lead."));
    body.append(ok
      ? h("div", { class: "me-pin chal-pin", "data-chal-me": "" }, h("span", { class: "k" }, "You"), h("b", { class: "mono" }, r !== null ? `#${r}` : "Unranked"), h("span", { class: "grow" }),
        r !== null ? h("b", { class: "mono up" }, str(chal.me?.valueText)) : h("span", { class: "muted small" }, "No qualifying trade yet"))
      : h("div", { class: "me-pin chal-pin" }, h("button", { class: "primary wide", onclick: () => { closeChallenge(false); void needWallet(); } }, signer.address() ? "Sign in to compete" : "Connect wallet to compete")));
    body.append(h("h4", null, "Yesterday's winners"),
      chalHist.length ? h("div", { class: "lrows" }, ...chalHist.slice(0, 3).map((d, i) => {
        const w = d.winner as Json | null, name = w ? str(w.displayName) || str(w.shortWallet) : "";
        return h("div", { class: "hrow", "data-chal-day": "" },
          h("span", { class: "muted small hday" }, dayLabel(str(d.date), i)),
          h("span", { class: "hmain" }, h("b", null, w ? name : "No winner"), h("span", { class: "muted small" }, str(d.title))),
          w ? h("b", { class: "mono up hval" }, str(w.valueText)) : null,
          i === 0 && w && chalAdmin ? h("button", { class: "chip sm", "data-copy-post": "", onclick: () => void copyPost(str(d.date)) }, "Copy winner post") : null);
      })) : h("p", { class: "muted empty" }, "No finished days yet."));
    chalNote = h("p", { class: "muted small", role: "status" });
    body.append(chalNote, h("p", { class: "note" }, str(chal.note)));
  }
  async function copyPost(date: string) {
    try { const d = await paperApi.challengePost(date); const t = str(d.text); if (chalNote) chalNote.textContent = t && (await copyText(t)) ? "Winner post copied." : "Could not copy the post."; }
    catch (e) { if (chalNote) chalNote.textContent = errMsg(e); }
  }
  let chalOpener: HTMLElement | null = null;
  function closeChallenge(restoreFocus = true) {
    if (!chalBody) return;
    chalBody = null; chalNote = null; clear(chalHost); document.body.classList.remove("noscroll");
    if (restoreFocus) chalOpener?.focus?.();
  }
  function openChallenge() {
    closeChallenge(false);
    chalOpener = document.activeElement as HTMLElement | null;
    chalBody = h("div", { class: "chal-body" });
    const closeB2 = h("button", { class: "iconbtn", "aria-label": "Close", onclick: () => closeChallenge() }, icon("close"));
    const sheet = h("div", { class: "sheet chal-sheet", id: "chalSheet", role: "dialog", "aria-modal": "true", "aria-label": "Daily challenge" },
      h("div", { class: "sheet-grab", "aria-hidden": "true" }),
      h("div", { class: "sheet-h" }, h("h3", { class: "chal-h" }, icon("trophy", 20), "Daily challenge"), closeB2), chalBody);
    chalHost.append(h("div", { class: "sheet-back", onclick: () => closeChallenge() }), sheet);
    sheet.addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Escape") closeChallenge(); });
    document.body.classList.add("noscroll");
    paintChallenge();
    closeB2.focus();
    void Promise.all([loadChallenge(), paperApi.challengeHistory(7).then((d) => { chalHist = asArr(d.history); }).catch(() => { chalHist = []; })]).then(() => paintChallenge());
  }
  window.setInterval(() => { if (chal) paintBanner(); }, 20_000);
  window.setInterval(() => { const n = market && !market.tradable ? warmingNote(market) : null; if (n && visible && !document.hidden) mktNote.textContent = n; }, 1_000); // the countdown of a warming market

  // market list (home screen, and the full-screen sheet): search, filter chips, rows
  const search = h("input", { id: "pSearch", type: "search", placeholder: "Search by symbol or mint", "aria-label": "Search paper markets by mint or symbol", autocomplete: "off", autocapitalize: "off", spellcheck: "false", oninput: () => { drawList(); queueSearch(); } }) as HTMLInputElement;
  const CHIPS = [["all", "All"], ["meme", "Memecoins"], ["major", "Majors"], ["ringside", "Ringside"]] as const;
  type Chip = (typeof CHIPS)[number][0];
  let chip: Chip = "all";
  const chipBtns = CHIPS.map(([id, label]) => h("button", { class: "chip", "aria-pressed": String(id === chip), "data-chip": id, onclick: () => { chip = id; for (const b of chipBtns) b.setAttribute("aria-pressed", String(b.getAttribute("data-chip") === chip)); void runSearch(); } }, label));
  const results = h("div", { class: "mrows", role: "list" });
  const listView = h("div", { class: "mlist" }, h("div", { class: "msearch" }, h("div", { class: "sfield" }, icon("search", 18), search), h("div", { class: "chips scrollless" }, ...chipBtns)), results);
  const store = (() => { try { return window.localStorage; } catch { return null; } })();
  const howLink = h("button", { type: "button", class: "linkbtn", id: "pHow", hidden: true, onclick: () => { onboard.hidden = false; howLink.hidden = true; onboard.scrollIntoView?.({ block: "nearest" }); } }, "How it works");
  const onboard = onboardingCard(store, () => { howLink.hidden = false; });
  howLink.hidden = !onboard.hidden;
  const featGrid = h("div", { class: "feat-grid" });
  const featBox = h("section", { class: "feat", id: "pFeatured", "aria-labelledby": "pFeatT" }, h("div", { class: "home-h" }, h("h2", { id: "pFeatT" }, "Top markets to try"), h("span", { class: "muted small" }, "Tap one to see it live")), featGrid);
  featGrid.append(...[0, 1, 2].map(() => h("div", { class: "skel feat-skel", "aria-hidden": "true" })));
  const homeFoot = h("p", { class: "note home-foot" }, h("b", null, "Paper mode. "), PAPER_FOOTER);
  const homeSlot = h("div", { class: "home" }, chalBanner, acctHome, featBox, onboard, h("div", { class: "home-h" }, h("h2", null, "All markets"), h("span", { class: "muted small hh-r" }, howLink, h("span", null, "Paper perps"))), listView, glossaryCard(), homeFoot);
  let searchTimer: number | undefined, searchSeq = 0, lastList: Json[] = [], rowEls = new Map<string, { price: HTMLElement; chg: HTMLElement }>(), lastKeys = "";
  function queueSearch() { window.clearTimeout(searchTimer); searchTimer = window.setTimeout(() => void runSearch(), 250); }
  const chipOk = (m: Json): boolean => (chip === "all" ? true : chip === "major" ? m.hyperliquid === true : chip === "meme" ? m.hyperliquid !== true : m.hyperliquid !== true && m.external !== true);
  async function runSearch() {
    const q = search.value.trim(), seq = ++searchSeq;
    let list: Json[] = [];
    if (!lastList.length) { clear(results); lastKeys = ""; results.append(...skeletonRows()); results.setAttribute("aria-busy", "true"); } // first load: placeholders, never a blank list
    try { list = asArr((await paperApi.markets(q || (chip === "major" ? "hl" : ""), 80)).markets); }
    catch (e) {
      if (seq === searchSeq) {
        clear(results); lastKeys = ""; results.removeAttribute("aria-busy");
        results.append(h("div", { class: "empty-state", role: "alert" }, h("p", { class: "err" }, errMsg(e)), h("button", { type: "button", class: "chip", onclick: () => void runSearch() }, "Try again")));
        featBox.hidden = !featGrid.querySelector(".feat-card");
      }
      return;
    }
    if (seq !== searchSeq) return;
    results.removeAttribute("aria-busy");
    lastList = list; if (!q && chip === "all") drawFeatured(list); drawList();
  }
  /** The "Top markets" cards: the biggest few priced markets, so the first screen shows real numbers before anything is picked. */
  function drawFeatured(list: Json[]) {
    const f = pickFeatured(list, 3);
    featBox.hidden = f.length === 0;
    clear(featGrid);
    for (const m of f) {
      const v = rowChange(m);
      featGrid.append(featuredCard({ symbol: symOf(m), sub: leverageSummary(m, tierMaxLeverage), price: headPx(m.markQ64, m), change: Number.isFinite(v) ? chgText(v) : "no 24h data", changeClass: Number.isFinite(v) ? chgClass(v) : "nodata", avatar: tokenAvatar(symOf(m), 36, m.imageUrl), tag: marketTag(m) }, () => pickMarket(m)));
    }
  }
  function rowSub(m: Json): string {
    const vol = Number(m.volume24hUsd), cap = Number(m.marketCapUsd), parts: string[] = [];
    if (m.hyperliquid === true) { const oi = Number(m.hl?.openInterestUsd); parts.push(Number.isFinite(vol) && vol > 0 ? `Vol ${money(vol)}` : "", Number.isFinite(oi) ? `OI ${money(oi)}` : ""); }
    else {
      if (Number.isFinite(cap) && m.marketCapUsd !== null) parts.push(`${m.marketCapKind === "fdv" ? "FDV" : "MC"} ${money(cap)}`);
      if (Number.isFinite(vol) && m.volume24hUsd !== null) parts.push(`Vol ${money(vol)}`);
      const liq = Number(m.liquidityUsd);
      if (!parts.length && Number.isFinite(liq) && m.liquidityUsd !== null) parts.push(`Liq ${money(liq)}`);
    }
    const out = parts.filter(Boolean).join(" · ");
    if (out) return out;
    const oi = Number(m.oi?.long || 0) + Number(m.oi?.short || 0);
    return m.tradable ? (oi > 0 ? `OI $${compact(oi)} · tier ${str(m.tier)}` : `Tier ${str(m.tier)} · max ${marketMaxLeverage(m)}x`) : "Not tradable now";
  }
  const compact = (v: number): string => (!Number.isFinite(v) ? "–" : v >= 1e9 ? `${(v / 1e9).toFixed(1)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : v.toFixed(0));
  /** The change a list row shows: 24 h, else 1 h, else a dash. */
  const rowChange = (m: Json): number => { const d = fracPct(m.change24h); return Number.isFinite(d) ? d : fracPct(m.change1h); };
  function chgNode(m: Json, el: HTMLElement) {
    const v = rowChange(m); el.textContent = Number.isFinite(v) ? chgText(v) : "no 24h data"; el.className = `chg mono ${chgClass(v)}${Number.isFinite(v) ? "" : " nodata"}`.trim();
    if (Number.isFinite(v)) { el.removeAttribute("title"); el.removeAttribute("aria-label"); } else { el.title = "No 24 h change yet: this market has not collected enough price history."; el.removeAttribute("aria-label"); }
  }
  function drawList() {
    const q = search.value.trim().toLowerCase(); // narrow at once while the server search is on its way
    const list = lastList.filter(chipOk).filter((m) => !q || symOf(m).toLowerCase().includes(q) || str(m.name).toLowerCase().includes(q) || str(m.mint).toLowerCase() === q || (m.hyperliquid === true && (q === "hl" || q === "hyperliquid")));
    const keys = list.map((m) => `${str(m.mint)}:${str(m.imageUrl)}`).join(",") + `|${chip}|${q}`;
    if (keys === lastKeys) { // same rows: update prices in place so a tap is never lost to a redraw
      for (const m of list) paint(m);
      return;
    }
    lastKeys = keys; clear(results); rowEls = new Map();
    featBox.hidden = !!q || chip !== "all" || !featGrid.querySelector(".feat-card");
    const wanted = parseMintInput(search.value);
    if (wanted && !list.some((m) => str(m.mint) === wanted)) { results.append(addCoinCard(wanted)); if (!list.length) return; } // a pasted address / link that is not listed: offer to add it
    else if (!list.length) { results.append(h("div", { class: "empty-state" }, h("p", { class: "muted empty" }, q ? `No paper market matches "${search.value.trim()}".` : "No markets in this group yet."), h("p", { class: "muted small" }, q ? "Check the spelling, or paste a token's address to add it." : "Try the All tab."))); return; }
    for (const m of list) {
      const price = h("span", { class: "mono rp" }), chg = h("span", { class: "chg mono" });
      rowEls.set(str(m.mint), { price, chg });
      results.append(h("div", { role: "listitem" }, h("button", { class: "mrow", onclick: () => pickMarket(m) },
        tokenAvatar(symOf(m), 44, m.imageUrl),
        h("span", { class: "mr-l" }, h("span", { class: "mr-t" }, h("b", null, symOf(m)), str(m.name) && str(m.name) !== symOf(m) ? h("span", { class: "muted small mr-n" }, str(m.name)) : null, marketTag(m), riskTag(m)), h("span", { class: "muted small mr-s" }, rowSub(m))),
        h("span", { class: "mr-r" }, price, chg))));
      paint(m, true);
    }
  }
  /** "Add this coin": resolves a pasted address (POST /paper/markets/resolve), then opens the market (warming, with a countdown) or says why not. */
  function addCoinCard(mint: string): HTMLElement {
    const ok = signedIn(signer);
    const msg = h("p", { class: "muted small", id: "pAddMsg", role: "status" }, ok ? "Not in the list yet. We will look for its deepest SOL pool and check it on chain." : "Not in the list yet. We can check it for you; sign in to add it.");
    const btn = h("button", { class: "chip addcoin-btn", id: "pAddBtn", type: "button", onclick: () => void go() }, ok ? "Add this coin" : "Check this coin") as HTMLButtonElement;
    async function go() {
      btn.disabled = true; msg.className = "muted small"; msg.textContent = "Looking it up…";
      try {
        const r = await paperApi.resolve(mint);
        const who = `${str(r.symbol) || shortAddr(mint)} on ${venueName(r.venue)}`;
        if (r.state === "preview") { msg.textContent = `Found ${who} with ${str(r.solLiquidity)} SOL of liquidity. Sign in to add it.`; btn.disabled = false; return; }
        msg.textContent = r.state === "warming" ? `Added ${who}. Warming up: ready in ${clock(Number(r.etaSec))}.` : `Added ${who}.`;
        const full = await paperApi.market(mint, "1h").catch(() => null);
        pickMarket(full ?? { mint, symbol: r.symbol, external: true, venue: r.venue });
      } catch (e) { msg.className = "err small"; msg.textContent = errMsg(e); btn.disabled = false; }
    }
    return h("div", { class: "addcoin", role: "listitem" }, h("b", null, shortAddr(mint)), msg, btn);
  }
  const clock = (sec: number): string => { const s2 = Math.max(0, Math.ceil(sec)); return `${Math.floor(s2 / 60)}:${String(s2 % 60).padStart(2, "0")}`; };
  function paint(m: Json, first = false) {
    const e = rowEls.get(str(m.mint)); if (!e) return;
    e.price.textContent = headPx(m.markQ64, m);
    const v = q64ToSolPerToken(str(m.markQ64), decOf(m)), prev = lastPx.get(str(m.mint));
    if (!first && prev !== undefined && v !== prev) flash(e.price, v > prev);
    lastPx.set(str(m.mint), v);
    chgNode(m, e.chg);
  }
  function flash(el: HTMLElement, upward: boolean) { el.classList.remove("flash-up", "flash-down"); void el.offsetWidth; el.classList.add(upward ? "flash-up" : "flash-down"); }

  function pickMarket(m: Json) {
    picked = str(m.mint); hint = m; market = null; chart = null; marketMint = picked; side = side || "long";
    search.value = "";
    closeSheet(false); drawTicket(); void refresh(); window.scrollTo?.(0, 0);
  }
  function goHome() { picked = null; hint = null; market = null; chart = null; marketMint = deps.getMint(); closeSheet(false); drawTicket(); if (!marketMint) void runSearch(); window.scrollTo?.(0, 0); }

  // full-screen market sheet
  let sheetOpener: HTMLElement | null = null;
  const sheetBody = h("div", { class: "msheet-body" });
  const sheetEl = h("div", { class: "msheet", role: "dialog", "aria-modal": "true", "aria-label": "Choose a market", hidden: true },
    h("div", { class: "msheet-h" }, h("h3", null, "Markets"), h("button", { class: "iconbtn", "aria-label": "Close", onclick: () => closeSheet() }, icon("close"))), sheetBody);
  sheetEl.addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Escape") closeSheet(); });
  function openSheet() {
    sheetOpener = document.activeElement as HTMLElement | null;
    sheetBody.append(listView); sheetEl.hidden = false; document.body.classList.add("noscroll");
    void runSearch(); search.focus();
  }
  function closeSheet(restoreFocus = true) {
    if (sheetEl.hidden) return;
    sheetEl.hidden = true; document.body.classList.remove("noscroll"); homeSlot.append(listView);
    if (restoreFocus) sheetOpener?.focus?.();
  }

  const aboutDesc = h("p", { class: "about-desc", id: "pAboutDesc" });
  const aboutMore = h("button", { class: "linkbtn", hidden: true, "aria-expanded": "false", onclick: () => { aboutOpen = !aboutOpen; drawAbout(); } }, "Show more");
  const aboutLinks = h("div", { class: "chips links" }), aboutStats = h("div", { class: "rows about-stats" });
  const aboutTitle = h("h3", null, "About");
  const aboutCard = h("div", { class: "pt-card about", id: "pAbout", hidden: true }, aboutTitle, aboutDesc, aboutMore, aboutLinks, aboutStats);
  let aboutOpen = false, aboutMint = "";
  const tkCard = h("div", { class: "pt-card tk" },
      h("div", { class: "sides", role: "group", "aria-label": "Side" }, longB, shortB),
      h("div", { class: "p-seg", role: "group", "aria-label": "Order type" }, mktB, limB), limWrap,
      h("div", { class: "fld" }, h("label", { for: "pCol" }, "Amount"), h("div", { class: "amt" }, col, h("span", { class: "suf" }, "USDC")), colChips),
      h("div", { class: "fld" }, h("div", { class: "levhead" }, h("span", { class: "tipline" }, h("label", { for: "pLev" }, "Leverage"), tip("leverage")), levV), lev, levTicks, levChips, levMaxRow, riskBox, fundLine),
      trigDet, advDet,
      unitNote,
      h("div", { class: "rows sum" },
        h("div", null, h("span", null, "Size"), pv.size),
        h("div", null, h("span", null, withTip("Est. entry", "fill")), pv.px),
        h("div", null, h("span", null, withTip("Liq. price", "liquidation")), pv.liq),
        h("div", null, h("span", null, withTip("Open fee", "fee")), pv.fee)),
      roomNote, capNote, extNote, mktNote, closeB,
      h("p", { class: "note" }, "Simulated fills at the engine's price, with no wallet signature or transaction. Orders outside your slippage limit are refused and nothing is taken."));
  const marketView = h("div", { class: "mview" }, marketHead, chartCard, aboutCard, acctTicket, topupBox, tkCard, actionBar);
  form.append(homeSlot, marketView);
  ticket.append(gateBox, form, sheetEl, chalHost);
  window.addEventListener("resize", () => { if (visible) drawChartNow(); });

  const mySide = () => asArr(account?.positions).find((p) => p.mint === marketMint && p.side === side) ?? null;
  const levLabel = () => `${+Number(lev.value).toFixed(1)}x`;

  /** The change the header shows for the chart's range: the server's 1 h / 24 h figures, else first to last close of the candles on screen. */
  function headerChange(m: Json): number {
    const server = tf === "1h" ? fracPct(m.change1h) : tf === "24h" ? fracPct(m.change24h) : NaN;
    if (Number.isFinite(server)) return server;
    return chart && chart.mint === str(m.mint) && chart.tf === tf ? changeOf(candlePts(chart.candles, m)) : NaN;
  }
  function drawHeader() {
    const m = market ?? hint;
    clear(mhAv); clear(mhSym); clear(mhTags);
    if (!m) return;
    mhAv.append(tokenAvatar(symOf(m), 56, m.imageUrl)); mhSym.textContent = symOf(m);
    if (str(m.name) && str(m.name) !== str(m.symbol)) mhTags.append(h("span", { class: "mh-name" }, str(m.name)));
    const tag = marketTag(m); if (tag) mhTags.append(tag);
    const rtag = riskTag(m); if (rtag) mhTags.append(rtag);
    mhPrice.textContent = headPx(m.markQ64, m);
    const v = q64ToSolPerToken(str(m.markQ64), decOf(m)), prev = lastPx.get(`h:${str(m.mint)}`);
    if (prev !== undefined && v !== prev) flash(mhPrice, v > prev);
    lastPx.set(`h:${str(m.mint)}`, v);
    const c = headerChange(m);
    mhChg.textContent = chgText(c); mhChg.className = `chg mono ${chgClass(c)}`.trim(); mhChgK.textContent = tf;
    backB.hidden = !!deps.getMint();
  }

  // ---- About: description, links and stats of the market on screen (all public data) ----
  const HANDLE = /^[A-Za-z0-9_]{1,32}$/;
  const linkChip = (href: string, label: string) => h("a", { class: "chip lnk", href, target: "_blank", rel: "noopener noreferrer nofollow" }, label);
  function drawAbout() {
    const m = market;
    aboutCard.hidden = !m;
    if (!m) return;
    if (aboutMint !== str(m.mint)) { aboutMint = str(m.mint); aboutOpen = false; }
    const info: Json = m.info ?? {};
    aboutTitle.textContent = `About ${str(m.name) || symOf(m)}`;
    const desc = str(info.description) || (m.hyperliquid === true ? `${str(m.name) || symOf(m)} perpetual, priced from Hyperliquid.` : "No description for this token yet.");
    aboutDesc.textContent = desc; aboutDesc.className = `about-desc${aboutOpen ? " open" : ""}${str(info.description) ? "" : " muted"}`;
    const long = desc.length > 140 && !!str(info.description);
    aboutMore.hidden = !long; aboutMore.textContent = aboutOpen ? "Show less" : "Show more"; aboutMore.setAttribute("aria-expanded", String(aboutOpen));
    clear(aboutLinks);
    for (const w of Array.isArray(info.websites) ? (info.websites as unknown[]) : []) { const u = httpsOnly(w); if (u) aboutLinks.append(linkChip(u, aboutLinks.childElementCount ? `Site ${aboutLinks.childElementCount + 1}` : "Website")); if (aboutLinks.childElementCount >= 2) break; }
    if (typeof info.twitter === "string" && HANDLE.test(info.twitter)) aboutLinks.append(linkChip(`https://x.com/${info.twitter}`, "X"));
    if (typeof info.telegram === "string" && HANDLE.test(info.telegram)) aboutLinks.append(linkChip(`https://t.me/${info.telegram}`, "Telegram"));
    const dc = httpsOnly(info.discord); if (dc && /^(discord\.gg|discord\.com|www\.discord\.com)$/.test(new URL(dc).hostname)) aboutLinks.append(linkChip(dc, "Discord"));
    aboutLinks.hidden = !aboutLinks.childElementCount;
    clear(aboutStats);
    const row = (k: string, v: string) => aboutStats.append(h("div", null, h("span", null, k), h("span", { class: "mono", "data-stat": k }, v)));
    if (m.hyperliquid !== true) row(m.marketCapKind === "fdv" ? "FDV" : "Market cap", m.marketCapUsd === null || m.marketCapUsd === undefined ? "—" : money(Number(m.marketCapUsd)));
    row("24h volume", m.volume24hUsd === null || m.volume24hUsd === undefined ? "—" : money(Number(m.volume24hUsd)));
    if (m.hyperliquid !== true) row("Liquidity (pool SOL)", m.liquidityUsd === null || m.liquidityUsd === undefined ? "—" : money(Number(m.liquidityUsd)));
    row("Paper open interest", `${money(Number(m.oi?.long ?? 0))} long / ${money(Number(m.oi?.short ?? 0))} short`);
    row("Max leverage", `${marketMaxLeverage(m)}x`);
    if (m.hyperliquid !== true && m.external !== true) aboutStats.append(h("div", null, h("span", null, withTip("Price source", "graduation")), h("span", { class: "mono", "data-stat": "Price source" }, Number(m.tier ?? 0) === 0 ? "Bonding curve (Tier 0)" : `Raydium pool (Tier ${Number(m.tier)})`)));
  }

  /** The signed-out ticket's button: connect a wallet, or (wallet connected, no session yet) sign in. */
  async function needWallet() {
    if (signer.address()) { try { await signIn(signer); await refresh(); } catch (e) { setMsg(errMsg(e), true); } return; }
    deps.onConnect?.();
  }

  function drawTicket() {
    longB.setAttribute("aria-pressed", String(side === "long")); shortB.setAttribute("aria-pressed", String(side === "short"));
    clear(gateBox);
    const ok = signedIn(signer);
    // Signed out the page is a read-only preview: the market list, price, chart and About are public; the ticket is shown but locked.
    // A wallet that is connected but has no session yet gets the sign-in card above it.
    if (!ok && signer.address()) gate(gateBox, signer, () => { void refresh(); drawTicket(); });
    gateBox.hidden = !gateBox.childElementCount;
    form.hidden = false;
    try { drawTicketBody(); } finally { lockTicket(ok); }
    const who = ok ? signer.address() : "";
    if (who !== chalWho) { chalWho = who; void loadChallenge(); }
  }
  const PREVIEW_NOTE = "Preview: connect a wallet to place paper trades.";
  /** Locks the ticket for a signed-out visitor: its fields are inert and the primary button says what to do instead. */
  function lockTicket(ok: boolean) {
    // Controls are inert, but the (i) help buttons stay live so a visitor can read what every field means before signing in.
    for (const c of tkCard.querySelectorAll("input, textarea, summary, button:not(.tip)")) c.toggleAttribute("inert", !ok);
    tkCard.classList.toggle("locked", !ok);
    if (ok) { if (msg.textContent === PREVIEW_NOTE) msg.textContent = ""; return; }
    closeB.hidden = true;
    openB.disabled = false; openB.className = "cta ctal"; openB.title = "";
    openB.textContent = signer.address() ? "Sign in to trade" : "Connect wallet to trade";
    msg.className = "muted msg"; msg.textContent = PREVIEW_NOTE;
  }
  function drawTicketBody() {
    const showHome = !marketMint;
    deps.onScreen?.(showHome);
    homeSlot.hidden = !showHome; marketView.hidden = showHome;
    if (showHome) { if (sheetEl.hidden && listView.parentElement !== homeSlot) homeSlot.append(listView); return; }
    const m = market;
    drawHeader(); drawChartNow(); drawAbout();
    extNote.hidden = !m || (m.external !== true && m.hyperliquid !== true); extNote.textContent = marketNote(m);
    const ul = unitLabel(decOf(m ?? hint));
    unitNote.textContent = `Prices in ${ul}.`;
    limPx.placeholder = ul; slIn.setAttribute("aria-label", `Stop-loss price (${ul})`); tpIn.setAttribute("aria-label", `Take-profit price (${ul})`); limPx.setAttribute("aria-label", `Limit price (${ul})`);
    for (const e of limWrap.querySelectorAll("label")) e.textContent = `Limit price (${ul})`;
    openB.className = `cta ${side === "long" ? "ctal" : "ctas"}`;
    mktB.setAttribute("aria-pressed", String(orderType === "market")); limB.setAttribute("aria-pressed", String(orderType === "limit"));
    limWrap.hidden = orderType !== "limit"; slip.disabled = orderType === "limit";
    const pos = mySide();
    const verb = side === "long" ? "Long" : "Short";
    openB.textContent = orderType === "limit" ? `Limit ${side} ${symOf(m ?? hint)} ${levLabel()}` : `${pos ? `Increase ${side}` : verb} ${symOf(m ?? hint)} ${levLabel()}`;
    closeB.hidden = !pos; closeB.textContent = `Close ${side} ${symOf(m ?? hint)}`;
    drawColChips();
    if (!m) { for (const e of Object.values(pv)) e.textContent = "–"; roomNote.textContent = ""; capNote.hidden = true; mktNote.textContent = delisted && delisted.mint === marketMint ? delisted.msg : "Loading the paper market…"; openB.disabled = true; return; }
    const tier = Number(m.tier ?? 0), maxL = marketMaxLeverage(m);
    lev.max = String(maxL); if (Number(lev.value) > maxL) lev.value = String(maxL);
    const sur = Number(m.limits?.feeSurchargeBps) || 0, floorBps = Number(m.limits?.maintenanceFloorBps);
    levMax.textContent = `${m.hyperliquid === true ? "Hyperliquid" : `Tier ${tier}`} max ${maxL}x · fee ${bpsPct(tierFeeBps(tier) + sur)}`;
    drawRisk(m);
    levV.textContent = levLabel();
    drawLevScale(maxL);
    openB.textContent = orderType === "limit" ? `Limit ${side} ${symOf(m)} ${levLabel()}` : `${pos ? `Increase ${side}` : verb} ${symOf(m)} ${levLabel()}`;
    const dec = decOf(m);
    const limitQ = orderType === "limit" ? parsePriceInput(limPx.value, dec) : null;
    const marketFill = BigInt(str(side === "long" ? m.fillQ64?.openLong : m.fillQ64?.openShort) || "0");
    const fill = orderType === "limit" ? limitQ ?? 0n : marketFill; // a limit order is previewed at its limit price
    const c = parseUsdc(col.value);
    const p = previewOpen({ side, tier, collateral: c ?? 0n, leverageX100: Math.round(Number(lev.value) * 100), fillQ64: fill, maxLeverage: maxL, feeSurchargeBps: sur, maintenanceFloorBps: Number.isFinite(floorBps) ? floorBps : undefined });
    const tg = triggerState(m, dec, limitQ);
    slPct.textContent = tg.slText; tpPct.textContent = tg.tpText;
    trigNote.textContent = tg.problem; trigNote.className = tg.problem ? "err small" : "muted small";
    if (tg.problem) (trigDet as HTMLDetailsElement).open = true;
    pv.px.textContent = fill > 0n ? fmtPrice(q64ToSolPerToken(fill, dec), dec) : "–";
    pv.size.textContent = p.ok ? `${fmtUsd(usdcToString(p.sizeUsd))} USDC` : "–";
    pv.fee.textContent = p.ok ? `${fmtUsd(usdcToString(p.fee))} USDC` : "–";
    pv.liq.textContent = p.ok && p.liquidationQ64 !== null ? `${fmtPrice(q64ToSolPerToken(p.liquidationQ64, dec), dec)} (${fmtPct(p.liquidationDistancePct, 1)} away)` : "–";
    const reasons = asArr(m.reasons as unknown).length ? (m.reasons as string[]).filter((r) => r !== "mark_clamped").join(", ") : "";
    if (m.warmEtaSec !== undefined && m.__warmAt === undefined) m.__warmAt = Date.now() + Number(m.warmEtaSec) * 1000; // anchors the countdown to when this answer arrived
    mktNote.textContent = m.tradable ? (m.reduceOnly ? "Reduce-only." : "") : warmingNote(m) ?? `Not tradable now: ${reasons.replace(/_/g, " ") || "market unavailable"}.`;
    const room = (m.room?.[side] ?? null) as { maxSizeUsd: string; limit: string } | null;
    const over = p.ok && exceedsRoom(p.sizeUsd, room);
    roomNote.textContent = over ? roomText(room) : "";
    roomNote.className = over ? "err small" : "muted small";
    const cm = Number(m.capMult ?? 1), cs = Number(m.capScale ?? 1);
    const notes = [cs > 1 ? `Paper caps ×${cs}, scaled to your paper balance (same proportions as real trading)` : "", cm > 1 ? `×${cm} devnet test` : ""].filter(Boolean);
    capNote.hidden = notes.length === 0; capNote.textContent = notes.join(" · ");
    openB.disabled = busy || !p.ok || !m.tradable || (c ?? 0n) <= 0n || over || !!tg.problem || (orderType === "limit" && limitQ === null);
    openB.title = over ? roomText(room) : "";
    closeB.disabled = busy;
    if (!p.ok && p.reason && (c ?? 0n) > 0n) setMsgIfIdle(p.reason);
  }
  /** The volatility badge: "Volatile · max 3x · fees +0.30%", opening to the reasons ("+64% in the last hour", "pool is 40 min old"). Hidden at level 0 and when the server has no `risk`. */
  function drawRisk(m: Json) {
    const fl = fundingLine(m.funding as never, str((m.risk as Json | undefined)?.label));
    fundLine.hidden = !fl;
    if (fl && fundLine.textContent !== fl) fundLine.textContent = fl;
    const b = riskBadge(m.risk as never);
    riskBox.hidden = !b;
    if (!b) return;
    riskBox.className = `vrisk vr${b.level}`;
    riskSum.textContent = b.text;
    riskBox.title = b.reasons.join("; ") || b.text;
    clear(riskList); for (const r of b.reasons) riskList.append(h("li", null, r));
    const lim = m.limits as Json | undefined, cap = Number((m.risk as Json | undefined)?.capBps);
    riskNote.textContent = `Open limits are tighter while this coin moves fast${Number.isFinite(cap) && cap < 10_000 ? ` (size caps at ${cap / 100}% of normal)` : ""}; closing is never limited or charged.${lim && Number(lim.maintenanceFloorBps) > Number(lim.maintenanceBps) ? ` New positions here liquidate at ${bpsPct(Number(lim.maintenanceFloorBps))} maintenance.` : ""}`;
  }
  /** Quick amounts: 10 / 50 / 100 / 500 USDC and Max (all the paper cash). */
  let chipCash = NaN;
  function drawColChips() {
    const cash = account ? Math.floor(Number(account.cash) * 100) / 100 : NaN;
    if (cash === chipCash && colChips.childElementCount) { for (const b of Array.from(colChips.children)) b.classList.toggle("on", b.getAttribute("data-amt") === col.value.trim()); return; }
    chipCash = cash; clear(colChips);
    for (const a of [10, 50, 100, 500, "max"] as const) {
      const val = a === "max" ? (Number.isFinite(cash) ? String(cash) : "") : String(a);
      const b = h("button", { class: "chip", "data-amt": val, disabled: !Number.isFinite(cash) || (a !== "max" && a > cash) || (a === "max" && cash <= 0), onclick: () => { col.value = val; drawTicket(); } }, a === "max" ? "Max" : String(a));
      b.classList.toggle("on", val === col.value.trim()); colChips.append(b);
    }
  }
  /** Tick labels under the slider and preset chips (2x 5x 10x 20x, capped by the market's max). */
  function drawLevScale(maxL: number) {
    const key = String(maxL);
    if (key !== levKey) {
      levKey = key; clear(levTicks); clear(levChips);
      const presets = [2, 5, 10, 20].filter((x) => x <= maxL);
      // tick labels never closer than 13% of the track, so "1x" and "2x" do not collide on a 20x market
      const stops: number[] = [];
      for (const v of [1, ...presets.filter((x) => x < maxL), maxL]) { const f = maxL > 1 ? (v - 1) / (maxL - 1) : 0, last = stops.length ? (stops[stops.length - 1] - 1) / (maxL - 1) : -1; if (f - last >= 0.13) stops.push(v); else if (v === maxL) { stops.pop(); stops.push(v); } }
      for (const v of stops) { const f = maxL > 1 ? (v - 1) / (maxL - 1) : 0; levTicks.append(h("span", { style: `left:calc(${(f * 100).toFixed(2)}% + ${((0.5 - f) * 22).toFixed(1)}px)` }, `${v}x`)); }
      for (const v of Array.from(new Set([...presets, ...(presets.includes(maxL) ? [] : [maxL])]))) levChips.append(h("button", { class: "chip", "data-lev": String(v), onclick: () => { lev.value = String(v); drawTicket(); } }, presets.includes(v) ? `${v}x` : `Max ${v}x`));
    }
    for (const b of Array.from(levChips.children)) b.classList.toggle("on", Math.abs(Number(b.getAttribute("data-lev")) - Number(lev.value)) < 0.05);
    const f = maxL > 1 ? (Number(lev.value) - 1) / (maxL - 1) : 0; lev.style.setProperty("--fill", `${(f * 100).toFixed(1)}%`);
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
  const setMsgIfIdle = (t: string) => { if (!busy && msg.className.startsWith("muted")) msg.textContent = t; };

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
        const p = previewOpen({ side, tier: Number(m.tier ?? 0), collateral: c ?? 0n, leverageX100: Math.round(Number(lev.value) * 100), fillQ64: limitMode ? limitQ! : fill, maxLeverage: marketMaxLeverage(m), feeSurchargeBps: Number(m.limits?.feeSurchargeBps) || 0 });
        if (!c || !p.ok) throw new Error(p.reason ?? "Enter paper collateral.");
        body.collateral = usdcToString(c); body.size = usdcToString(p.sizeUsd);
        const tg = triggerState(m, decOf(m), limitQ);
        if (tg.problem) throw new Error(tg.problem);
        if (tg.sl !== null) body.stopLossQ64 = tg.sl.toString();
        if (tg.tp !== null) body.takeProfitQ64 = tg.tp.toString();
      }
      const r = await paperApi.order(body);
      if (r.status === "placed") { notify(`Limit order placed (paper): ${fmtUsd(r.order?.sizeUsd)} USDC ${side}. ${fmtUsd(r.order?.collateral)} USDC is reserved until it fills, you cancel it or it expires.`); slIn.value = ""; tpIn.value = ""; }
      else if (r.status === "rejected") setMsg(r.reason === "price_out_of_bounds" ? "The price moved outside your slippage limit. Nothing was taken; try again." : "This market is warming up. Nothing was taken.", true);
      else { if (!closing) { slIn.value = ""; tpIn.value = ""; } notify(closing ? `Closed (paper). Realised ${fmtSigned(r.realizedPnl)} USDC, fee ${fmtUsd(r.fee)}.` : `Filled (paper): ${fmtUsd(r.sizeUsd)} USDC ${side} at ${px(r.fillQ64, m)}${decOf(m) === "usd" ? " USD" : " SOL"}, fee ${fmtUsd(r.fee)}.${r.triggerNote ? ` (${str(r.triggerNote)})` : ""}`); }
    } catch (e) { setMsg(errMsg(e), true); }
    busy = false;
    await refresh();
  }

  // ---- positions panel ------------------------------------------------------------------------------------------
  const posCard = h("div", { id: "paperPos" });
  const posBody = h("div", { class: "pbody" });
  const sheetHost = h("div");
  posCard.append(posBody, sheetHost);
  const sideBadge = (s: string, lev?: number) => h("span", { class: `sbadge ${s === "long" ? "long" : "short"}` }, lev !== undefined ? `${s} ${+lev.toFixed(1)}x` : s);
  const cell = (k: string, v: string | HTMLElement, hook?: string) => h("div", { class: "kc", "data-k": hook }, h("span", { class: "k" }, k), h("span", { class: "mono v" }, v));
  /** One level cell: price, % from entry, and why it is retrying if the last attempt was refused. */
  const levelCell = (q: unknown, p: Json): (HTMLElement | string)[] => (q ? [px(q, p), h("span", { class: "muted pc" }, ` ${fmtPctFrom(str(q), str(p.entryQ64))}`)] : ["–"]);
  /** Funding accrued on a position since it was opened or last changed: "$1.20 paid" or "$0.40 received" (the API's `fundingOwed`: positive = the position pays). */
  const fundingPaidText = (v: unknown): string => { const x = Number(v); return !Number.isFinite(x) ? "–" : x > 0 ? `${fmtUsd(x)} paid` : x < 0 ? `${fmtUsd(-x)} received` : "0.00"; };
  function positionCardEl(p: Json): HTMLElement {
    const pnl = Number(p.unrealizedPnl), basis = Number(p.basis), roi = basis > 0 ? (pnl / basis) * 100 : NaN;
    const refusal = p.triggerRefusal ? h("p", { class: "err small" }, `SL/TP not filled: ${orderReasonWords(str(p.triggerRefusal.reason))}`) : null;
    return h("div", { class: "pcard pt-card", "data-pos": `${str(p.mint)}:${str(p.side)}` },
      h("div", { class: "pc-h" }, tokenAvatar(symOf(p), 36), h("div", { class: "pc-t" }, h("b", null, symOf(p)), marketTag(p)), sideBadge(str(p.side), Number(p.leverage))),
      h("div", { class: "pc-pnl" }, h("span", { class: `mono big ${cls(pnl)}` }, `${fmtSigned(p.unrealizedPnl)} USDC`), h("span", { class: `mono ${cls(pnl)}` }, Number.isFinite(roi) ? pctText(roi, 1) : "")),
      h("div", { class: "kgrid" }, cell("Size", fmtUsd(p.sizeUsd)), cell("Margin", fmtUsd(p.collateral)), cell("Liq.", p.liquidationQ64 ? px(p.liquidationQ64, p) : "–", "liq"),
        cell("Entry", px(p.entryQ64, p)), cell("Mark", px(p.markQ64, p)), cell("Equity", fmtUsd(p.equity))),
      h("div", { class: "kgrid two" }, cell("Funding so far", fundingPaidText(p.fundingOwed), "fund")),
      h("div", { class: "kgrid two" }, cell("Take profit", h("span", null, ...levelCell(p.takeProfitQ64, p)), "tp"), cell("Stop loss", h("span", null, ...levelCell(p.stopLossQ64, p)), "sl")),
      refusal,
      h("div", { class: "pc-a" }, h("button", { class: "closeb", onclick: () => void closePos(p) }, "Close"), h("button", { onclick: () => openTpsl(p) }, "TP/SL"), h("button", { onclick: () => openCard(positionCard(p)) }, "Share")));
  }
  function orderCardEl(o: Json): HTMLElement {
    const now = Date.now() / 1000;
    return h("div", { class: "ocard pt-card" },
      h("div", { class: "pc-h" }, tokenAvatar(symOf(o), 36), h("div", { class: "pc-t" }, h("b", null, symOf(o)), marketTag(o)), h("span", { class: "sbadge " + (o.side === "long" ? "long" : "short") }, `limit ${str(o.side)}`)),
      h("div", { class: "kgrid" }, cell("Limit", px(o.limitQ64, o)), cell("Size", fmtUsd(o.sizeUsd)), cell("Margin", fmtUsd(o.collateral)), cell("Expires", `in ${fmtDuration(Number(o.expiresTs) - now)}`), cell("Status", orderReasonWords(o.reason ? str(o.reason) : null))),
      h("div", { class: "pc-a one" }, h("button", { onclick: () => void cancelOrder(o) }, "Cancel")));
  }

  /** The stop-loss / take-profit editor: ONE bottom sheet for the whole page, kept outside the 5 s redraws so typing is never interrupted. */
  function openTpsl(p: Json) {
    clear(sheetHost);
    const dec = decOf(p), entry = BigInt(str(p.entryQ64) || "0"), mark = BigInt(str(p.markQ64) || "0"), sd = p.side === "long" ? 0 : 1, long = p.side === "long";
    const opener = document.activeElement as HTMLElement | null;
    const st = { sl: p.stopLossQ64 ? String(dec === "usd" ? p.stopLossUsd : p.stopLossSol) : "", tp: p.takeProfitQ64 ? String(dec === "usd" ? p.takeProfitUsd : p.takeProfitSol) : "" };
    const note = h("p", { class: "muted small", role: "status" });
    const fmtIn = (q: bigint) => String(Number(q64ToSolPerToken(q, dec).toPrecision(8)));
    const slI = h("input", { class: "num", inputmode: "decimal", placeholder: "optional", "aria-label": `Stop-loss price (${unitLabel(dec)})`, value: st.sl, oninput: () => { st.sl = slI.value; hint(); } }) as HTMLInputElement;
    const tpI = h("input", { class: "num", inputmode: "decimal", placeholder: "optional", "aria-label": `Take-profit price (${unitLabel(dec)})`, value: st.tp, oninput: () => { st.tp = tpI.value; hint(); } }) as HTMLInputElement;
    const chips = (target: HTMLInputElement, pcts: number[], key: "sl" | "tp") => h("div", { class: "chips four" }, ...pcts.map((pc) => h("button", { class: "chip", onclick: () => { const q = levelFromPct(entry, pc); if (q) { target.value = fmtIn(q); st[key] = target.value; hint(); } } }, `${pc > 0 ? "+" : "−"}${Math.abs(pc)}%`)));
    function hint() {
      const sl = parsePriceInput(st.sl, dec), tp = parsePriceInput(st.tp, dec);
      const bad = st.sl.trim() && !sl ? "Stop-loss is not a valid price." : st.tp.trim() && !tp ? "Take-profit is not a valid price."
        : sl && triggerProblem(sd, "sl", sl, [mark]) ? `Stop-loss ${triggerProblem(sd, "sl", sl, [mark])}.` : tp && triggerProblem(sd, "tp", tp, [mark]) ? `Take-profit ${triggerProblem(sd, "tp", tp, [mark])}.` : "";
      note.className = bad ? "err small" : "muted small";
      note.textContent = bad || [tp ? `TP ${fmtPctFrom(tp, str(p.entryQ64))} from entry` : "", sl ? `SL ${fmtPctFrom(sl, str(p.entryQ64))} from entry` : ""].filter(Boolean).join(" · ");
    }
    const close = () => { clear(sheetHost); document.body.classList.remove("noscroll"); opener?.focus?.(); };
    const save = async () => {
      const sl = parsePriceInput(st.sl, dec), tp = parsePriceInput(st.tp, dec);
      try { await paperApi.setTriggers(str(p.mint), str(p.side), { stopLossQ64: sl === null ? null : sl.toString(), takeProfitQ64: tp === null ? null : tp.toString() }); }
      catch (e) { note.className = "err small"; note.textContent = errMsg(e); return; }
      close(); notify("Stop-loss / take-profit saved (paper).");
      await refresh();
    };
    hint();
    const sheet = h("div", { class: "sheet", role: "dialog", "aria-modal": "true", "aria-label": `TP/SL for ${symOf(p)} ${str(p.side)}` },
      h("div", { class: "sheet-grab", "aria-hidden": "true" }),
      h("div", { class: "sheet-h" }, h("h3", null, `TP/SL · ${symOf(p)} ${str(p.side)}`), h("button", { class: "iconbtn", "aria-label": "Close", onclick: close }, icon("close"))),
      h("p", { class: "muted small" }, `Entry ${px(p.entryQ64, p)} · Mark ${px(p.markQ64, p)} (${unitLabel(dec)})`),
      h("div", { class: "fld" }, h("label", null, "Take profit"), tpI, chips(tpI, long ? [10, 25, 50, 100] : [-10, -25, -50, -75], "tp")),
      h("div", { class: "fld" }, h("label", null, "Stop loss"), slI, chips(slI, long ? [-10, -25, -50, -75] : [10, 25, 50, 100], "sl")),
      note,
      h("div", { class: "sheet-a" }, h("button", { class: "primary", onclick: () => void save() }, "Save"), h("button", { onclick: close }, "Cancel")));
    const back = h("div", { class: "sheet-back", onclick: close });
    sheetHost.append(back, sheet);
    sheet.addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Escape") close(); });
    document.body.classList.add("noscroll");
    tpI.focus();
  }

  // ---- shareable PnL card (client-side canvas, nothing leaves the browser) ---------------------------------------
  const num = (v: unknown): number => Number(v);
  /** The card's default label: the public display name, else this season's pseudonym. Never the wallet (docs/privacy.md). */
  const cardName = (): string => str((account?.identity as Json | undefined)?.cardName);
  function positionCard(p: Json): PnlCardInput {
    const basis = num(p.basis), pnl = num(p.unrealizedPnl);
    return { symbol: str(p.symbol) || shortAddr(str(p.mint)), side: p.side === "short" ? "short" : "long", leverage: num(p.leverage), roiPct: basis > 0 ? (pnl / basis) * 100 : NaN, pnlUsd: pnl,
      entry: q64ToSolPerToken(str(p.entryQ64), decOf(p)), exit: q64ToSolPerToken(str(p.markQ64), decOf(p)), quote: p.quote === "usd" ? "usd" : "sol", status: "open", pseudonym: cardName(), ts: Math.floor(Date.now() / 1000) };
  }
  function tradeCard(t: Json): PnlCardInput {
    const basis = num(t.basis), col = num(t.collateral), dec: PriceUnit = t.quote === "usd" ? "usd" : Number.isInteger(t.decimals) ? Number(t.decimals) : 6;
    return { symbol: str(t.symbol) || shortAddr(str(t.mint)), side: t.side === "short" ? "short" : "long", leverage: col > 0 ? num(t.sizeUsd) / col : NaN, roiPct: basis > 0 ? (num(t.pnl) / basis) * 100 : NaN, pnlUsd: num(t.pnl),
      entry: t.entryQ64 ? q64ToSolPerToken(str(t.entryQ64), dec) : null, exit: q64ToSolPerToken(str(t.fillQ64), dec), quote: t.quote === "usd" ? "usd" : "sol", status: "closed", pseudonym: cardName(), ts: num(t.ts) };
  }
  function closedList(): HTMLElement {
    if (!closedTrades.length) return h("p", { class: "muted" }, "No closed paper trades yet.");
    return h("div", { class: "tlist pt-card" }, ...closedTrades.map((t) => {
      const basis = num(t.basis);
      return h("div", { class: "tcard" },
        h("div", { class: "tc-l" }, h("b", null, `${str(t.symbol) || shortAddr(str(t.mint))} ${str(t.side)}${t.kind === "liquidation" ? " (liquidated)" : t.kind === "adl" ? " (ADL)" : t.kind === "void" ? ` (voided: ${str(t.voidReason) || "market delisted"})` : ""}${t.trigger ? ` · ${str(t.trigger)}` : ""}`), h("span", { class: "muted small" }, fmtAgo(num(t.ts))),
          t.kind === "adl" ? h("span", { class: "muted small adl-note" }, adlNote(px(t.fillQ64, t), t.quote === "usd")) : null,
          t.kind === "void" ? h("span", { class: "muted small adl-note" }, voidNote(str(t.note))) : null),
        h("div", { class: "tc-r" }, h("b", { class: `mono ${cls(t.pnl)}` }, `${fmtSigned(t.pnl)} USDC`), h("span", { class: `mono small ${cls(t.pnl)}` }, basis > 0 ? pctText((num(t.pnl) / basis) * 100, 1) : "–")),
        h("button", { class: "sharesm", "aria-label": "Share this trade", onclick: () => openCard(tradeCard(t)) }, "Share"));
    }));
  }
  const fmtAgo = (ts: number): string => `${fmtDuration(Math.max(0, Date.now() / 1000 - ts))} ago`;
  /** A modal with the card on a 1200x630 canvas: download, copy (where the browser allows it) and a share-to-X link whose text we generate. */
  function openCard(base: PnlCardInput) {
    const opener = document.activeElement as HTMLElement | null;
    const input: PnlCardInput = { ...base };
    const canvas = document.createElement("canvas");
    canvas.setAttribute("role", "img"); canvas.setAttribute("aria-label", "Paper trade PnL card preview"); canvas.className = "cardcv";
    const nameIn = h("input", { class: "num", placeholder: "Name on the card (optional)", maxlength: "24", "aria-label": "Name on the card", oninput: () => redraw() }) as HTMLInputElement;
    const note = h("p", { class: "muted small", role: "status" });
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
    const close = () => { window.removeEventListener("keydown", onKey); overlay.remove(); document.body.classList.remove("noscroll"); opener?.focus?.(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    const closeB = h("button", { onclick: close }, "Close");
    const overlay = h("div", { class: "modal-back", role: "dialog", "aria-modal": "true", "aria-label": "Share your paper PnL card", onclick: (e: MouseEvent) => { if (e.target === overlay) close(); } },
      h("div", { class: "modal" }, h("div", { class: "sheet-h" }, h("h3", null, "Share your PnL card"), paperBadge()), canvas,
        h("div", { class: "fld" }, nameIn), h("div", { class: "mbtns" }, dl, copy, xLink, closeB), note,
        h("p", { class: "note" }, "The card is drawn in your browser and says it is a simulated paper trade. Nothing is uploaded; the X link opens a post with text we wrote, and you choose whether to attach the image.")));
    document.body.append(overlay); document.body.classList.add("noscroll");
    window.addEventListener("keydown", onKey);
    redraw();
    closeB.focus();
  }
  async function cancelOrder(o: Json) {
    try { await paperApi.cancelOrder(Number(o.id)); notify("Limit order cancelled; the collateral is back in your paper cash."); } catch (e) { notify(errMsg(e), true); }
    await refresh();
  }
  async function closePos(p: Json) {
    try {
      const m = await paperApi.market(str(p.mint), "5m");
      const fill = str(p.side === "long" ? m.fillQ64?.closeLong : m.fillQ64?.closeShort);
      const r = await paperApi.order({ mint: p.mint, side: p.side, action: "close", referencePriceQ64: fill, slippageBps: slippageBps(slip.value) });
      notify(r.status === "rejected" ? "The price moved outside your slippage limit. Nothing was taken." : `Closed (paper). Realised ${fmtSigned(r.realizedPnl)} USDC.`, r.status === "rejected");
    } catch (e) { notify(errMsg(e), true); }
    await refresh();
  }
  function drawPositions() {
    clear(posBody);
    const all = asArr(account?.positions);
    deps.onChange?.();
    if (!signedIn(signer) || !account) {
      posBody.append(h("div", { class: "pt-card connect-card", id: "posConnect" }, h("h3", null, "Your paper positions"), h("p", { class: "muted" }, "Connect a wallet to open paper positions and see them here. You can browse every market without one."),
        h("button", { class: "primary wide", onclick: () => void needWallet() }, signer.address() ? "Sign in" : "Connect to trade")));
      return;
    }
    // the market on screen first
    const sorted = [...all].sort((a, b) => Number(b.mint === marketMint) - Number(a.mint === marketMint));
    posBody.append(acctPos,
      h("h4", { class: "tipline" }, `Open positions (${all.length})`, tip("liquidation"), tip("adl")), ...(sorted.length ? sorted.map(positionCardEl) : [h("p", { class: "muted empty" }, "No open paper positions.")]),
      h("h4", null, `Open limit orders (${orders.length})`), ...(orders.length ? orders.map(orderCardEl) : [h("p", { class: "muted empty" }, "No open limit orders.")]),
      h("h4", null, "Recent closed trades"), closedList());
  }

  // ---- data loop ------------------------------------------------------------------------------------------------
  /** The market on screen from the server, with the candles of the chart's range. A 6 h / 24 h / 7 d chart re-reads its (big) candle list only every 30 s; between those the 3 s poll asks for the small 5 m answer, which carries the live price. */
  /** The market on screen was delisted (its pool drained or died): the server's explanation, shown in place of the ticket. */
  let delisted: { mint: string; msg: string } | null = null;
  async function fetchMarket(mint: string, force = false): Promise<Json | null> {
    const want = tf, big = want === "6h" || want === "24h" || want === "7d";
    const stale = force || !chart || chart.mint !== mint || chart.tf !== want || Date.now() - chart.at > 30_000;
    const range: Tf = big && !stale ? "5m" : want;
    const m = await paperApi.market(mint, range).then((r) => { if (delisted?.mint === mint) delisted = null; return r; }, (e) => { if (e instanceof PaperApiError && e.code === "market_delisted") delisted = { mint, msg: e.message }; return null; });
    if (m && range === want && mint === marketMint) chart = { mint, tf: want, at: Date.now(), candles: m.candles };
    return m;
  }
  async function refresh() {
    const ok = signedIn(signer);
    if (!ok) { account = null; orders = []; closedTrades = []; }
    try {
      if (ok) {
        account = await paperApi.account();
        orders = asArr((await paperApi.orders().catch(() => ({ orders: [] }))).orders);
        closedTrades = asArr((await paperApi.trades(40).catch(() => ({ trades: [] }))).trades).filter((t) => t.kind === "close" || t.kind === "reduce" || t.kind === "liquidation" || t.kind === "adl" || t.kind === "void").slice(0, 10);
      }
      const mint = currentMint(); marketMint = mint;
      market = mint ? await fetchMarket(mint) : null;
      if (!mint && visible && !document.hidden) void runSearch();
    } catch (e) { setMsgIfIdle(errMsg(e)); }
    drawAccount(); drawTicket(); drawPositions();
  }
  /** A lighter 3 s poll of just the open market, so its price and chart move between the 5 s full refreshes. */
  async function pollMarket(force = false) {
    const mint = marketMint;
    if (!visible || document.hidden || !mint || busy) return;
    const m = await fetchMarket(mint, force);
    if (!m || mint !== marketMint || busy) return;
    market = m; drawTicket();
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
    if (m !== marketMint) { marketMint = m; market = null; chart = null; drawTicket(); drawPositions(); void refresh(); } };

  // ---- Leaders / Vault / stats ----------------------------------------------------------------------------------
  let lbMetric = "pnl", lbSeason = "current";
  /** `section` picks one screen ("leaders" or "vault", which also holds the stats); with none, all of them are stacked (the full app's Paper tab). */
  async function tabView(box: HTMLElement, live: () => boolean, again: () => void, section?: "leaders" | "vault") {
    if (!section) box.append(h("div", { class: "sh" }, h("h2", null, "Paper"), paperBadge()), h("p", { class: "warn" }, "Paper trading only. No deposits, no prizes."));
    // The leaderboard is public: signed out, the Leaders screen shows it without an account. The vault needs a wallet.
    const anon = !signedIn(signer) && section === "leaders";
    if (!anon) {
      if (section === "vault" && !signedIn(signer) && !signer.address()) {
        box.append(h("div", { class: "card pt-card connect-card", id: "vaultConnect" }, h("h3", null, "Paper vault"), h("p", { class: "muted" }, "Connect a wallet to deposit paper USDC into the vault and see its stats."),
          h("button", { class: "primary wide", onclick: () => void needWallet() }, "Connect wallet")));
        return;
      }
      if (!gate(box, signer, again)) return;
    }
    const out = h("p", { class: "muted small", role: "status" });
    const act = (f: () => Promise<unknown>, ok: string) => async () => { try { await f(); out.className = "muted small"; out.textContent = ok; toast(ok); } catch (e) { out.className = "err small"; out.textContent = errMsg(e); } if (live()) { clear(box); again(); } };
    const wantLb = section !== "vault", wantVault = section !== "leaders";
    const [lp, stats, board, acc, seasons] = await Promise.all([
      wantVault ? paperApi.lp() : Promise.resolve({} as Json), wantVault ? paperApi.stats() : Promise.resolve({} as Json),
      wantLb && !(anon && lbMetric === "invites") ? paperApi.leaderboard(lbMetric, lbSeason).catch(() => paperApi.leaderboard(lbMetric, "all")) : Promise.resolve({} as Json),
      anon ? Promise.resolve({} as Json) : paperApi.account(), wantLb ? paperApi.seasons().catch(() => ({}) as Json) : Promise.resolve({} as Json)]);
    if (!live()) return;
    if (wantVault && !anon) box.append(h("div", { class: "strip pt-card flat" }, stripCell("Equity", accountValueView(acc).equity ?? "–", "equity", accountValueView(acc).note), stripCell("Cash", fmtUsd(acc.cash), "cash"), stripCell("PnL", h("span", { class: cls(acc.pnl) }, fmtSigned(acc.pnl)), "pnl")));
    box.append(out);
    if (wantLb && !anon) box.append(inviteCard(), privacyCard(acc, again));

    if (wantVault) {
      const v: Json = lp.vault ?? {}, w: Json | null = lp.withdrawal ?? null;
      const dep = h("input", { class: "num", inputmode: "decimal", placeholder: "Paper USDC", "aria-label": "Deposit amount (paper USDC)" }) as HTMLInputElement;
      const sh = (() => { try { return BigInt(str(lp.shares) || "0"); } catch { return 0n; } })();
      const pct = (p: bigint) => h("button", { class: "chip", disabled: sh === 0n || !!w, onclick: act(() => paperApi.lpRequest(p === 100n ? "all" : ((sh * p) / 100n).toString()), "Withdrawal requested (paper).") }, `${p}%`);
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
      box.append(h("div", { class: "card pt-card" }, h("div", { class: "phead" }, h("h3", { class: "tipline" }, "Paper vault", tip("vault")), paperBadge()),
        h("p", { class: "risk-box", id: "vaultRisk", role: "note" }, h("b", null, "Risk. "), VAULT_RISK.replace(/^Risk: v/, "V")),
        h("div", { class: "strip flat" }, stripCell("My value", `${fmtUsd(lp.value)} USDC`, "lpvalue"), stripCell("My shares", sh.toLocaleString("en-US"), "lpshares"), stripCell("LP assets", fmtUsd(v.lpAssets), "lpassets")),
        kv([["Share price (per 1B shares)", `${fmtUsd(v.sharePrice, 4)} USDC`], ["Total shares", Number(v.totalShares).toLocaleString("en-US")], ["Trader collateral held", `${fmtUsd(v.traderCollateral)} USDC`], ["LP holders", String(v.lpHolders ?? "–")]]),
        h("h4", null, "Deposit paper USDC"),
        h("div", { class: "amt" }, dep, h("span", { class: "suf" }, "USDC")),
        h("button", { class: "primary wide", onclick: act(async () => { const a = parseUsdc(dep.value); if (!a) throw new Error("Enter a paper USDC amount."); await paperApi.lpDeposit(usdcToString(a)); }, "Deposited (paper).") }, "Deposit"),
        h("h4", null, "Withdraw"), wBox,
        w ? null : h("div", { class: "chips four" }, pct(25n), pct(50n), pct(75n), pct(100n)),
        h("p", { class: "note" }, h("span", { class: "tipline" }, h("b", null, "ADL"), tip("adl")), " can also close big winning positions early if the vault is under strain. How withdrawals work: request a withdrawal, wait 24 hours, then you have a 24-hour window to complete it. You are paid the lower of the share value at the request and at completion, so you share any loss in between. If you cancel a request you cannot make a new one for 24 hours. Vault profit comes from fees, funding and trader losses; it is all simulated.")));
    }

    if (wantLb) {
      const seg = (opts: string[], cur: string, set: (s: string) => void, labels: Record<string, string> = {}) => h("div", { class: "chips" }, ...opts.map((o) => h("button", { class: "chip", "aria-pressed": String(o === cur), onclick: () => { set(o); clear(box); again(); } }, labels[o] ?? o)));
      // Season switcher: the current season, the last few finished ones, and all time. The countdown ticks while the tab is shown.
      const past = asArr(seasons.past).slice(0, 3), curS: Json | null = seasons.current ?? null;
      const seasonOpts = ["current", ...past.map((s) => String(s.index)), "all"];
      const seasonLabels: Record<string, string> = { current: curS ? `Season ${curS.index}` : "Current", all: "All time", ...Object.fromEntries(past.map((s) => [String(s.index), `Season ${s.index}`])) };
      if (!seasonOpts.includes(lbSeason)) lbSeason = "current";
      const countdown = h("p", { class: "pill-timer", role: "timer" });
      const endTs = Number(board.endTs ?? 0), startTs = Number(board.startTs ?? seasons.upcoming?.startTs ?? 0);
      const paintCountdown = () => {
        const now = Date.now() / 1000;
        countdown.textContent = board.season === "all" ? "All time: every closed paper trade counts."
          : board.upcoming || (board.season === "current" && !curS) ? `The first season starts in ${fmtDuration(startTs - now)}.`
          : board.current && endTs > now ? `Season ${board.season} ends in ${fmtDuration(endTs - now)}`
          : board.season !== undefined ? `Season ${board.season} has ended (trades closed ${new Date(Number(board.startTs) * 1000).toISOString().slice(0, 10)} to ${new Date((endTs - 1) * 1000).toISOString().slice(0, 10)}).` : "";
      };
      paintCountdown();
      const cdTimer = window.setInterval(() => { if (!live() || !countdown.isConnected) window.clearInterval(cdTimer); else paintCountdown(); }, 1000);
      const rows = asArr(board.leaders);
      const invites = lbMetric === "invites";
      const rowEl = (r: Json) => {
        // Private traders come as `name` = their season pseudonym and no wallet; `mine` marks the caller's own row (docs/privacy.md).
        const name = str(r.name) || str(r.displayName) || (r.wallet ? shortAddr(str(r.wallet)) : "paper trader"), roi = Number(r.roiBps) / 100;
        const mine = !!board.me && (r.mine === true || (!!r.wallet && r.wallet === signer.address()));
        if (invites) return h("div", { class: `lrow${mine ? " mine" : ""}${Number(r.rank) <= 3 ? ` top${r.rank}` : ""}`, "data-invite-row": "" },
          h("span", { class: "lrank mono" }, String(r.rank)), tokenAvatar(name, 38),
          h("span", { class: "ln" }, h("b", null, name), h("span", { class: "muted small" }, `${r.invited} invited`)),
          h("span", { class: "lr" }, h("b", { class: "mono big up" }, `${r.activeInvites} active`), h("span", { class: `mono small ${cls(r.pnl)}` }, `${fmtSigned(r.pnl)} USDC`)));
        return h("div", { class: `lrow${mine ? " mine" : ""}${Number(r.rank) <= 3 ? ` top${r.rank}` : ""}` },
          h("span", { class: "lrank mono" }, String(r.rank)), tokenAvatar(name, 38),
          h("span", { class: "ln" }, h("b", null, name), h("span", { class: "muted small" }, `Win ${fmtPct(Number(r.winRate) * 100, 0)} · ${r.trades} trades`)),
          h("span", { class: "lr" }, h("b", { class: `mono big ${cls(roi)}` }, pctText(roi, 1)), h("span", { class: `mono small ${cls(r.pnl)}` }, `${fmtSigned(r.pnl)} USDC`)));
      };
      const me = board.me as Json | undefined, myRank = me ? rows.find((r) => r.mine === true || (!!r.wallet && r.wallet === signer.address()))?.rank : undefined;
      box.append(h("div", { class: "card pt-card lb" }, h("div", { class: "phead" }, h("h3", null, "Paper leaderboard"), paperBadge()),
        countdown, seg(["pnl", "roi", "invites"], lbMetric, (s) => { lbMetric = s; }, { pnl: "PnL", roi: "ROI", invites: "Invites" }), seg(seasonOpts, lbSeason, (s) => { lbSeason = s; }, seasonLabels),
        h("p", { class: "muted small" }, board.season !== "all" && board.current ? "Accounts are not reset; seasons only scope this board." : ""),
        anon && invites ? h("div", { class: "inv-gate", "data-invites-gate": "" }, h("p", { class: "muted" }, "The invites ranking is for signed-in players. Connect a wallet to see it and get your own invite link."), h("button", { class: "primary wide", onclick: () => void needWallet() }, signer.address() ? "Sign in" : "Connect wallet"))
        : rows.length ? h("div", { class: "lrows" }, ...rows.map(rowEl)) : h("p", { class: "muted empty" }, invites ? `No ranked inviters yet. A friend counts once they have closed ${board.minTrades ?? 3} paper trades.` : `No ranked paper traders yet (minimum ${board.minTrades ?? 3} closed trades).`),
        h("p", { class: "note" }, str(board.note))));
      if (me && invites) box.append(h("div", { class: "me-pin" }, h("span", { class: "k" }, "You"), h("b", { class: "mono" }, myRank ? `#${myRank}` : "Unranked"), h("span", { class: "grow" }), h("b", { class: "mono" }, `${me.activeInvites} active`), h("span", { class: "mono small muted" }, `${me.invited} invited`)));
      else if (me) box.append(h("div", { class: "me-pin" }, h("span", { class: "k" }, "You"), h("b", { class: "mono" }, myRank ? `#${myRank}` : "Unranked"), h("span", { class: "grow" }), h("b", { class: `mono ${cls(Number(me.roiBps))}` }, pctText(Number(me.roiBps) / 100, 1)), h("span", { class: `mono small ${cls(me.pnl)}` }, `${fmtSigned(me.pnl)} USDC · ${me.trades} trades`)));
    }

    if (wantVault) {
      const o: Json = stats.overall ?? {};
      const mk = asArr(stats.markets);
      box.append(h("div", { class: "card pt-card" }, h("div", { class: "phead" }, h("h3", null, "Paper stats"), paperBadge()),
        kv([["Open interest long / short", `${fmtUsd(o.oiLong)} / ${fmtUsd(o.oiShort)} USDC`], ["Net trader PnL (realised)", h("b", { class: cls(o.traderRealizedPnl) }, `${fmtSigned(o.traderRealizedPnl)} USDC`)],
          ["Vault PnL", h("b", { class: cls(o.vaultPnl?.total) }, `${fmtSigned(o.vaultPnl?.total)} USDC`)], ["… from fees", `${fmtSigned(o.vaultPnl?.fromFees)} USDC`],
          ["… from trader losses", `${fmtSigned(o.vaultPnl?.fromTraderLosses)} USDC`], ["… from funding", `${fmtSigned(o.vaultPnl?.fromFunding)} USDC`],
          ["Volume · trades", `${fmtUsd(o.volume, 0)} USDC · ${o.trades ?? 0}`], ["Active traders 24h / 7d", `${o.activeTraders24h ?? 0} / ${o.activeTraders7d ?? 0}`],
          ["Liquidations · ADLs", `${o.liquidations ?? 0} · ${o.adls ?? 0}`]]),
        h("h4", null, "Per market"),
        ...(mk.length ? mk.map((m) => h("details", { class: "p-det mstat" }, h("summary", null, h("span", null, `${str(m.symbol) || shortAddr(str(m.mint))} · tier ${m.tier}`), h("span", { class: `mono small ${cls(m.netTraderPnl)}` }, fmtSigned(m.netTraderPnl))),
          h("div", { class: "p-det-body" }, kv([["Long / short OI", `${fmtUsd(m.oiLong)} / ${fmtUsd(m.oiShort)}`], ["Net trader PnL", fmtSigned(m.netTraderPnl)], ["Vault PnL", fmtSigned(m.vaultPnl?.total)], ["Fees", fmtSigned(m.vaultPnl?.fromFees)],
            ["Trader losses", fmtSigned(m.vaultPnl?.fromTraderLosses)], ["Funding", fmtSigned(m.vaultPnl?.fromFunding)], ["Budget used", `${bpsPct(m.budgetUsedBps)}${m.adlMode ? " ADL" : m.reduceOnly ? " reduce-only" : ""}`]])))) : [h("p", { class: "muted" }, "No paper markets have traded yet.")]),
        h("p", { class: "note" }, "Net trader PnL is realised and net of fees and funding. Budget used is net trader profit as a share of the market's loss budget; at 100% the market goes reduce-only.")));
    }
  }

  return {
    ticket, posCard, tabView, refresh, mintChanged, inviteCard,
    start() { loop(); window.clearInterval(mTimer); mTimer = window.setInterval(() => void pollMarket(), 3_000); },
    setVisible(v: boolean) { visible = v; ticket.hidden = !v; if (v) { drawAccount(); drawTicket(); void refresh(); } },
    get visible() { return visible; },
    get positionCount() { return asArr(account?.positions).length; },
  };
}
