import { clear, h as hh } from "../social/dom";
import { drawChart, icon, type Sample } from "./ui";

/**
 * The admin statistics page (admin wallets only; the account menu offers it once GET /paper/admin/stats has answered 200). Everything shown is an
 * aggregate from the server's own database: no third-party script, no cookie, no per-visitor tracking. Text nodes only (the dom.ts helper).
 */
type Kid = Node | string | number | null | undefined | false;
const h = (tag: string, attrs?: Parameters<typeof hh>[1], ...kids: Kid[]) => hh(tag, attrs ?? null, ...kids);
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const compact = (n: number, money = false): string => {
  const a = Math.abs(n), p = money ? "$" : "";
  const t = a >= 1e9 ? `${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `${(a / 1e6).toFixed(2)}M` : a >= 1e4 ? `${(a / 1e3).toFixed(1)}K` : a >= 100 || Number.isInteger(a) ? Math.round(a).toLocaleString("en-US") : a.toFixed(2);
  return `${n < 0 ? "−" : ""}${p}${t}`;
};
/** "+12%", "−5%", "new" when yesterday was 0 and today is not, "—" when both are 0. */
export function deltaText(today: number, yday: number): string {
  if (yday === 0) return today === 0 ? "—" : "new";
  const d = ((today - yday) / yday) * 100;
  return `${d > 0 ? "+" : d < 0 ? "−" : ""}${Math.abs(d) >= 100 ? Math.round(Math.abs(d)) : Math.abs(d).toFixed(0)}%`;
}

export const KPIS: { key: string; label: string; money?: boolean }[] = [
  { key: "signIns", label: "New sign-ins" }, { key: "activeTraders", label: "Active traders" }, { key: "tradesOpened", label: "Trades opened" }, { key: "tradesClosed", label: "Trades closed" },
  { key: "volumeUsd", label: "Paper volume", money: true }, { key: "liquidations", label: "Liquidations" }, { key: "challengeEntrants", label: "Challenge entrants" },
];

/** Bar chart on a canvas: one bar per day, the last one (today, still filling) lighter. */
export function drawBars(cv: HTMLCanvasElement, vals: number[]) {
  const w = cv.clientWidth, ht = cv.clientHeight;
  if (!w || !ht) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  cv.width = Math.round(w * dpr); cv.height = Math.round(ht * dpr);
  const g = cv.getContext("2d");
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, ht);
  const max = Math.max(1, ...vals), n = Math.max(1, vals.length), gap = 2, bw = Math.max(1, (w - gap * (n - 1)) / n), top = 6, base = ht - 2;
  g.strokeStyle = "rgba(255,255,255,.08)"; g.lineWidth = 1; g.beginPath(); g.moveTo(0, base + 0.5); g.lineTo(w, base + 0.5); g.stroke();
  vals.forEach((v, i) => {
    const bh = v <= 0 ? 0 : Math.max(2, (v / max) * (base - top));
    g.fillStyle = i === n - 1 ? "rgba(127,155,255,.55)" : "rgb(127,155,255)";
    g.fillRect(i * (bw + gap), base - bh, bw, bh);
  });
}

export interface AdminPage { el: HTMLElement; redraw: () => void }

/** Builds the page for one stats answer. `onBack` closes it; `onRefresh` reloads it. */
export function adminPage(d: Json, onBack: () => void, onRefresh: () => void): AdminPage {
  const daily = arr(d.daily), today = daily[daily.length - 1] ?? {}, yday = daily[daily.length - 2] ?? {};
  const draws: (() => void)[] = [];
  const tile = (label: string, value: string, sub: string, key = "") => h("div", { class: "adm-tile", "data-kpi": key }, h("span", { class: "k" }, label), h("b", { class: "v mono" }, value), h("span", { class: "s muted small" }, sub));
  const kpis = h("div", { class: "adm-grid" }, ...KPIS.map((k) => {
    const t = num(today[k.key]), y = num(yday[k.key]);
    return tile(k.label, compact(t, k.money), `yesterday ${compact(y, k.money)} · ${deltaText(t, y)}`, k.key);
  }));
  const tot = (d.totals ?? {}) as Json;
  const totals = h("div", { class: "adm-grid" },
    tile("Paper accounts", compact(num(tot.accounts)), `${compact(num(tot.signedInUsers))} signed in ever`, "accounts"),
    tile("With a trade", compact(num(tot.withTrade)), "at least 1 fill", "withTrade"),
    tile(`${num(tot.minClosedTrades) || 3}+ closed trades`, compact(num(tot.withClosedTrades)), "counted as active", "withClosed"));
  const chartCard = (title: string, key: string, kind: "bars" | "line", money = false) => {
    const vals = daily.map((x) => num(x[key])), cv = h("canvas", { class: "adm-cv", role: "img", "aria-label": `${title}, last ${vals.length} days` }) as HTMLCanvasElement;
    const total = vals.reduce((s, v) => s + v, 0), first = str(daily[0]?.date), last = str(daily[daily.length - 1]?.date);
    draws.push(() => (kind === "bars" ? drawBars(cv, vals) : drawChart(cv, vals.map((v, i): Sample => ({ t: i, v })))));
    return h("div", { class: "adm-card", "data-chart": key }, h("div", { class: "adm-ch" }, h("b", null, title), h("span", { class: "muted small mono" }, `30 d: ${compact(total, money)}`)), cv, h("div", { class: "adm-ax muted small" }, h("span", null, first.slice(5)), h("span", null, last.slice(5))));
  };
  const charts = h("div", { class: "adm-charts" }, chartCard("New sign-ins", "signIns", "bars"), chartCard("Active traders", "activeTraders", "line"), chartCard("Trades closed", "tradesClosed", "bars"),
    chartCard("Trades opened", "tradesOpened", "bars"), chartCard("Paper volume (USD)", "volumeUsd", "bars", true), chartCard("Liquidations", "liquidations", "bars"), chartCard("Challenge entrants", "challengeEntrants", "line"));

  const markets = arr(d.topMarkets);
  const marketCards = markets.length ? h("div", { class: "adm-list" }, ...markets.map((m, i) => h("div", { class: "adm-row", "data-market": "" },
    h("span", { class: "rk mono" }, String(i + 1)), h("span", { class: "nm" }, h("b", null, str(m.symbol)), h("span", { class: "muted small" }, `${str(m.type)} · ${num(m.trades)} fills · ${num(m.traders)} traders`)), h("b", { class: "mono" }, compact(num(m.volumeUsd), true)))))
    : h("p", { class: "muted" }, "No trades in the last 7 days.");
  const traders = arr(d.topTraders);
  const traderCards = traders.length ? h("div", { class: "adm-list" }, ...traders.map((t, i) => h("div", { class: "adm-row", "data-trader": "" },
    h("span", { class: "rk mono" }, String(i + 1)), h("span", { class: "nm" }, h("b", null, str(t.displayName) || str(t.shortWallet)), h("span", { class: "muted small" }, `${str(t.shortWallet)} · ${num(t.trades)} closed`)),
    h("b", { class: `mono ${num(t.pnlUsd) >= 0 ? "up" : "down"}` }, `${num(t.pnlUsd) >= 0 ? "+" : "−"}${compact(Math.abs(num(t.pnlUsd)), true)}`))))
    : h("p", { class: "muted" }, "No closed trades in the last 7 days.");
  const label: Record<string, string> = { ringside: "Ringside", external: "External pools", hyperliquid: "Hyperliquid" };
  const oi = h("div", { class: "adm-list" }, ...arr(d.openInterest).map((o) => h("div", { class: "adm-row", "data-oi": str(o.type) },
    h("span", { class: "nm" }, h("b", null, label[str(o.type)] ?? str(o.type)), h("span", { class: "muted small" }, `${num(o.markets)} markets · long ${compact(num(o.longUsd), true)} · short ${compact(num(o.shortUsd), true)}`)), h("b", { class: "mono" }, compact(num(o.totalUsd), true)))));
  const v = (d.vault ?? {}) as Json, inv = (d.invites ?? {}) as Json;
  const money2 = (n: number) => `${n < 0 ? "−" : n > 0 ? "+" : ""}${compact(Math.abs(n), true)}`;
  const vaultInv = h("div", { class: "adm-grid" },
    tile("Vault TVL", compact(num(v.tvlUsd), true), `${num(v.lpHolders)} LP holders`, "tvl"), tile("LP PnL", money2(num(v.lpPnlUsd)), "assets minus net deposits", "lppnl"),
    tile("Invite links", compact(num(inv.linksCreated)), "created", "links"), tile("Claims", compact(num(inv.claims)), `${compact(num(inv.counted))} counted · ${compact(num(inv.active))} active`, "claims"));

  const back = h("button", { class: "iconbtn", "aria-label": "Close admin", id: "admBack", onclick: onBack }, icon("back"));
  const refresh = h("button", { class: "chip sm", onclick: onRefresh }, "Refresh");
  const el = h("div", { class: "adm", id: "adminPage", role: "dialog", "aria-modal": "true", "aria-label": "Admin statistics" },
    h("div", { class: "adm-top" }, back, h("div", { class: "adm-t" }, h("h2", null, "Admin"), h("span", { class: "muted small" }, `${str(d.today)} · ${str(d.tz)}${d.cached === true ? " · cached" : ""}`)), refresh),
    h("div", { class: "adm-body" },
      h("h4", null, "Today vs yesterday"), kpis, h("h4", null, "Accounts"), totals, h("h4", null, "Last 30 days"), charts,
      h("h4", null, "Top markets · paper volume, 7 days"), marketCards, h("h4", null, "Top traders · realised PnL, 7 days"), traderCards,
      h("h4", null, "Open interest now"), oi, h("h4", null, "Vault and invites"), vaultInv, h("p", { class: "note" }, str(d.note))));
  return { el, redraw: () => { for (const f of draws) f(); } };
}

/** Opens the page in `host` (replacing what is there); `load` fetches the stats. Returns a close function. */
export function openAdmin(host: HTMLElement, load: () => Promise<Json>, onClose: () => void): () => void {
  let page: AdminPage | null = null, closed = false;
  const onResize = () => page?.redraw();
  const close = () => { if (closed) return; closed = true; window.removeEventListener("resize", onResize); clear(host); document.body.classList.remove("noscroll"); onClose(); };
  const shell = (...kids: Kid[]) => { clear(host); host.append(h("div", { class: "adm", id: "adminPage", role: "dialog", "aria-modal": "true", "aria-label": "Admin statistics" }, h("div", { class: "adm-top" }, h("button", { class: "iconbtn", "aria-label": "Close admin", id: "admBack", onclick: close }, icon("back")), h("div", { class: "adm-t" }, h("h2", null, "Admin"))), h("div", { class: "adm-body" }, ...kids))); };
  const run = async () => {
    shell(h("p", { class: "muted" }, "Loading…"));
    try {
      const d = await load();
      if (closed) return;
      page = adminPage(d, close, () => void run());
      clear(host); host.append(page.el);
      page.el.addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Escape") close(); });
      requestAnimationFrame(() => page?.redraw());
      (page.el.querySelector("#admBack") as HTMLElement | null)?.focus();
    } catch (e) { if (!closed) shell(h("p", { class: "err", role: "alert" }, (e as Error).message || "Could not load the statistics.")); }
  };
  document.body.classList.add("noscroll");
  window.addEventListener("resize", onResize);
  void run();
  return close;
}
