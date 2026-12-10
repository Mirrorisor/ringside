/** DOM for the pilot page. Pure rendering of a State; every action goes through `Handlers`. No secrets are ever passed in. */
import { COPY, durationText, fmtUsdc, graceText, shortAddr, statusLabel } from "./copy";
import { lateClaim, openPreview, positionView, type PositionView, type State } from "./state";

type Child = Node | string | null | false | undefined;
function h(tag: string, attrs: Record<string, unknown> | null, ...kids: Child[]): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") e.className = String(v);
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v as EventListener);
    else if (k === "disabled" || k === "value") (e as unknown as Record<string, unknown>)[k] = v;
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of kids) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}

export interface Handlers {
  connect(): void;
  disconnect(): void;
  signIn(): void;
  form(patch: Partial<State["form"]>): void;
  open(): void;
  close(account: string): void;
  refresh(account: string): void;
  settle(account: string): void;
  reclaim(account: string): void;
}

const usd = (q: bigint): string => {
  const v = Number((q * 1_000_000n) >> 64n) / 1_000_000;
  return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: v < 1 ? 6 : 2 });
};
const row = (k: string, v: string, cls = "") => h("div", null, h("span", { class: "muted" }, k), h("span", { class: cls }, v));
const section = (id: string, root: HTMLElement) => root.querySelector<HTMLElement>(`#${id}`) ?? root.appendChild(h("div", { id }));

export function mount(root: HTMLElement) {
  const keys = new Map<string, string>();
  const paint = (id: string, key: string, build: () => Node[], skip = false) => {
    const box = section(id, root);
    if (skip || keys.get(id) === key) return;
    keys.set(id, key);
    box.replaceChildren(...build());
    box.style.display = "grid";
    box.style.gap = "16px";
  };

  return function render(s: State, hd: Handlers, walletLabel: string) {
    // header wallet button
    const w = document.getElementById("wallet");
    if (w) {
      const k = `${s.step}|${s.address}`;
      if (keys.get("wallet") !== k) {
        keys.set("wallet", k);
        w.replaceChildren(s.address
          ? h("button", { onclick: hd.disconnect, "aria-label": "Disconnect wallet" }, `${shortAddr(s.address)} · disconnect`)
          : h("button", { class: "primary", onclick: hd.connect, disabled: s.step === "unconfigured" || s.step === "connecting" }, s.step === "connecting" ? "Connecting…" : "Connect wallet"));
      }
    }

    paint("banner", "b", () => [
      h("section", { class: "card banner" },
        h("p", null, h("b", null, COPY.banner)),
        h("p", { class: "muted" }, COPY.keys),
        h("ul", { class: "plain" }, ...COPY.publicList.map((t) => h("li", null, t))),
        h("p", { class: "muted" }, COPY.lp),
        h("p", { class: "muted" }, COPY.admin)),
    ]);

    paint("session", `${s.step}|${s.missing.join()}|${s.error}|${s.busy}|${walletLabel}`, () => {
      const out: Node[] = [];
      if (s.step === "unconfigured") out.push(h("section", { class: "card" }, h("h2", null, "Not configured"), h("p", null, COPY.notConfigured), s.missing.length ? h("p", { class: "muted" }, `Missing: ${s.missing.join(", ")}`) : null));
      else if (s.step === "disconnected" || s.step === "connecting") out.push(h("section", { class: "card" }, h("h2", null, "Connect"), h("p", null, "Connect a Solana wallet on devnet to see or open private positions."), walletLabel ? h("p", { class: "muted" }, walletLabel) : null));
      else if (s.step === "needs-signin" || s.step === "signing") out.push(h("section", { class: "card" }, h("h2", null, "Unlock your positions"), h("p", null, COPY.signIn), h("p", { class: "muted" }, COPY.keysMemory),
        h("button", { class: "primary", onclick: hd.signIn, disabled: s.step === "signing" }, s.step === "signing" ? "Waiting for your wallet…" : "Sign in")));
      else if (s.step === "scanning") out.push(h("section", { class: "card" }, h("p", null, "Looking for your positions on chain…")));
      if (s.busy) out.push(h("section", { class: "card", role: "status" }, h("p", null, h("b", null, s.busy))));
      if (s.error) out.push(h("section", { class: "card", role: "alert" }, h("p", { class: "err" }, s.error)));
      return out;
    });

    const ready = s.step === "ready" && s.market !== null;
    const o = openPreview(s);
    paint("open", `${ready}|${JSON.stringify(s.form)}|${s.busy}|${s.market?.maxLev}|${s.market?.tiers.join()}|${s.market?.rangeWidthsBps.join()}|${s.market?.maxNotional}|${s.market?.openFee}`, () => {
      if (!ready || !s.market) return [];
      const m = s.market;
      const f = s.form;
      return [h("section", { class: "card", "aria-labelledby": "open-h" },
        h("h2", { id: "open-h" }, "Open a private position"),
        h("div", { class: "seg", role: "group", "aria-label": "Side" },
          h("button", { "aria-pressed": f.side === 0, onclick: () => hd.form({ side: 0 }) }, "Long"),
          h("button", { "aria-pressed": f.side === 1, onclick: () => hd.form({ side: 1 }) }, "Short")),
        h("label", { for: "tier" }, "Collateral tier (public)"),
        sel("tier", m.tiers.map((t, i) => [String(i), `${fmtUsdc(t)} USDC`]), String(f.tierIndex), (v) => hd.form({ tierIndex: Number(v) })),
        h("label", { for: "lev" }, `Leverage (1 to ${m.maxLev}x)`),
        sel("lev", Array.from({ length: m.maxLev }, (_, i) => [String(i + 1), `${i + 1}x`]), String(f.leverage), (v) => hd.form({ leverage: Number(v) })),
        h("label", { for: "width" }, "Range width (public, kept on every refresh)"),
        sel("width", m.rangeWidthsBps.map((b, i) => [String(i), `±${b / 100}%`]), String(f.widthIndex), (v) => hd.form({ widthIndex: Number(v) })),
        h("div", { class: "rows" },
          row("Collateral after fee", `${fmtUsdc(o.C)} USDC`),
          row("Size (private)", `${fmtUsdc(o.N)} USDC${o.capped ? " (capped)" : ""}`),
          row("Open fee", `${fmtUsdc(m.openFee)} USDC`),
          row("Close fee", `${fmtUsdc(m.closeFee)} USDC`)),
        o.capped ? h("p", { class: "muted" }, "Size is capped at the market's maximum.") : null,
        h("p", { class: "muted" }, COPY.proving),
        h("button", { class: f.side === 0 ? "long" : "short", disabled: !o.ok || !!s.busy, onclick: hd.open }, `Open ${f.side === 0 ? "long" : "short"}`))];
    });

    // Positions: skip the rebuild while a button in this region has focus, so a tap is never lost to a poll.
    const posBox = section("positions", root);
    const active = document.activeElement;
    const views = s.positions.map((p) => positionView(s, p));
    const pkey = JSON.stringify([s.step, s.busy, s.now, s.slot.toString(), s.market?.markQ64.toString(), s.notYours, views.map((v) => [v.position.account, v.position.chain.status, v.position.chain.lo.toString(), v.position.chain.outOfRangeSince.toString()])]);
    paint("positions", pkey, () => {
      if (s.step !== "ready") return [];
      const out: Node[] = [h("h2", null, "Your positions")];
      if (!views.length) out.push(h("section", { class: "card" }, h("p", { class: "muted" }, "No positions on this wallet yet.")));
      for (const v of views) out.push(card(s, v, hd));
      if (s.notYours.length) out.push(h("section", { class: "card" }, h("h3", null, `${s.notYours.length} not yours`), h("p", { class: "muted" }, COPY.notYours), h("p", { class: "muted" }, s.notYours.map(shortAddr).join(", "))));
      return out;
    }, !!(active && posBox.contains(active) && active.tagName === "BUTTON"));
  };
}

function sel(id: string, opts: [string, string][], value: string, on: (v: string) => void): HTMLElement {
  const e = h("select", { id, onchange: (ev: Event) => on((ev.target as HTMLSelectElement).value) }, ...opts.map(([v, t]) => h("option", { value: v }, t)));
  (e as HTMLSelectElement).value = value;
  return e;
}

function card(s: State, v: PositionView, hd: Handlers): HTMLElement {
  const p = v.position, c = p.chain;
  const kids: Child[] = [
    h("header", null, h("h3", null, `${p.side === 0 ? "Long" : "Short"} · ${shortAddr(p.account)}`), h("span", { class: "pill" }, statusLabel(c.status))),
  ];
  if (v.graceSecs !== null) kids.push(h("div", { class: "grace", role: "alert" }, h("span", null, "Grace left"), h("b", null, graceText(v.graceSecs)), h("span", null, COPY.graceWarning)));
  kids.push(
    h("div", { class: `range${v.bar.outside ? " out" : ""}`, role: "img", "aria-label": `Mark ${usd(v.mark)} between ${usd(c.lo)} and ${usd(c.hi)}` }, h("i", { style: `left:${v.bar.markPct}%` })),
    h("div", { class: "ends" }, h("span", null, `lo ${usd(c.lo)}`), h("span", null, `mark ${usd(v.mark)}`), h("span", null, `hi ${usd(c.hi)}`)),
  );
  const rows: HTMLElement[] = [
    row("Entry", c.entryQ64 ? `$${usd(c.entryQ64)}` : "pending"),
    row("Collateral", `${fmtUsdc(c.collateral)} USDC`),
    row("Size (private)", `${fmtUsdc(p.N)} USDC`),
    row("Range expires in", durationText(v.expirySecs)),
  ];
  if (v.estPayout !== null && c.status !== "pendingOpen") {
    const pnl = v.estPayout - c.collateral;
    rows.push(row(c.status === "open" || c.status === "pendingClose" ? "Value now (est.)" : "Payout P (before fees)", `${fmtUsdc(v.estPayout)} USDC`));
    rows.push(row("PnL", `${pnl >= 0n ? "+" : "-"}${fmtUsdc(pnl < 0n ? -pnl : pnl)} USDC`, pnl >= 0n ? "up" : "down"));
  }
  if (v.claimSecsLeft !== null) rows.push(row(v.forfeited ? "Claim window left" : "Settle window left", durationText(v.claimSecsLeft)));
  if (v.forfeited && v.estPayout !== null) {
    const lc = lateClaim(c, v.estPayout);
    rows.push(row("Late-claim penalty", `-${fmtUsdc(lc.penalty)} USDC`, "down"), row("You receive", `${fmtUsdc(lc.net)} USDC`));
  }
  kids.push(h("div", { class: "rows" }, ...rows));
  if (v.forfeited) kids.push(h("p", { class: "muted" }, COPY.lateClaim));
  const acts: HTMLElement[] = [];
  if (v.refreshDue || c.status === "open") acts.push(h("button", { disabled: !!s.busy, onclick: () => hd.refresh(p.account) }, v.refreshDue ? "Refresh range now" : "Refresh range"));
  if (c.status === "open") acts.push(h("button", { class: "primary", disabled: !v.canClose, onclick: () => hd.close(p.account) }, "Close"));
  if (c.status === "pendingOpen" || c.status === "pendingClose") acts.push(h("span", { class: "muted" }, "Waiting for the keeper to fill. This takes a few seconds."));
  if (v.canSettle) acts.push(h("button", { class: "primary", onclick: () => hd.settle(p.account) }, v.forfeited ? "Claim late (penalty applies)" : "Settle and collect"));
  if (v.canReclaim) acts.push(h("button", { onclick: () => hd.reclaim(p.account) }, "Done: reclaim rent"));
  if (acts.length) kids.push(h("div", { class: "actions" }, ...acts));
  return h("section", { class: "card pos" }, ...kids);
}
