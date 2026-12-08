// Privacy indicators and warnings for the private market screen. Every value carries one of these badges, driven by the visibility
// tables in src/private/layout.ts, so the screen never claims more privacy than the program provides.
import { h } from "../social/dom";
import type { FieldVisibility, Visibility } from "../../src/private/layout";

const LABEL: Record<Visibility, string> = { public: "Public", hidden: "Encrypted", local: "Only you" };
const TITLE: Record<Visibility, string> = {
  public: "Anyone can read this on chain.",
  hidden: "Stored on chain only as ciphertext for the Arcium MPC cluster. Nobody can read it from chain; you read your own copy after a reveal.",
  local: "Never leaves this browser. Computed from your own revealed position.",
};
const GLYPH: Record<Visibility, string> = {
  public: "M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12zm11 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", // eye
  hidden: "M6 10V7a6 6 0 0 1 12 0v3h1a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V11a1 1 0 0 1 1-1h1zm2 0h8V7a4 4 0 0 0-8 0v3z", // lock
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
export function privRow(label: string, value: Node | string, v: Visibility, key?: string): HTMLElement {
  return h("div", { class: "prow", "data-field": key ?? label },
    h("span", { class: "plabel" }, label, " ", privacyTag(v)),
    h("span", { class: "pval" }, value));
}
export function visibilityPanel(title: string, rows: readonly FieldVisibility[]): HTMLElement {
  const body = h("div", { class: "vis-rows" });
  for (const r of rows) body.append(h("div", { class: "vis-row", "data-field": r.key }, h("div", null, h("b", null, r.label), " ", privacyTag(r.vis)), h("div", { class: "muted small" }, r.note)));
  return h("div", { class: "vis" }, h("h4", null, title), body);
}
/** A masked value for a hidden field the viewer has not revealed. */
export const masked = () => h("span", { class: "masked", "aria-label": "Encrypted" }, "••••••");

/** Low-anonymity warning, shown when the public open-position count is below the threshold. */
export function lowAnonymity(nOpen: bigint, t: { value: number; source: "program" | "config" | "provisional-default" }): HTMLElement {
  const src = t.source === "program" ? "set by the program" : t.source === "config" ? "set by this page's configuration" : "PROVISIONAL default, the program will set the real one";
  return h("div", { class: "lowanon", role: "alert", "data-threshold-source": t.source },
    h("b", null, "Low anonymity. "),
    `Only ${nOpen} open position${nOpen === 1n ? "" : "s"} in this market (warning below ${t.value}; ${src}). The count is public, so with so few traders your activity can single you out even though your size and side are encrypted.`);
}

/** The phishing warning about the key-derivation signature. */
export function signatureNote(): HTMLElement {
  return h("p", { class: "sigwarn", id: "sigNote" },
    h("b", null, "About the signature. "),
    "Your wallet will ask you to sign a message, not a transaction. It costs nothing and moves no funds, but anyone who gets that exact signature can read that one position. Sign it only on this site, and never because of a link, chat message or another page. It is never sent anywhere.");
}
