/** DOM pieces for the polish layer: (i) tips, the first-screen "top markets" cards, the 3-step walkthrough, the glossary card and loading skeletons. */
import { h } from "../social/dom";
import { GLOSSARY, ONBOARD_STEPS, dismissOnboarding, onboardingDismissed, term, type TermId } from "./help";

let openPop: { btn: HTMLElement; pop: HTMLElement } | null = null;
let wired = false;

function closePop() {
  if (!openPop) return;
  openPop.btn.setAttribute("aria-expanded", "false"); openPop.pop.remove(); openPop = null;
}
function placePop(btn: HTMLElement, pop: HTMLElement) {
  const r = btn.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = window.innerHeight;
  const w = Math.min(320, vw - 24);
  pop.style.width = `${w}px`;
  pop.style.left = `${Math.max(12, Math.min(vw - w - 12, r.left + r.width / 2 - w / 2))}px`;
  const hgt = pop.offsetHeight, below = vh - r.bottom;
  pop.style.top = `${below >= hgt + 12 || r.top < hgt + 12 ? Math.min(r.bottom + 8, Math.max(8, vh - hgt - 8)) : r.top - hgt - 8}px`;
}
function wire() {
  if (wired) return; wired = true;
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && openPop) { const b = openPop.btn; closePop(); b.focus(); } });
  document.addEventListener("click", (e) => { if (openPop && !(e.target as Element).closest?.(".tip, .tip-pop")) closePop(); });
  window.addEventListener("resize", closePop);
  window.addEventListener("scroll", closePop, { passive: true, capture: true });
}

/** A small (i) button that explains a glossary term in a popover. Works by tap, click and keyboard; Escape or a tap elsewhere closes it. */
export function tip(id: TermId, label?: string): HTMLElement {
  wire();
  const t = term(id);
  const popId = `tip-${id}`;
  const btn = h("button", { type: "button", class: "tip", "aria-label": label ?? `What is ${t.title}?`, "aria-expanded": "false", "aria-controls": popId, "data-tip": id, title: t.title }, "i");
  btn.addEventListener("click", (e) => {
    e.preventDefault(); e.stopPropagation();
    if (openPop?.btn === btn) { closePop(); return; }
    closePop();
    const pop = h("div", { class: "tip-pop", id: popId, role: "note" }, h("b", null, t.title), h("p", null, t.body));
    document.body.append(pop); placePop(btn, pop);
    btn.setAttribute("aria-expanded", "true"); openPop = { btn, pop };
  });
  return btn;
}
/** `text` followed by its (i): for labels and summary rows. */
export const withTip = (text: string | Node, id: TermId): HTMLElement => h("span", { class: "tipline" }, text, tip(id));

/** Placeholder rows shown while the market list loads, so the first screen is never blank. */
export function skeletonRows(n = 5): HTMLElement[] {
  return Array.from({ length: n }, () => h("div", { class: "skel-row", "aria-hidden": "true" }, h("span", { class: "skel skel-av" }), h("span", { class: "skel-l" }, h("span", { class: "skel skel-a" }), h("span", { class: "skel skel-b" })), h("span", { class: "skel skel-c" })));
}

/** The 3-step walkthrough card. `store` remembers the dismissal; `onDismiss` lets the page show its "How it works" link again. */
export function onboardingCard(store: Storage | null, onDismiss: () => void): HTMLElement {
  const card = h("section", { class: "pt-card onboard", id: "pOnboard", "aria-labelledby": "pOnboardT" });
  const close = h("button", { type: "button", class: "linkbtn", id: "pOnboardX", "aria-label": "Hide the walkthrough", onclick: () => { dismissOnboarding(store); card.hidden = true; onDismiss(); } }, "Hide");
  card.append(
    h("div", { class: "ob-h" }, h("h3", { id: "pOnboardT" }, "New here? Paper trade in 3 steps"), close),
    h("ol", { class: "ob-steps" }, ...ONBOARD_STEPS.map((s, i) => h("li", null, h("span", { class: "ob-n", "aria-hidden": "true" }, String(i + 1)), h("span", null, h("b", null, s.title), h("span", { class: "muted small ob-b" }, s.body))))));
  card.hidden = onboardingDismissed(store);
  return card;
}

/** "Top markets": tappable cards for the few markets worth trying first. */
export function featuredCard(m: { symbol: string; sub: string; price: string; change: string; changeClass: string; avatar: HTMLElement; tag: HTMLElement | null }, onPick: () => void): HTMLElement {
  return h("button", { type: "button", class: "feat-card", "aria-label": `Open ${m.symbol} market, ${m.price}`, onclick: onPick },
    h("span", { class: "fc-top" }, m.avatar, h("span", { class: "fc-sym" }, h("b", null, m.symbol), m.tag)),
    h("span", { class: "fc-px mono" }, m.price),
    h("span", { class: `chg mono ${m.changeClass}`.trim() }, m.change),
    h("span", { class: "muted small fc-sub" }, m.sub));
}

/** The whole glossary, each term collapsed, for anyone who wants it in one place. */
export function glossaryCard(): HTMLElement {
  return h("details", { class: "pt-card glossary", id: "pGlossary" },
    h("summary", null, h("b", null, "Glossary: what do these words mean?")),
    h("dl", null, ...GLOSSARY.flatMap((t) => [h("dt", { id: `g-${t.id}` }, t.title), h("dd", null, t.body)])));
}
