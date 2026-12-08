/**
 * Shareable PAPER PnL card: pure drawing logic for a 1200x630 canvas, written against a minimal canvas-like interface so a fake context can test it.
 * No DOM, no I/O, no fonts or images beyond the system font stack. All text goes through `fillText` from strings that were sanitised here
 * (control and bidi characters stripped, length capped), never as markup. The card always carries the "PAPER TRADE · simulated" label.
 */
export const CARD_W = 1200, CARD_H = 630;
export const APP_NAME = "Ringside";
export const PAPER_LABEL = "PAPER TRADE · simulated";
export const FOOTNOTE = "Simulated with paper USDC. Not real money, not financial advice.";
const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

/** The slice of CanvasRenderingContext2D this module uses. */
export interface CardCtx {
  fillStyle: string; font: string; textAlign: string; textBaseline: string;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number, maxWidth?: number): void;
  measureText(text: string): { width: number };
}
export interface CardCanvas { width: number; height: number; getContext(kind: "2d"): CardCtx | null }

export interface PnlCardInput {
  symbol: string; side: "long" | "short"; leverage: number;
  /** return on the capital in the trade, in percent (12.5 = +12.5%) */ roiPct: number;
  /** realised (closed) or unrealised (open) result in paper USDC */ pnlUsd: number;
  /** entry price, SOL per token */ entry: number | null; /** exit price (closed) or the current mark (open), SOL per token */ exit: number | null;
  status: "closed" | "open";
  /** The unit of entry / exit: "sol" (SOL per token, the default) or "usd" (USD per coin: a Hyperliquid market) */ quote?: "sol" | "usd";
  /** The name the trader typed for this card (optional). */ name?: string;
  /**
   * The fallback label when no name is typed: the season pseudonym (or the public display name) from GET /paper/account `identity.cardName`.
   * The card never shows a wallet address (docs/privacy.md): there is deliberately no wallet field.
   */
  pseudonym?: string;
  /** unix seconds, for the date line */ ts?: number;
}

// Control characters (C0, DEL, C1), zero-width and bidi controls, line / paragraph separators, BOM.
// eslint-disable-next-line no-control-regex
const STRIP = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
/** Plain, single-line, length-capped text; `max` counts UTF-16 code units and a cut adds an ellipsis inside the cap. Anything not a string becomes "". */
export function sanitizeText(v: unknown, max: number): string {
  if (typeof v !== "string" && typeof v !== "number") return "";
  const s = String(v).replace(STRIP, " ").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, Math.max(0, max - 1));
  return `${/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
export const fmtSigned = (n: number, d = 2): string => (finite(n) ? `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}` : "–");
/** SOL per token with significant digits for tiny prices. */
export const fmtPrice = (n: number | null, quote: "sol" | "usd" = "sol"): string => {
  if (!(finite(n) && n > 0)) return "–";
  if (quote === "usd") return n >= 1_000 ? `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : n >= 1 ? `$${n.toFixed(4)}` : `$${n.toPrecision(4)}`;
  return n >= 0.01 ? n.toFixed(4) : n.toPrecision(4);
};
/** The caption under the entry / exit prices. */
export const priceUnit = (i: { quote?: "sol" | "usd" }): string => (i.quote === "usd" ? "USD per coin" : "SOL per token");
export const shortWallet = (w: string): string => { const s = sanitizeText(w, 64); return s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s; };
const dateLine = (ts?: number): string => (finite(ts) && ts > 0 ? new Date(ts * 1000).toISOString().slice(0, 10) : "");

/** The text of every line the card shows, after sanitising (exported so tests and the share text agree with what is drawn). */
export function cardText(i: PnlCardInput) {
  const symbol = sanitizeText(i.symbol, 12) || "TOKEN";
  const side = i.side === "short" ? "SHORT" : "LONG";
  const lev = finite(i.leverage) && i.leverage > 0 ? `${Math.min(i.leverage, 999).toFixed(1)}x` : "";
  const who = sanitizeText(i.name, 24) || sanitizeText(i.pseudonym, 24) || "paper trader";
  return {
    symbol, side, lev,
    roi: finite(i.roiPct) ? `${fmtSigned(i.roiPct)}%` : "–",
    pnl: `${fmtSigned(i.pnlUsd)} paper USDC`,
    entry: fmtPrice(i.entry, i.quote), exit: fmtPrice(i.exit, i.quote), unit: priceUnit(i), exitLabel: i.status === "open" ? "Mark" : "Exit", state: i.status === "open" ? "OPEN POSITION" : "CLOSED TRADE",
    who, date: dateLine(i.ts),
  };
}
const tone = (n: number): string => (finite(n) && n > 0 ? "#3ddc97" : finite(n) && n < 0 ? "#ff5d73" : "#c9d1e0");

/** Shrinks a string with an ellipsis until it measures within `maxPx` at the context's current font. */
function fit(ctx: CardCtx, text: string, maxPx: number): string {
  if (ctx.measureText(text).width <= maxPx) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(`${s}…`).width > maxPx) s = s.slice(0, -1);
  return `${s}…`;
}
/** Draws the card on `canvas` (sets it to 1200x630). Returns false only when the canvas has no 2d context. */
export function drawPnlCard(canvas: CardCanvas, input: PnlCardInput): boolean {
  canvas.width = CARD_W; canvas.height = CARD_H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  const t = cardText(input), c = tone(finite(input.pnlUsd) && input.pnlUsd !== 0 ? input.pnlUsd : input.roiPct);
  const text = (s: string, x: number, y: number, size: number, color: string, o: { weight?: number; align?: "left" | "right" | "center"; maxPx?: number } = {}) => {
    ctx.font = `${o.weight ?? 400} ${size}px ${FONT}`;
    ctx.fillStyle = color; ctx.textAlign = o.align ?? "left"; ctx.textBaseline = "alphabetic";
    const shown = o.maxPx ? fit(ctx, s, o.maxPx) : s;
    ctx.fillText(shown, x, y, o.maxPx);
  };
  // background, accent bar, panel
  ctx.fillStyle = "#0b0e14"; ctx.fillRect(0, 0, CARD_W, CARD_H);
  ctx.fillStyle = c; ctx.fillRect(0, 0, 14, CARD_H);
  ctx.fillStyle = "#141a26"; ctx.fillRect(60, 130, 1080, 380);
  // header: app name and the paper label (always drawn)
  text(APP_NAME, 60, 90, 48, "#f2f5fb", { weight: 800 });
  ctx.fillStyle = "#3a2f10"; ctx.fillRect(700, 44, 440, 56);
  text(PAPER_LABEL, 920, 83, 28, "#ffc857", { weight: 700, align: "center", maxPx: 420 });
  // market line
  text(`${t.symbol}  ${t.side}${t.lev ? `  ${t.lev}` : ""}`, 90, 200, 44, "#f2f5fb", { weight: 700, maxPx: 700 });
  text(t.state, 1110, 200, 24, "#8b95a9", { weight: 600, align: "right", maxPx: 300 });
  // the numbers
  text(t.roi, 90, 345, 150, c, { weight: 800, maxPx: 1000 });
  text(t.pnl, 90, 410, 40, c, { weight: 600, maxPx: 1000 });
  text(`Entry  ${t.entry}`, 90, 475, 30, "#c9d1e0", { maxPx: 460 });
  text(`${t.exitLabel}  ${t.exit}`, 600, 475, 30, "#c9d1e0", { maxPx: 460 });
  text(t.unit, 1110, 475, 22, "#8b95a9", { align: "right", maxPx: 260 });
  // footer
  text(t.who, 60, 565, 30, "#f2f5fb", { weight: 600, maxPx: 560 });
  if (t.date) text(t.date, 1140, 565, 26, "#8b95a9", { align: "right", maxPx: 220 });
  text(FOOTNOTE, 60, 605, 20, "#8b95a9", { maxPx: 1080 });
  return true;
}

/** File name for the downloaded PNG: ascii letters, digits and dashes only. */
export function cardFileName(i: PnlCardInput): string {
  const sym = sanitizeText(i.symbol, 12).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "token";
  return `ringside-paper-${sym.toLowerCase()}-${i.side === "short" ? "short" : "long"}.png`;
}
/** The post text we generate for sharing: only sanitised fields, never user HTML, and it says it is simulated. */
export function shareText(i: PnlCardInput): string {
  const t = cardText(i);
  return `${t.side} ${t.symbol}${t.lev ? ` ${t.lev}` : ""} on Ringside: ${t.roi} ROI (${t.pnl}). ${PAPER_LABEL}.`;
}
/** A share-to-X intent link (text URL-encoded; the text is ours). */
export function xIntentUrl(i: PnlCardInput): string {
  return `https://x.com/intent/post?text=${encodeURIComponent(shareText(i))}`;
}
