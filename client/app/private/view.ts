/** DOM for the pilot page. Pure rendering of a State; every action goes through `Handlers`. No secrets are ever passed in. */
import { COPY, durationText, fmtUsdc, graceText, shortAddr, statusLabel, LATE_OPEN_LABEL, FILL_PRICE_NOTE, SELF_FILL_NOTE, PYTH_LEFTOVER_NOTE, PYTH_LEFTOVER_BUTTON, PYTH_TOO_OLD_NOTE, PYTH_SELF_FILL_NOTE, SELF_FILL_BUTTON, refundWaitingText, REFUND_WAITING_NOTE, OLD_PAGE_LINK } from "./copy";
import { claimRows, selfFillOffer, selfFillTooOld, lateClaim, leverageCap, marketListed, marketsLoaded, openOffered, openPreview, openRefusal, positionsByMarket, positionView, watchtowerWarning, preUpgradeView, outdatedView, SESSIONS_UNREAD_COPY, type OutdatedView, type PositionView, type PreUpgradeView, type State } from "./state";
import { isMemecoinMarket, privacyLine } from "../../src/zk/page/markets";
import { isPublic, myPublic, parseThesisForm, sharedFingerprint, sharedWith, type FeedPosition, type FeedThesis, type SocialState } from "../../src/zk/page/social";
import { KEYRING_COPY, walletSignInAllowed, type KeyringPanel } from "../../src/zk/page/keyring";
import { GROUP_WORDS, SETUP_COPY } from "../../src/zk/setup";
import { KIND_LABEL, MANAGE_COPY, lastUsedText, type ManagePanel, type WayIn } from "../../src/zk/page/manage";
import type { RekeyProgress } from "../../src/zk/rekey";
import type { EnvelopeKind } from "../../src/zk/keyring";

type Child = Node | string | null | false | undefined;
const watchtowerNote = (text: string | null): Child => (text ? h("p", { class: "warn", role: "note", id: "watchtower-cover" }, text) : null);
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
  /** Only from a keyring card's link: wallet sign-in to manage positions opened before the move. */
  signInOld(): void;
  /** Only from the "Set up private viewing" button: the one place a declined view-key signature is asked for again. */
  setupViewing(): void;
  form(patch: Partial<State["form"]>): void;
  open(): void;
  /** Opens an in-page confirmation. Nothing is sent until the confirm button calls `close` or `settle`. */
  askConfirm(kind: "close" | "claim-late", account: string): void;
  cancelConfirm(): void;
  /** Only ever called from the in-page confirm button. */
  close(account: string): void;
  refresh(account: string): void;
  settle(account: string): void;
  reclaim(account: string): void;
  /** A position of an earlier proof version: its collateral back to this wallet. */
  refundOutdated(account: string): void;
  /** ZKP-04: withdraws the claim balance of a market to the wallet's USDC account. */
  withdrawClaim(marketId: number): void;
  /** Only from the "Recover temporary rent" button. */
  recoverRent(): void;
  /** Only from a pending request's "Fill it now" button: the one way the page asks the wallet to fill. */
  fillNow(account: string): void;
  /** Social (all optional features of the pilot): see src/zk/page/social.ts. */
  socialSignIn(): void;
  setShowPnl(on: boolean): void;
  askReveal(account: string): void;
  cancelReveal(): void;
  /** Only ever called from the in-page confirm button. */
  confirmReveal(account: string): void;
  /** Private sharing: opens the in-page share form; only its Share button calls `share`. */
  askShare(account: string): void;
  cancelShare(): void;
  share(account: string, viewer: string): void;
  unshare(account: string): void;
  /** The market picker. */
  selectMarket(id: number): void;
  /** Asks the faucet for today's devnet USDC and SOL (the wallet signs a free message). */
  claimFaucet(): void;
  postThesis(body: { coin: string; text: string; target?: number; invalidation?: number; account?: string; seal?: string }): void;
  /** Only from a sealed thesis's own button, once its position has closed. */
  proveThesis(id: number, account: string): void;
  /** Passkey keys (off unless the build names a passkey domain). See src/zk/page/keyring.ts. */
  keyring: {
    setup(): void;
    /** A wallet with positions from wallet sign-in: set up a passkey keyring that also carries the sign-in key. */
    move(): void;
    retryPasskey(): void;
    codeSaved(): void;
    backToCode(): void;
    typeBack(text: string): void;
    save(): void;
    cancel(): void;
    unlockPasskey(): void;
    /** One wallet signature over the site's Sign In With Solana text (only when the keyring has that way in). */
    unlockWallet(): void;
    openCode(): void;
    unlockCode(text: string): void;
    retryCheck(): void;
    manageAddPasskey(): void;
    /** The wallet signs the SIWS text twice; the envelope is then signed into the keyring. */
    manageAddWallet(): void;
    manageNewCode(): void;
    manageCodeSaved(): void;
    manageBackToCode(): void;
    manageSaveCode(text: string): void;
    manageAskRemove(kind: EnvelopeKind, idHex: string): void;
    /** Only ever called from the in-page confirm button. */
    manageRemove(): void;
    manageCancel(): void;
    manageDropOld(): void;
    manageRekey(): void;
    /** One tap of a passkey to keep, or the wallet's two signatures. */
    manageRekeyPasskey(): void;
    manageRekeyWallet(): void;
    manageRekeyDropWallet(): void;
    manageRekeyNext(): void;
    manageBackToWays(): void;
    manageRekeySave(text: string): void;
  };
}

/** The passkey card's state, and the recovery code only while set-up shows it. */
export interface KeyringView {
  panel: KeyringPanel;
  code: string | null;
  /** Present once the keyring is open in this tab. `code` is a new recovery code, only while it is shown. */
  manage?: { panel: ManagePanel; ways: WayIn[]; canDropOld: boolean; rotated: boolean; canAddWallet: boolean; canKeepWallet: boolean; passkeyOnly: boolean; code: string | null; rekey: RekeyProgress | null } | null;
}

/** What the social sections need beyond the page state. `enabled` is false when no social service is configured. */
/** `coin` is the label the social service knows the selected market by, null for a market it does not list (no feed, no thesis form). */
export interface SocialView { enabled: boolean; state: SocialState; coin: string | null }

/** What the faucet card needs. `enabled` is false when the faucet is switched off for this build; `remaining` is claims left today, null if unknown. */
export interface FaucetView { enabled: boolean; remaining: number | null; busy: boolean; notice: string | null; error: string | null }

const usd = (q: bigint): string => {
  const v = Number((q * 1_000_000n) >> 64n) / 1_000_000;
  return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: v < 1 ? 6 : 2 });
};
const row = (k: string, v: string, cls = "") => h("div", null, h("span", { class: "muted" }, k), h("span", { class: cls }, v));
const section = (id: string, root: HTMLElement) => root.querySelector<HTMLElement>(`#${id}`) ?? root.appendChild(h("div", { id }));

export function mount(root: HTMLElement, watchtowerConfigured = false, oldPageLink = false) {
  const keys = new Map<string, string>();
  const paint = (id: string, key: string, build: () => Node[], skip = false) => {
    const box = section(id, root);
    if (skip || keys.get(id) === key) return;
    keys.set(id, key);
    box.replaceChildren(...build());
    box.style.display = "grid";
    box.style.gap = "16px";
  };

  return function render(s: State, hd: Handlers, walletLabel: string, soc: SocialView, fc: FaucetView, kr: KeyringView = { panel: { mode: "off" }, code: null }) {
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

    if (oldPageLink) paint("old-page", "o", () => [h("p", { class: "muted" }, h("a", { href: "/private-old/" }, OLD_PAGE_LINK))]);

    paint("keyring", JSON.stringify([kr.panel, kr.code, kr.manage ?? null, s.step, marketsLoaded(s)]), () => keyringCard(kr, hd, s.step === "needs-signin" && marketsLoaded(s)), false);

    const signInShown = walletSignInAllowed(kr.panel);
    paint("session", `${s.step}|${s.missing.join()}|${s.error}|${s.scanError}|${s.programMismatch}|${s.busy}|${s.sessionsUnread}|${walletLabel}|${marketsLoaded(s)}|${signInShown}`, () => {
      const out: Node[] = [];
      if (s.step === "unconfigured") out.push(h("section", { class: "card" }, h("h2", null, "Not configured"), h("p", null, COPY.notConfigured), s.missing.length ? h("p", { class: "muted" }, `Missing: ${s.missing.join(", ")}`) : null));
      else if (s.step === "disconnected" || s.step === "connecting") out.push(h("section", { class: "card" }, h("h2", null, "Connect"), h("p", null, "Connect a Solana wallet on devnet to see or open private positions."), walletLabel ? h("p", { class: "muted" }, walletLabel) : null));
      else if ((s.step === "needs-signin" || s.step === "signing") && signInShown) out.push(h("section", { class: "card" }, h("h2", null, "Unlock your positions"), h("p", null, COPY.signIn), h("p", { class: "muted" }, COPY.keysMemory),
        h("button", { class: "primary", onclick: hd.signIn, disabled: s.step === "signing" || !marketsLoaded(s) }, s.step === "signing" ? "Waiting for your wallet…" : !marketsLoaded(s) ? "Loading markets…" : "Sign in")));
      else if (s.step === "unstable-wallet") out.push(h("section", { class: "card", role: "alert" }, h("h2", null, "This wallet can't hold private positions"), h("p", { class: "err" }, COPY.unstableWallet)));
      else if (s.step === "scanning" && !s.scanError) out.push(h("section", { class: "card" }, h("p", null, "Looking for your positions on chain…")));
      if (s.programMismatch) out.push(h("section", { class: "card", role: "alert" }, h("h2", null, "This page and the program don't match"), h("p", { class: "err" }, COPY.programMismatch)));
      if (s.busy) out.push(h("section", { class: "card", role: "status" }, h("p", null, h("b", null, s.busy))));
      if (s.scanError) out.push(h("section", { class: "card", role: "alert" }, h("p", { class: "err" }, `Not everything could be read just now, so what is shown may be out of date: ${s.scanError}`)));
      if (s.step === "ready" && s.sessionsUnread) out.push(h("section", { class: "card", role: "status" }, h("p", null, SESSIONS_UNREAD_COPY)));
      if (s.error && s.step !== "unstable-wallet") out.push(h("section", { class: "card", role: "alert" }, h("p", { class: "err" }, s.error)));
      return out;
    });

    // Faucet: only for a connected wallet (it signs a free message), and only when the build has one.
    paint("faucet", JSON.stringify([fc, s.address]), () => {
      if (!fc.enabled || !s.address) return [];
      return [h("section", { class: "card", "aria-labelledby": "fc-h" },
        h("h2", { id: "fc-h" }, "Devnet faucet"),
        h("p", { class: "muted" }, COPY.faucetIntro),
        fc.remaining !== null ? h("p", { class: "muted" }, `${fc.remaining} claim${fc.remaining === 1 ? "" : "s"} left today across all testers.`) : null,
        fc.notice ? h("p", { role: "status" }, fc.notice) : null,
        fc.error ? h("p", { class: "err", role: "alert" }, fc.error) : null,
        h("button", { class: "primary", disabled: fc.busy || fc.remaining === 0, onclick: hd.claimFaucet }, fc.busy ? "Waiting for your wallet…" : "Get test USDC and SOL"))];
    });

    // Market picker: the listed markets, and the selected one's parameters. Positions of every market are listed further down.
    const picked = s.markets.find((m) => m.id === s.marketId);
    paint("markets", JSON.stringify([s.step, s.markets, s.marketId, s.busy, s.market ? [s.market.maxLev, s.market.maintBps, s.market.bandBps, s.market.rangeWidthsBps, s.market.openAccounts, s.market.minPrivatePositions] : null]), () => {
      if (s.step !== "ready" || !s.markets.length) return [];
      const m = s.market;
      const privacy = m ? privacyLine(m.openAccounts, m.minPrivatePositions) : null;
      return [h("section", { class: "card", "aria-labelledby": "mk-h" },
        h("h2", { id: "mk-h" }, "Market"),
        h("label", { for: "market" }, "Market"),
        sel("market", s.markets.map((x): [string, string] => [String(x.id), x.coin]), String(s.marketId), (v) => hd.selectMarket(Number(v))),
        m ? h("div", { class: "rows" },
          row("Max leverage (market)", `${m.maxLev}x`),
          row("Range widths", m.rangeWidthsBps.map((b) => `±${b / 100}%`).join(" · ")),
          row("Maintenance margin", `${m.maintBps / 100}%`),
          row("Price band at open", `±${m.bandBps / 100}%`),
          row("Largest position", `${fmtUsdc(m.maxNotional)} USDC`)) : h("p", { class: "muted" }, "Reading this market from the chain…"),
        privacy ? h("p", { class: "muted", "data-privacy": privacy.enough ? "enough" : "low" }, `Privacy meter: ${privacy.text}`) : null,
        picked && isMemecoinMarket(m, picked.coin) ? h("p", { class: "muted" }, COPY.memecoin) : null)];
    }, !!(document.activeElement && document.activeElement.id === "market" && keys.get("markets-sel") === String(s.marketId)));
    keys.set("markets-sel", String(s.marketId));

    const ready = s.step === "ready" && s.market !== null;
    const o = openPreview(s);
    paint("open", `${ready}|${openOffered(s, soc.enabled)}|${openRefusal(s)}|${s.marketId}|${JSON.stringify(s.form)}|${s.busy}|${s.market?.maxLev}|${s.market?.maintBps}|${s.market?.tiers.join()}|${s.market?.rangeWidthsBps.join()}|${s.market?.maxNotional}|${s.market?.openFee}|${s.market?.markQ64}|${s.market?.bandBps}|${s.market?.maxRatePerHour}|${s.market?.refreshSlackSecs}`, () => {
      if (!ready || !s.market) return [];
      if (!openOffered(s, soc.enabled)) return [h("section", { class: "card" }, h("p", { class: "muted" }, COPY.openNotListed))];
      const refused = openRefusal(s);
      if (refused) return [h("section", { class: "card", role: "status" }, h("p", { class: "muted" }, refused))];
      const m = s.market;
      const f = s.form;
      const cap = leverageCap(m, f.side, m.rangeWidthsBps[f.widthIndex], f.tierIndex);
      return [h("section", { class: "card", "aria-labelledby": "open-h" },
        h("h2", { id: "open-h" }, `Open a private ${picked?.coin ?? ""} position`.replace("  ", " ")),
        h("div", { class: "seg", role: "group", "aria-label": "Side" },
          h("button", { "aria-pressed": f.side === 0, onclick: () => hd.form({ side: 0 }) }, "Long"),
          h("button", { "aria-pressed": f.side === 1, onclick: () => hd.form({ side: 1 }) }, "Short")),
        h("label", { for: "tier" }, "Collateral tier (public)"),
        sel("tier", m.tiers.map((t, i) => [String(i), `${fmtUsdc(t)} USDC`]), String(f.tierIndex), (v) => hd.form({ tierIndex: Number(v) })),
        h("label", { for: "lev", id: "lev-label" }, `Leverage: ${f.leverage.toFixed(1)}x`),
        // 0.1 steps up to the cap the circuit accepts for this market, side and range width (recomputed whenever any of them changes).
        h("input", { id: "lev", type: "range", min: "0.1", max: String(Math.max(0.1, cap)), step: "0.1", disabled: cap <= 0, "aria-describedby": "lev-cap", oninput: (ev: Event) => { const l = document.getElementById("lev-label"); if (l) l.textContent = `Leverage: ${Number((ev.target as HTMLInputElement).value).toFixed(1)}x`; }, onchange: (ev: Event) => hd.form({ leverage: Number((ev.target as HTMLInputElement).value) }), value: String(f.leverage) }),
        h("p", { id: "lev-cap", class: "muted" }, cap > 0 ? `Up to ${cap.toFixed(1)}x here (market limit ${m.maxLev}x). ${COPY.leverageCap}` : "No leverage is available at this range width and side. Pick a narrower range."),
        h("label", { for: "width" }, "Range width (public, kept on every refresh)"),
        sel("width", m.rangeWidthsBps.map((b, i) => [String(i), `±${b / 100}%`]), String(f.widthIndex), (v) => hd.form({ widthIndex: Number(v) })),
        h("div", { class: "rows" },
          row("Collateral after fee", `${fmtUsdc(o.C)} USDC`),
          row("Size (private)", `${fmtUsdc(o.N)} USDC${o.capped ? " (capped)" : ""}`),
          row("Open fee", `${fmtUsdc(m.openFee)} USDC`),
          row("Close fee", `${fmtUsdc(m.closeFee)} USDC`)),
        o.capped ? h("p", { class: "muted" }, "Size is capped at the market's maximum.") : null,
        watchtowerNote(watchtowerWarning(s, watchtowerConfigured)),
        h("p", { class: "muted" }, COPY.proving),
        h("button", { class: f.side === 0 ? "long" : "short", disabled: !o.ok || !!s.busy, onclick: hd.open }, `Open ${f.side === 0 ? "long" : "short"}`))];
    });

    // Positions: skip the rebuild while a button in this region has focus, so a tap is never lost to a poll.
    const posBox = section("positions", root);
    const active = document.activeElement;
    // A confirmation opening or closing, or an action starting or ending (the page's own automatic refresh counts too, since it sets `busy`): rebuild
    // even though a button here still has focus. A keyboard user's focus can be lost then.
    const ck = JSON.stringify([s.confirm, soc.state.confirm, soc.state.shareAsk, s.busy, soc.state.busy]);
    const ownTap = keys.get("pos-confirm") !== ck;
    keys.set("pos-confirm", ck);
    const views = s.positions.map((p) => positionView(s, p));
    const claims = claimRows(s);
    const pkey = JSON.stringify([claims.map((c) => [c.marketId, c.amount.toString()]), s.selfFillFinal, s.pythLeftovers, s.step, s.busy, s.now, s.slot.toString(), s.markets.map((m) => `${m.id}:${s.views[m.id]?.markQ64}`), s.notYours, s.reclaimable, s.closable, s.outdated.map((x) => [x.account, x.chain.status, x.check]), s.preUpgrade.map((x) => [x.account, x.chain.status, x.chain.outOfRangeSince.toString()]), soc.state.confirm, soc.state.revealed, soc.state.busy, soc.state.shareAsk, soc.state.given.map((g) => [g.account, g.viewer, g.fingerprint]), soc.state.feed?.positions.map((p) => p.account), s.confirm, views.map((v) => [v.position.account, v.position.oldKey === true, v.position.chain.status, v.position.chain.lo.toString(), v.position.chain.outOfRangeSince.toString()])]);
    paint("positions", pkey, () => {
      if (s.step !== "ready") return [];
      const out: Node[] = [h("h2", null, "Your positions")];
      if (s.pythLeftovers) out.push(h("section", { class: "card", "aria-label": "Temporary rent" },
        h("p", { class: "muted" }, PYTH_LEFTOVER_NOTE),
        h("button", { disabled: !!s.busy, onclick: () => hd.recoverRent() }, PYTH_LEFTOVER_BUTTON)));
      for (const c of claims) out.push(h("section", { class: "card", "aria-label": "Refund waiting" },
        h("header", null, h("h3", null, `${c.coin}: ${refundWaitingText(fmtUsdc(c.amount))}`)),
        h("p", { class: "muted" }, REFUND_WAITING_NOTE),
        h("button", { class: "primary", disabled: !!s.busy, onclick: () => hd.withdrawClaim(c.marketId) }, "Withdraw")));
      // The refund is shown only for what the program confirmed. The rest of the list differs from this page's IDL, which may be the stale one.
      const coinOf = (id: number) => s.markets.find((m) => m.id === id)?.coin ?? `Market ${id}`;
      const refundable = s.outdated.filter((x) => x.check === "confirmed" || x.chain.status === "done");
      const unconfirmed = s.outdated.filter((x) => !refundable.includes(x));
      if (refundable.some((x) => x.chain.status !== "done")) out.push(h("section", { class: "card", role: "alert" }, h("h3", null, COPY.outdatedTitle), h("p", null, COPY.outdatedBody)));
      out.push(...refundable.map((x) => outdatedCard(outdatedView(s, x), hd, coinOf(x.marketId))));
      if (unconfirmed.length) out.push(h("section", { class: "card", role: "alert" }, h("h3", null, COPY.unconfirmedTitle), h("p", null, COPY.versionsDiffer), h("p", { class: "muted" }, COPY.unconfirmedClose),
        unconfirmed.some((x) => x.check === "noSol") ? h("p", { class: "err" }, COPY.outdatedNoSol) : null),
        ...unconfirmed.map((x) => unconfirmedCard(s, outdatedView(s, x), hd, coinOf(x.marketId))));
      if (s.preUpgrade.length) out.push(h("section", { class: "card", role: "alert" }, h("h3", null, COPY.preUpgradeTitle), h("p", null, COPY.preUpgradeBody)),
        ...s.preUpgrade.map((x) => preUpgradeCard(preUpgradeView(s, x), hd, s.markets.find((m) => m.id === x.marketId)?.coin ?? `Market ${x.marketId}`)));
      if (!views.length && !s.preUpgrade.length && !s.outdated.length && !s.notYours.length) out.push(h("section", { class: "card" }, h("p", { class: "muted" }, "No positions on this wallet yet.")));
      // After a move to a passkey: positions still on the wallet sign-in key are safe to keep, but better closed and reopened.
      if (views.some((v) => v.position.oldKey && v.position.chain.status === "open")) out.push(h("section", { class: "card", role: "note" }, h("p", { class: "muted" }, kr.manage?.rotated ? KEYRING_COPY.oldKeyBannerRotated : KEYRING_COPY.oldKeyBanner)));
      const byAccount = new Map(views.map((v) => [v.position.account, v]));
      const groups = positionsByMarket(s);
      for (const g of groups) {
        if (groups.length > 1 || s.markets.length > 1) out.push(h("h3", null, `${g.coin} positions`));
        for (const p of g.positions) out.push(card(s, byAccount.get(p.account)!, hd, soc, g.coin));
      }
      if (s.notYours.length) out.push(h("section", { class: "card" }, h("h3", null, `${s.notYours.length} this sign-in can't open`), h("p", { class: "muted" }, COPY.notYours), h("p", { class: "muted" }, s.notYours.map(shortAddr).join(", ")),
        s.closable.length ? h("p", { class: "muted" }, COPY.notYoursClose) : null,
        s.closable.length ? h("div", { class: "actions" }, ...s.closable.map((r) => h("button", { disabled: !!s.busy, onclick: () => hd.askConfirm("close", r.account) }, `Close… ${shortAddr(r.account)}`))) : null,
        ...s.closable.filter((r) => s.confirm?.account === r.account && s.confirm.kind === "close").map((r) => confirmBox(s, hd, r.account, "close", COPY.notYoursCloseWarning)),
        s.reclaimable.length ? h("p", { class: "muted" }, COPY.notYoursReclaim) : null,
        s.reclaimable.length ? h("div", { class: "actions" }, ...s.reclaimable.map((r) => h("button", { disabled: !!s.busy, onclick: () => hd.reclaim(r.account) }, `Reclaim rent · ${shortAddr(r.account)}`))) : null));
      return out;
    }, !ownTap && !!(active && posBox.contains(active) && active.tagName === "BUTTON"));

    socialSections(root, s, hd, soc, keys);
  };
}

function sel(id: string, opts: [string, string][], value: string, on: (v: string) => void): HTMLElement {
  const e = h("select", { id, onchange: (ev: Event) => on((ev.target as HTMLSelectElement).value) }, ...opts.map(([v, t]) => h("option", { value: v }, t)));
  (e as HTMLSelectElement).value = value;
  return e;
}

function card(s: State, v: PositionView, hd: Handlers, soc: SocialView, coin: string): HTMLElement {
  const p = v.position, c = p.chain;
  const kids: Child[] = [
    h("header", null, h("h3", null, `${p.side === 0 ? "Long" : "Short"} ${coin} · ${shortAddr(p.account)}`), h("span", { class: "pill" }, v.lateOpen ? LATE_OPEN_LABEL : statusLabel(c.status))),
  ];
  if (p.oldKey) kids.push(h("p", { class: "muted" }, KEYRING_COPY.oldKeyBadge));
  if (c.status === "pendingOpen") kids.push(h("p", { class: "muted" }, FILL_PRICE_NOTE));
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
  const asking = s.confirm?.account === p.account ? s.confirm.kind : null;
  if (c.status === "open" && asking !== "close") acts.push(h("button", { class: "primary", disabled: !v.canClose, onclick: () => hd.askConfirm("close", p.account) }, "Close…"));
  if (selfFillOffer(s, p)) {
    kids.push(h("p", { class: "muted" }, SELF_FILL_NOTE));
    if ((s.views[p.marketId] ?? s.market)?.priceKind === "pyth") kids.push(h("p", { class: "muted" }, PYTH_SELF_FILL_NOTE));
    acts.push(h("button", { disabled: !!s.busy, onclick: () => hd.fillNow(p.account) }, SELF_FILL_BUTTON));
  } else if (selfFillTooOld(s, p)) acts.push(h("span", { class: "muted" }, PYTH_TOO_OLD_NOTE));
  else if (c.status === "pendingOpen" || c.status === "pendingClose") acts.push(h("span", { class: "muted" }, "Waiting for the keeper to fill. This takes a few seconds."));
  if (v.canSettle && v.forfeited && asking !== "claim-late") acts.push(h("button", { class: "primary", onclick: () => hd.askConfirm("claim-late", p.account) }, "Claim late (penalty applies)…"));
  else if (v.canSettle && !v.forfeited) acts.push(h("button", { class: "primary", onclick: () => hd.settle(p.account) }, "Settle and collect"));
  if (v.canReclaim) acts.push(h("button", { onclick: () => hd.reclaim(p.account) }, "Done: reclaim rent"));
  if (acts.length) kids.push(h("div", { class: "actions" }, ...acts));
  // In-page confirmation for the two actions that cannot be taken back (no browser dialogs); only the confirm button reaches the wallet.
  if (asking) kids.push(confirmBox(s, hd, p.account, asking));
  // Make public: one-way. A button opens an in-page confirmation (no browser dialogs); only its confirm button sends anything.
  if (soc.enabled && c.status !== "pendingOpen" && marketListed(s, p.marketId)) {
    if (isPublic(soc.state, p.account)) kids.push(h("p", { class: "muted" }, h("span", { class: "pill" }, "Public"), " This position is public and cannot be made private again."));
    else if (soc.state.confirm === p.account) {
      kids.push(h("div", { class: "grace", role: "alertdialog", "aria-labelledby": `rv-${p.account}`, "aria-describedby": `rvd-${p.account}` },
        h("b", { id: `rv-${p.account}`, style: "font-size:18px" }, "Make this position public?"),
        h("span", { id: `rvd-${p.account}` }, COPY.revealWarning),
        h("div", { class: "actions" },
          h("button", { onclick: hd.cancelReveal }, COPY.revealCancel),
          h("button", { class: "short", disabled: !!soc.state.busy, onclick: () => hd.confirmReveal(p.account) }, soc.state.busy ?? COPY.revealConfirm))));
    } else kids.push(h("div", { class: "actions" }, h("button", { disabled: !!s.busy || !!soc.state.busy, onclick: () => hd.askReveal(p.account) }, "Make public…")));
  }
  // Share with one wallet: only while the position is private and live. The form is in-page; only its Share button sends anything.
  const live = c.status === "open" || c.status === "pendingOpen" || c.status === "pendingClose";
  if (soc.enabled && live && marketListed(s, p.marketId) && !isPublic(soc.state, p.account)) {
    const viewer = sharedWith(soc.state, p.account);
    if (soc.state.shareAsk === p.account) {
      const input = h("input", { id: `sh-${p.account}`, type: "text", autocomplete: "off", spellcheck: "false", placeholder: "Wallet address", "aria-label": "Wallet address to share with" }) as HTMLInputElement;
      kids.push(h("div", { class: "grace", role: "dialog", "aria-labelledby": `shh-${p.account}`, "aria-describedby": `shd-${p.account}` },
        h("b", { id: `shh-${p.account}`, style: "font-size:18px" }, COPY.shareTitle),
        h("span", { id: `shd-${p.account}` }, COPY.shareBody),
        input,
        h("div", { class: "actions" },
          h("button", { onclick: hd.cancelShare }, "Cancel"),
          h("button", { class: "short", disabled: !!soc.state.busy, onclick: () => hd.share(p.account, input.value) }, soc.state.busy ?? "Share"))));
    } else {
      const acts: Child[] = [h("button", { disabled: !!s.busy || !!soc.state.busy, onclick: () => hd.askShare(p.account) }, viewer ? "Share with another wallet…" : "Share with one wallet…")];
      if (viewer) acts.push(h("button", { disabled: !!soc.state.busy, onclick: () => hd.unshare(p.account) }, "Stop sharing"));
      if (viewer) { const fp = sharedFingerprint(soc.state, p.account); kids.push(h("p", { class: "muted" }, `Shared with ${shortAddr(viewer)}${fp ? ` (view key ${fp})` : ""}.`)); }
      kids.push(h("div", { class: "actions" }, ...acts));
    }
  }
  return h("section", { class: "card pos" }, ...kids);
}

function confirmBox(s: State, hd: Handlers, account: string, kind: "close" | "claim-late", warning?: string): HTMLElement {
  const late = kind === "claim-late";
  return h("div", { class: "grace", role: "alertdialog", "aria-labelledby": `cf-${account}`, "aria-describedby": `cfd-${account}` },
    h("b", { id: `cf-${account}`, style: "font-size:18px" }, late ? COPY.claimConfirmTitle : COPY.closeConfirmTitle),
    h("span", { id: `cfd-${account}` }, late ? COPY.claimConfirmBody : COPY.closeConfirmBody),
    warning ? h("span", null, warning) : null,
    h("div", { class: "actions" },
      h("button", { onclick: hd.cancelConfirm }, COPY.confirmCancel),
      h("button", { class: "short", disabled: !!s.busy, onclick: () => (late ? hd.settle(account) : hd.close(account)) }, late ? COPY.claimConfirmYes : COPY.closeConfirmYes)));
}

/** A position the program confirmed as outdated (or a finished one): what comes back, and the one button. */
function outdatedCard(v: OutdatedView, hd: Handlers, coin: string): HTMLElement {
  const p = v.position, c = p.chain;
  return h("section", { class: "card pos" },
    h("header", null, h("h3", null, `${coin} · ${shortAddr(p.account)}`), h("span", { class: "pill" }, c.status === "done" ? statusLabel(c.status) : "Refund only")),
    h("div", { class: "rows" },
      c.status === "done" ? null : row("You get back", `${fmtUsdc(v.refund)} USDC`),
      v.penalty ? row("Late-claim penalty already recorded", `-${fmtUsdc(v.penalty)} USDC`, "down") : null),
    h("p", { class: "muted" }, COPY.outdatedNote[c.status]),
    h("div", { class: "actions" }, c.status === "done"
      ? h("button", { disabled: !v.canReclaim, onclick: () => hd.reclaim(p.account) }, "Done: reclaim rent")
      : h("button", { class: "primary", disabled: !v.canRefund, onclick: () => hd.refundOutdated(p.account) }, COPY.outdatedRefund)));
}

/** A position this page makes no proof for and the program has not called outdated: its status, and a close if it is open. */
function unconfirmedCard(s: State, v: OutdatedView, hd: Handlers, coin: string): HTMLElement {
  const p = v.position, c = p.chain;
  const asking = s.confirm?.account === p.account && s.confirm.kind === "close";
  return h("section", { class: "card pos" },
    h("header", null, h("h3", null, `${coin} · ${shortAddr(p.account)}`), h("span", { class: "pill" }, statusLabel(c.status))),
    h("div", { class: "rows" }, row("Collateral", `${fmtUsdc(c.collateral)} USDC`)),
    c.status === "open" && !asking ? h("div", { class: "actions" }, h("button", { class: "primary", disabled: !v.canClose, onclick: () => hd.askConfirm("close", p.account) }, "Close…")) : null,
    c.status === "open" && asking ? confirmBox(s, hd, p.account, "close") : null);
}

/** A position from before the proof upgrade: what it is, where it stands, its deadline and what to do. Reclaim is the only action. */
function preUpgradeCard(v: PreUpgradeView, hd: Handlers, coin: string): HTMLElement {
  const p = v.position, c = p.chain;
  return h("section", { class: "card pos" },
    h("header", null, h("h3", null, `${p.side === 0 ? "Long" : "Short"} ${coin} · ${shortAddr(p.account)}`), h("span", { class: "pill" }, COPY.preUpgradeStatus[c.status])),
    h("div", { class: "rows" },
      row("Collateral", `${fmtUsdc(c.collateral)} USDC`),
      row("Size (private)", `${fmtUsdc(p.N)} USDC`),
      v.graceSecs !== null ? row("Grace left", graceText(v.graceSecs)) : null,
      v.secsLeft !== null ? row(v.deadlineLabel, durationText(v.secsLeft)) : null),
    h("p", null, v.advice),
    v.canReclaim ? h("div", { class: "actions" }, h("button", { onclick: () => hd.reclaim(p.account) }, "Done: reclaim rent")) : null);
}

const signed = (v: string): string => { const n = BigInt(v); return `${n >= 0n ? "+" : "-"}${fmtUsdc(n < 0n ? -n : n)} USDC`; };

function feedRow(s: State, p: FeedPosition): HTMLElement {
  const tierUsdc = s.market?.tiers[p.tier];
  const pnl = p.livePnl ?? p.closedPnl;
  return h("section", { class: "card pos" },
    h("header", null, h("h3", null, `${p.side === 0 ? "Long" : "Short"} ${p.coin} · ${shortAddr(p.owner)}`), h("span", { class: "pill" }, p.status)),
    h("div", { class: "rows" },
      row("Size", `${fmtUsdc(BigInt(p.N))} USDC`),
      row("Entry", `$${usd(BigInt(p.entryQ64))}`),
      row("Collateral tier", tierUsdc !== undefined ? `${fmtUsdc(tierUsdc)} USDC` : `Tier ${p.tier + 1}`),
      pnl !== undefined ? row(p.livePnl !== undefined ? "Live PnL (est.)" : "Settled PnL", signed(pnl), BigInt(pnl) >= 0n ? "up" : "down") : null,
    ),
    p.pnlHidden ? h("p", { class: "muted" }, COPY.pnlHiddenByOwner) : null);
}

/** A sealed thesis: hidden side while open; the proved side after close; for its author, the button to show it once the position has closed. */
function sealedLine(s: State, hd: Handlers, st: SocialState, t: FeedThesis): Node | null {
  if (!t.sealed) return null;
  if (t.sealed.proved) return h("p", null, h("span", { class: "pill" }, "Proved"), ` Backed by a ${t.sealed.proved.side === 0 ? "long" : "short"} position, shown after it closed (${shortAddr(t.sealed.account)}).`);
  const mine = s.address === t.wallet ? s.positions.find((p) => p.account === t.sealed!.account) : undefined;
  const closed = mine && marketListed(s, mine.marketId) && (mine.chain.status === "closed" || mine.chain.status === "forfeited" || mine.chain.status === "done");
  return h("div", null,
    h("p", { class: "muted" }, COPY.thesisSealed),
    closed ? h("p", { class: "muted" }, COPY.thesisProveNote) : null,
    closed ? h("button", { disabled: !!st.busy, onclick: () => hd.proveThesis(t.id, t.sealed!.account) }, "Show which side it was") : null);
}

/** The social sections: PnL toggle and thesis form (need a social session), then the public feed (open to anyone). */
function socialSections(root: HTMLElement, s: State, hd: Handlers, soc: SocialView, keys: Map<string, string>) {
  const put = (id: string, key: string, build: () => Node[], skip = false) => {
    const box = section(id, root);
    if (skip || keys.get(id) === key) return;
    keys.set(id, key);
    box.replaceChildren(...build());
    box.style.display = "grid";
    box.style.gap = "16px";
  };
  const st = soc.state;
  const ready = s.step === "ready";
  const mine = myPublic(st, s.address);
  const focusIn = (id: string) => { const a = document.activeElement; return !!(a && section(id, root).contains(a) && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.tagName === "SELECT")); };

  put("social", JSON.stringify([soc.enabled, ready, st.session, st.showPnl, st.busy, st.notice, st.error, st.viewing, st.viewingError]), () => {
    if (!soc.enabled) return [h("section", { class: "card" }, h("h2", null, "Public positions"), h("p", { class: "muted" }, COPY.socialNotConfigured))];
    if (!ready) return [];
    const kids: Child[] = [h("h2", null, "Public positions"), h("p", { class: "muted" }, COPY.socialNote)];
    if (st.session !== "ready") kids.push(h("p", null, COPY.socialSignIn), h("button", { class: "primary", disabled: st.session === "signing", onclick: hd.socialSignIn }, st.session === "signing" ? "Waiting for your wallet…" : "Sign in to social"));
    else kids.push(
      h("label", { class: "check" }, h("input", { type: "checkbox", id: "showpnl", checked: st.showPnl, onchange: (ev: Event) => hd.setShowPnl((ev.target as HTMLInputElement).checked) }), COPY.pnlToggle),
      h("p", { class: "muted" }, COPY.pnlToggleHelp));
    // The signed view key could not be set up (declined, or the service is set up differently): said plainly, retried only by this button.
    if (st.session === "ready" && (st.viewing === "failed" || st.viewing === "pending")) kids.push(
      st.viewing === "failed" ? h("p", { class: "err", role: "alert" }, st.viewingError ?? COPY.viewingFailed) : null,
      h("button", { disabled: !!st.busy || st.viewing === "pending", onclick: hd.setupViewing }, st.viewing === "pending" ? "Waiting for your wallet…" : COPY.viewingButton));
    if (st.busy) kids.push(h("p", { role: "status" }, h("b", null, st.busy)));
    if (st.notice) kids.push(h("p", { role: "status" }, st.notice));
    if (st.error) kids.push(h("p", { class: "err", role: "alert" }, st.error));
    return [h("section", { class: "card" }, ...kids)];
  });

  put("shared", JSON.stringify([soc.enabled, ready, st.session, (st.received ?? []).map((r) => [r.account, r.side, r.N.toString(), r.tierIndex]), st.myFingerprint, s.markets.map((m) => m.coin)]), () => {
    const got = st.received ?? [];
    if (!soc.enabled || !ready || st.session !== "ready") return [];
    const mine = st.myFingerprint ? [h("p", { class: "muted" }, `${COPY.viewKeyFingerprint}: ${st.myFingerprint}. ${COPY.viewKeyFingerprintNote}`)] : [];
    if (!got.length) return mine;
    return [...mine, h("h2", null, COPY.sharedWithYou), h("p", { class: "muted" }, COPY.sharedWithYouNote),
      ...got.map((r) => {
        const m = s.markets.find((x) => x.coin === r.coin);
        const tier = m ? s.views[m.id]?.tiers[r.tierIndex] : undefined;
        return h("section", { class: "card pos" },
          h("header", null, h("h3", null, `${r.side === 0 ? "Long" : "Short"} ${r.coin} · ${shortAddr(r.owner)}`), h("span", { class: "pill" }, "Shared with you")),
          h("div", { class: "rows" },
            row("Size", `${fmtUsdc(r.N)} USDC`),
            row("Collateral tier", tier !== undefined ? `${fmtUsdc(tier)} USDC` : `Tier ${r.tierIndex + 1}`),
            row("Position", shortAddr(r.account))));
      })];
  });

  // Open private positions in this market, to back a thesis without revealing their side.
  const sealable = s.positions.filter((p) => p.chain.status === "open" && marketListed(s, p.marketId) && s.markets.find((m) => m.id === p.marketId)?.coin === soc.coin && !isPublic(st, p.account));
  put("thesis", JSON.stringify([soc.enabled, ready, st.session, mine.map((p) => p.account), sealable.map((p) => p.account), st.busy, soc.coin]), () => {
    if (!soc.enabled || !ready || st.session !== "ready" || soc.coin === null) return [];
    const coin = soc.coin;
    const q = (id: string) => root.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`#${id}`)!;
    const err = h("p", { class: "err", role: "alert" });
    const submit = () => {
      const r = parseThesisForm({ coin, text: q("th-text").value, target: q("th-target").value, invalidation: q("th-inval").value, account: q("th-acct").value, seal: q("th-seal")?.value ?? "" });
      if (!r.ok) { err.textContent = r.reason; return; }
      err.textContent = "";
      hd.postThesis(r.body);
    };
    return [h("section", { class: "card", "aria-labelledby": "th-h" },
      h("h2", { id: "th-h" }, `Post a thesis on ${coin}`),
      h("p", { class: "muted" }, COPY.thesisNote),
      h("label", { for: "th-text" }, "Thesis (500 characters at most)"),
      h("textarea", { id: "th-text", rows: "4", maxlength: "1000", style: "width:100%;font:inherit;font-size:16px;border:1px solid var(--line);border-radius:10px;background:var(--bg);padding:8px 12px;color:inherit" }),
      h("label", { for: "th-target" }, "Target price (optional)"), h("input", { id: "th-target", inputmode: "decimal", type: "text" }),
      h("label", { for: "th-inval" }, "Invalidation price (optional)"), h("input", { id: "th-inval", inputmode: "decimal", type: "text" }),
      h("label", { for: "th-acct" }, "Cite one of your public positions (optional)"),
      sel("th-acct", [["", "None"], ...mine.map((p): [string, string] => [p.account, `${p.side === 0 ? "Long" : "Short"} · ${shortAddr(p.account)}`])], "", () => {}),
      sealable.length ? h("label", { for: "th-seal" }, "Or back it with one of your private positions (optional)") : null,
      sealable.length ? h("p", { class: "muted" }, COPY.thesisSealNote) : null,
      sealable.length ? sel("th-seal", [["", "None"], ...sealable.map((p): [string, string] => [p.account, `Private position · ${shortAddr(p.account)}`])], "", () => {}) : null,
      err,
      h("button", { class: "primary", disabled: !!st.busy, onclick: submit }, "Post thesis"))];
  }, focusIn("thesis"));

  const feed = st.feed;
  put("feed", JSON.stringify([soc.enabled, soc.coin, feed?.positions.map((p) => [p.account, p.status, p.livePnl, p.closedPnl, p.pnlHidden]), feed?.theses.map((t) => [t.id, t.sealed?.proved?.side]), s.market?.tiers.join(), s.address, s.positions.map((p) => [p.account, p.chain.status]), st.busy]), () => {
    if (!soc.enabled) return [];
    if (soc.coin === null) return s.markets.length ? [h("section", { class: "card" }, h("p", { class: "muted" }, COPY.socialUnlisted))] : [];
    const out: Node[] = [h("h2", null, `Public feed · ${soc.coin}`)];
    if (!feed || (!feed.positions.length && !feed.theses.length)) out.push(h("section", { class: "card" }, h("p", { class: "muted" }, COPY.feedEmpty)));
    for (const p of feed?.positions ?? []) out.push(feedRow(s, p));
    for (const t of feed?.theses ?? []) {
      out.push(h("section", { class: "card" },
        h("header", null, h("h3", null, `${t.coin} · ${shortAddr(t.wallet)}`), h("span", { class: "muted" }, new Date(t.createdAt).toLocaleString())),
        h("p", { style: "white-space:pre-wrap;overflow-wrap:anywhere;margin:0" }, t.text), // text node only: never HTML
        t.target !== null || t.invalidation !== null ? h("div", { class: "rows" }, t.target !== null ? row("Target", `$${t.target}`) : null, t.invalidation !== null ? row("Invalidation", `$${t.invalidation}`) : null) : null,
        t.account ? h("p", { class: "muted" }, `Cites public position ${shortAddr(t.account)}`) : null,
        sealedLine(s, hd, st, t)));
    }
    return out;
  });
}

/** The passkey card: set-up for a new wallet, unlock for a wallet with a keyring. Nothing when the feature is off. */
function keyringCard(kr: KeyringView, hd: Handlers, canSignIn: boolean): Node[] {
  const p = kr.panel;
  const k = hd.keyring;
  const err = (e: string | null) => (e ? h("p", { class: "err", role: "alert" }, e) : null);
  const card = (...kids: Child[]) => [h("section", { class: "card" }, ...kids)];
  if (p.mode === "off") return [];
  if (p.mode === "checking") return card(h("p", { class: "muted" }, KEYRING_COPY.checking));
  if (p.mode === "choose") {
    if (p.paused) return card(h("h2", null, "Passkey"), h("p", { class: "muted" }, KEYRING_COPY.paused));
    if (p.canSetUp) return card(h("h2", null, "Passkey"), h("p", null, KEYRING_COPY.offer), h("button", { onclick: k.setup }, KEYRING_COPY.offerButton));
    if (p.canMove) return card(h("h2", null, "Passkey"), h("p", null, KEYRING_COPY.moveOffer), h("button", { onclick: k.move }, KEYRING_COPY.moveButton));
    return card(h("h2", null, "Passkey"), h("p", { class: "muted" }, KEYRING_COPY.hasPositions));
  }
  if (p.mode === "unlocked") return kr.manage ? manageCard(kr.manage, hd) : [];
  if (p.mode === "unlock") {
    if (!p.order.length) return card(h("h2", null, KEYRING_COPY.unlockTitle), err(p.error ?? KEYRING_COPY.noWays), h("button", { onclick: k.retryCheck }, "Try again"));
    let codeInput: HTMLInputElement | null = null;
    const code = p.codeOpen || !p.order.includes("passkey")
      ? h("form", { onsubmit: (e: Event) => { e.preventDefault(); if (codeInput) k.unlockCode(codeInput.value); } },
          h("label", null, KEYRING_COPY.codeLabel, " ", codeInput = h("input", { autocomplete: "off", spellcheck: "false", autocapitalize: "characters", disabled: p.busy !== null }) as HTMLInputElement),
          " ", h("button", { type: "submit", disabled: p.busy !== null }, p.busy === "code" ? "Unlocking…" : KEYRING_COPY.codeButton))
      : p.order.includes("recovery") ? h("button", { class: "link", onclick: k.openCode, disabled: p.busy !== null }, KEYRING_COPY.codeLink) : null;
    return card(h("h2", null, KEYRING_COPY.unlockTitle), h("p", null, p.noPasskeys ? KEYRING_COPY.passkeysOff : KEYRING_COPY.unlockBody),
      p.order.includes("passkey") ? h("button", { class: "primary", onclick: k.unlockPasskey, disabled: p.busy !== null }, p.busy === "passkey" ? "Waiting for your passkey…" : KEYRING_COPY.passkeyButton) : null,
      p.order.includes("wallet") ? h("div", null,
        h("button", { class: p.order.includes("passkey") ? "" : "primary", onclick: k.unlockWallet, disabled: p.busy !== null }, p.busy === "wallet" ? "Waiting for your wallet…" : KEYRING_COPY.walletButton),
        " ", h("span", { class: "muted" }, KEYRING_COPY.walletNote)) : null,
      code, err(p.error),
      canSignIn ? h("button", { class: "link", onclick: hd.signInOld, disabled: p.busy !== null }, KEYRING_COPY.oldSignIn) : null,
      h("p", { class: "muted" }, KEYRING_COPY.leaked));
  }
  // set-up
  const st = p.setup;
  const copy = SETUP_COPY[st.step];
  const cancel = st.step !== "done" && !(st.step === "saving" && st.busy) ? h("button", { class: "link", onclick: k.cancel }, KEYRING_COPY.cancel) : null;
  if (st.step === "intro" || st.step === "passkey") {
    return card(h("h2", null, copy.title), h("p", null, copy.body),
      h("button", { class: "primary", onclick: k.retryPasskey, disabled: st.busy }, st.busy ? "Waiting for your passkey…" : (copy.button ?? "Create passkey")), err(st.error), cancel);
  }
  if (st.step === "show-code") {
    return card(h("h2", null, copy.title), h("p", null, copy.body),
      h("pre", { class: "code", "aria-label": "Recovery code" }, kr.code ?? ""),
      h("button", { class: "primary", onclick: k.codeSaved }, copy.button ?? "I've saved it"), err(st.error), cancel);
  }
  if (st.step === "type-back") {
    let input: HTMLInputElement | null = null;
    return card(h("h2", null, copy.title), h("p", null, copy.body.replace("{group}", GROUP_WORDS[p.typeBackGroup])),
      h("form", { onsubmit: (e: Event) => { e.preventDefault(); if (input) k.typeBack(input.value); } },
        h("label", null, KEYRING_COPY.typeBackLabel, " ", input = h("input", { autocomplete: "off", spellcheck: "false", autocapitalize: "characters", maxlength: "4", size: "6" }) as HTMLInputElement),
        " ", h("button", { type: "submit", class: "primary" }, copy.button ?? "Check")),
      h("button", { class: "link", onclick: k.backToCode }, "Show the code again"), err(st.error), cancel);
  }
  if (st.step === "saving") {
    return card(h("h2", null, copy.title), h("p", null, copy.body),
      h("button", { class: "primary", onclick: k.save, disabled: st.busy }, st.busy ? "Waiting for your wallet…" : (copy.button ?? "Save")), err(st.error), cancel);
  }
  return [...card(h("h2", null, copy.title), h("p", null, copy.body)), ...(kr.manage ? manageCard(kr.manage, hd) : [])];
}

/** Ways in: list with last use, add a passkey or a wallet signature, a new recovery code, remove (after an in-page confirmation), drop the old key. */
function manageCard(m: NonNullable<KeyringView["manage"]>, hd: Handlers): Node[] {
  const k = hd.keyring;
  const p = m.panel;
  const err = p.error ? h("p", { class: "err", role: "alert" }, p.error) : null;
  const busy = p.busy ? h("p", { role: "status" }, h("b", null, p.busy)) : null;
  if (p.view === "new-code") {
    if (p.step === "show") {
      return [h("section", { class: "card" }, h("h2", null, MANAGE_COPY.newCodeTitle), h("p", null, MANAGE_COPY.newCodeBody),
        h("pre", { class: "code", "aria-label": "New recovery code" }, m.code ?? ""),
        h("button", { class: "primary", onclick: k.manageCodeSaved }, MANAGE_COPY.newCodeSaved), err,
        h("button", { class: "link", onclick: k.manageCancel }, MANAGE_COPY.cancel))];
    }
    let input: HTMLInputElement | null = null;
    return [h("section", { class: "card" }, h("h2", null, MANAGE_COPY.newCodeTitle), h("p", null, MANAGE_COPY.newCodeCheck.replace("{group}", GROUP_WORDS[p.typeBackGroup])),
      h("form", { onsubmit: (e: Event) => { e.preventDefault(); if (input) k.manageSaveCode(input.value); } },
        h("label", null, KEYRING_COPY.typeBackLabel, " ", input = h("input", { autocomplete: "off", spellcheck: "false", autocapitalize: "characters", maxlength: "4", size: "6", disabled: p.busy !== null }) as HTMLInputElement),
        " ", h("button", { type: "submit", class: "primary", disabled: p.busy !== null }, MANAGE_COPY.newCodeSave)),
      busy, err,
      p.busy ? null : h("button", { class: "link", onclick: k.manageBackToCode }, "Show the code again"),
      p.busy ? null : h("button", { class: "link", onclick: k.manageCancel }, MANAGE_COPY.cancel))];
  }
  if (p.view === "rekey") return rekeyCard(m, hd);
  const now = Date.now();
  const rows = m.ways.map((w) => {
    const asking = p.confirm && p.confirm.kind === w.kind && p.confirm.idHex === w.idHex;
    return h("li", null,
      h("span", null, KIND_LABEL[w.kind]), " ", h("span", { class: "muted" }, lastUsedText(w.lastUsed, now)), " ",
      w.weak ? h("span", { class: "muted" }, "(", MANAGE_COPY.weak, ") ") : null,
      asking
        ? h("span", { role: "alert" }, h("span", null, p.confirm!.warn ? MANAGE_COPY.removeLastPasskey + " " : "", MANAGE_COPY.removeAsk), " ",
            h("button", { class: "danger", onclick: k.manageRemove, disabled: p.busy !== null }, MANAGE_COPY.removeConfirm), " ",
            h("button", { class: "link", onclick: k.manageCancel, disabled: p.busy !== null }, MANAGE_COPY.cancel))
        : h("button", { class: "link", onclick: () => k.manageAskRemove(w.kind, w.idHex), disabled: p.busy !== null || p.confirm !== null },
            w.kind === "wallet" && m.passkeyOnly ? MANAGE_COPY.passkeyOnly : MANAGE_COPY.remove));
  });
  return [h("section", { class: "card" }, h("h2", null, MANAGE_COPY.title), h("p", { class: "muted" }, MANAGE_COPY.body),
    h("ul", { class: "plain" }, ...rows),
    h("div", null,
      h("button", { onclick: k.manageAddPasskey, disabled: p.busy !== null || p.confirm !== null }, MANAGE_COPY.addPasskey), " ",
      h("button", { onclick: k.manageNewCode, disabled: p.busy !== null || p.confirm !== null }, MANAGE_COPY.newCode)),
    m.passkeyOnly ? h("p", { class: "muted" }, MANAGE_COPY.passkeyOnlyBody) : null,
    h("p", { class: "muted" }, MANAGE_COPY.leaked),
    m.canAddWallet ? h("div", null, h("p", { class: "muted" }, MANAGE_COPY.addWalletBody),
      h("button", { onclick: k.manageAddWallet, disabled: p.busy !== null || p.confirm !== null }, MANAGE_COPY.addWallet)) : null,
    m.canDropOld ? h("div", null, h("p", { class: "muted" }, m.rotated ? MANAGE_COPY.dropOldBodyRotated : MANAGE_COPY.dropOldBody),
      h("button", { onclick: k.manageDropOld, disabled: p.busy !== null || p.confirm !== null }, MANAGE_COPY.dropOld)) : null,
    h("div", null, h("p", { class: "muted" }, MANAGE_COPY.rekeyOffer), h("p", { class: "muted" }, MANAGE_COPY.rekeyLimits),
      h("button", { onclick: k.manageRekey, disabled: p.busy !== null || p.confirm !== null }, MANAGE_COPY.rekeyTitle)),
    busy, err, p.notice ? h("p", { role: "status" }, p.notice) : null)];
}

/** Replacing the keys: the ways in to keep, the new code, then the type-back that saves it. */
function rekeyCard(m: NonNullable<KeyringView["manage"]>, hd: Handlers): Node[] {
  const k = hd.keyring;
  const p = m.panel;
  const r = m.rekey;
  if (p.view !== "rekey" || !r) return [];
  const off = p.busy !== null;
  const err = p.error ? h("p", { class: "err", role: "alert" }, p.error) : null;
  const busy = p.busy ? h("p", { role: "status" }, h("b", null, p.busy)) : null;
  const cancel = off ? null : h("button", { class: "link", onclick: k.manageCancel }, MANAGE_COPY.cancel);
  const card = (...kids: Child[]) => [h("section", { class: "card" }, h("h2", null, MANAGE_COPY.rekeyTitle), ...kids)];
  if (p.step === "ways") {
    return card(h("p", null, MANAGE_COPY.rekeyWaysBody), h("p", { class: "muted" }, MANAGE_COPY.rekeyLimits),
      r.passkeys.total ? h("div", null, h("p", null, MANAGE_COPY.rekeyPasskeys.replace("{done}", String(r.passkeys.done)).replace("{total}", String(r.passkeys.total))),
        r.passkeys.done < r.passkeys.total ? h("button", { onclick: k.manageRekeyPasskey, disabled: off }, MANAGE_COPY.rekeyTap) : null) : null,
      r.wallet === "offer" ? h("div", null, h("p", { class: "muted" }, MANAGE_COPY.rekeyWalletWarn), m.canKeepWallet ? h("button", { onclick: k.manageRekeyWallet, disabled: off }, MANAGE_COPY.rekeyWallet) : null) : null,
      r.wallet === "kept" ? h("p", null, MANAGE_COPY.rekeyWalletKept, " ", h("button", { class: "link", onclick: k.manageRekeyDropWallet, disabled: off }, MANAGE_COPY.rekeyWalletDrop)) : null,
      h("div", null, h("button", { class: "primary", onclick: k.manageRekeyNext, disabled: off || !r.enough }, MANAGE_COPY.rekeyNext)),
      busy, err, cancel);
  }
  if (p.step === "show") {
    return card(h("p", null, MANAGE_COPY.rekeyCodeBody),
      h("pre", { class: "code", "aria-label": "New recovery code" }, m.code ?? ""),
      h("button", { class: "primary", onclick: k.manageCodeSaved }, MANAGE_COPY.newCodeSaved), err,
      p.sealed ? null : h("button", { class: "link", onclick: k.manageBackToWays }, "Back"), cancel);
  }
  let input: HTMLInputElement | null = null;
  return card(h("p", null, MANAGE_COPY.newCodeCheck.replace("{group}", GROUP_WORDS[p.typeBackGroup])),
    h("form", { onsubmit: (e: Event) => { e.preventDefault(); if (input) k.manageRekeySave(input.value); } },
      h("label", null, KEYRING_COPY.typeBackLabel, " ", input = h("input", { autocomplete: "off", spellcheck: "false", autocapitalize: "characters", maxlength: "4", size: "6", disabled: off }) as HTMLInputElement),
      " ", h("button", { type: "submit", class: "primary", disabled: off }, MANAGE_COPY.rekeySave)),
    busy, err,
    off ? null : h("button", { class: "link", onclick: k.manageBackToCode }, "Show the code again"), cancel);
}
