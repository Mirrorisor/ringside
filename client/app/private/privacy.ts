// Privacy indicators for the private market screen. Every value on the screen carries one of these, driven by the
// visibility table in src/private/fields.ts, so the screen never claims more privacy than the program provides.
import { h } from "../social/dom";
import type { FieldVisibility, Visibility } from "../../src/private/fields";

const LABEL: Record<Visibility, string> = {
  public: "Public",
  hidden: "Encrypted",
  "revealed-on-liq": "Encrypted",
  local: "Only you",
};
const TITLE: Record<Visibility, string> = {
  public: "Anyone can read this on chain.",
  hidden: "Stored on chain only as ciphertext for the Arcium MPC cluster. Nobody, including you, can read it from chain.",
  "revealed-on-liq": "Stored on chain only as ciphertext for the Arcium MPC cluster. It becomes public only if the position is liquidated.",
  local: "Never leaves this browser. Computed from your own decrypted order.",
};
const GLYPH: Record<Visibility, string> = {
  public: "M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12zm11 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", // eye
  hidden: "M6 10V7a6 6 0 0 1 12 0v3h1a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V11a1 1 0 0 1 1-1h1zm2 0h8V7a4 4 0 0 0-8 0v3z", // lock
  "revealed-on-liq": "M6 10V7a6 6 0 0 1 12 0v3h1a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V11a1 1 0 0 1 1-1h1zm2 0h8V7a4 4 0 0 0-8 0v3z",
  local: "M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-6v2h3v2H7v-2h3v-2H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm1 2v9h14V6H5z", // screen
};

function glyph(v: Visibility): SVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "12"); svg.setAttribute("height", "12"); svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path"); p.setAttribute("d", GLYPH[v]); p.setAttribute("fill", "currentColor"); p.setAttribute("fill-rule", "evenodd");
  svg.append(p);
  return svg;
}

/** A small badge: Public / Encrypted / Only you. `data-vis` lets tests read what the screen claims. */
export function privacyTag(v: Visibility, extra?: string): HTMLElement {
  const t = h("span", { class: `ptag ptag-${v}`, "data-vis": v, title: TITLE[v] + (extra ? ` ${extra}` : "") });
  t.append(glyph(v), document.createTextNode(LABEL[v]));
  return t;
}

/** One labelled value row with its privacy badge. */
export function privRow(label: string, value: Node | string, v: Visibility, key?: string): HTMLElement {
  return h("div", { class: "prow", "data-field": key ?? label },
    h("span", { class: "plabel" }, label, " ", privacyTag(v)),
    h("span", { class: "pval" }, value));
}

/** "Who can see what" panel, straight from the visibility table. */
export function visibilityPanel(title: string, rows: readonly FieldVisibility[]): HTMLElement {
  const body = h("div", { class: "vis-rows" });
  for (const r of rows) body.append(h("div", { class: "vis-row", "data-field": r.key },
    h("div", null, h("b", null, r.label), " ", privacyTag(r.vis), r.vis === "revealed-on-liq" ? h("span", { class: "muted small" }, " · public if liquidated") : null),
    h("div", { class: "muted small" }, r.note)));
  return h("div", { class: "vis" }, h("h4", null, title), body);
}

/** A masked value for a hidden field the viewer cannot decrypt. */
export const masked = () => h("span", { class: "masked", "aria-label": "Encrypted" }, "••••••");
