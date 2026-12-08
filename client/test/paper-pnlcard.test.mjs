// PAPER PnL card: pure drawing against a fake canvas context. Run: npx tsc --outDir dist && node --test test/paper-pnlcard.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { drawPnlCard, sanitizeText, cardText, cardFileName, shareText, xIntentUrl, PAPER_LABEL, APP_NAME, CARD_W, CARD_H } from "../dist/paper/pnlcard.js";

/** A fake canvas: records every fillText / fillRect; text measures 12 px a character. */
function fakeCanvas({ noContext = false } = {}) {
  const calls = { text: [], rects: [] };
  const ctx = {
    fillStyle: "", font: "", textAlign: "", textBaseline: "",
    fillRect: (...a) => calls.rects.push(a),
    fillText: (text, x, y, maxWidth) => calls.text.push({ text, x, y, maxWidth, font: ctx.font }),
    measureText: (t) => ({ width: t.length * 12 }),
  };
  return { canvas: { width: 0, height: 0, getContext: (k) => (k === "2d" && !noContext ? ctx : null) }, calls };
}
const base = { symbol: "PEPE", side: "long", leverage: 2, roiPct: 12.345, pnlUsd: 23.456, entry: 0.00037, exit: 0.0004, status: "closed", name: "Ana", pseudonym: "Swift Otter #0042", ts: 1_780_000_000 };
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩​-‏]/;

test("the card is 1200x630 and always shows the paper label, the app name and the footnote", () => {
  const { canvas, calls } = fakeCanvas();
  assert.equal(drawPnlCard(canvas, base), true);
  assert.equal(canvas.width, 1200); assert.equal(canvas.height, 630); assert.equal(CARD_W, 1200); assert.equal(CARD_H, 630);
  const shown = calls.text.map((c) => c.text);
  assert.ok(shown.includes(PAPER_LABEL)); assert.equal(PAPER_LABEL, "PAPER TRADE · simulated");
  assert.ok(shown.includes(APP_NAME));
  assert.ok(shown.some((t) => /Simulated with paper USDC/.test(t)));
  assert.ok(shown.some((t) => t === "+12.35%"), "ROI");
  assert.ok(shown.some((t) => t === "+23.46 paper USDC"), "PnL");
  assert.ok(shown.some((t) => /PEPE\s+LONG\s+2\.0x/.test(t)));
  assert.ok(shown.some((t) => t === "Ana"));
  assert.ok(shown.some((t) => /^Entry\s+0\.0003700$/.test(t)) && shown.some((t) => /^Exit\s+0\.0004000$/.test(t)));
  assert.ok(calls.text.every((c) => c.x >= 0 && c.x <= 1200 && c.y > 0 && c.y <= 630));
});

test("the label is drawn whatever the input is: open, short, loss, garbage numbers, hostile strings", () => {
  const inputs = [
    { ...base, status: "open", side: "short", roiPct: -80, pnlUsd: -40 },
    { ...base, roiPct: NaN, pnlUsd: Infinity, entry: null, exit: -1, leverage: NaN },
    { ...base, symbol: undefined, name: undefined, pseudonym: undefined },
    { symbol: "<img src=x onerror=alert(1)>", side: "up", leverage: 1e9, roiPct: 1e12, pnlUsd: -1e12, entry: 1, exit: 1, status: "bogus", name: "‮evil\u0000name\n", pseudonym: 42 },
  ];
  for (const i of inputs) {
    const { canvas, calls } = fakeCanvas();
    assert.equal(drawPnlCard(canvas, i), true);
    assert.ok(calls.text.some((c) => c.text === PAPER_LABEL), "label present");
    assert.ok(calls.text.some((c) => c.text === APP_NAME));
    for (const c of calls.text) assert.ok(!CTRL.test(c.text), `no control characters: ${JSON.stringify(c.text)}`);
  }
  // an open position says "Mark", a closed trade "Exit"
  const o = fakeCanvas(); drawPnlCard(o.canvas, { ...base, status: "open" });
  assert.ok(o.calls.text.some((c) => /^Mark\s/.test(c.text)) && o.calls.text.some((c) => c.text === "OPEN POSITION"));
  const cl = fakeCanvas(); drawPnlCard(cl.canvas, base);
  assert.ok(cl.calls.text.some((c) => /^Exit\s/.test(c.text)) && cl.calls.text.some((c) => c.text === "CLOSED TRADE"));
});

test("long names and symbols are truncated and fit their box; drawn text never exceeds the allowed width", () => {
  const { canvas, calls } = fakeCanvas();
  drawPnlCard(canvas, { ...base, name: "N".repeat(500), symbol: "S".repeat(300) });
  const texts = calls.text.map((c) => c.text);
  const who = texts.find((t) => /^N+…$/.test(t));
  assert.ok(who, "name truncated with an ellipsis"); assert.ok(who.length <= 24);
  const sym = texts.find((t) => /^S+…\s+LONG/.test(t)); assert.ok(sym, "symbol truncated"); assert.ok(sym.length < 60);
  for (const c of calls.text) if (c.maxWidth) assert.ok(c.text.length * 12 <= c.maxWidth + 12, `${c.text.slice(0, 20)} fits ${c.maxWidth}`);
  assert.equal(sanitizeText("x".repeat(100), 10).length, 10);
  assert.equal(sanitizeText("x".repeat(100), 10), "xxxxxxxxx…");
  assert.equal(sanitizeText("short", 10), "short");
  assert.equal(sanitizeText("a\u0000b\u0007c\td\ne‮f​g", 40), "a b c d e f g");
  assert.equal(sanitizeText("  \n\t ", 10), ""); assert.equal(sanitizeText({ toString: () => "x" }, 10), ""); assert.equal(sanitizeText(null, 10), "");
  assert.equal(sanitizeText("ab\ud83d\ude80\ud83d\ude80cd", 4), "ab…", "a cut never leaves half an emoji");
});

test("a canvas with no 2d context is reported, not thrown", () => {
  const { canvas } = fakeCanvas({ noContext: true });
  assert.equal(drawPnlCard(canvas, base), false);
});

test("text is only ever drawn with fillText: no markup is produced, and no wallet address is ever shown", () => {
  const t = cardText({ ...base, name: "" });
  assert.equal(t.who, "Swift Otter #0042", "no typed name: the season pseudonym");
  assert.equal(cardText({ ...base, name: undefined, pseudonym: undefined }).who, "paper trader");
  // A caller that still passes a wallet (old code) gets it ignored: the card has no wallet field.
  const w = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const t2 = cardText({ ...base, name: undefined, pseudonym: undefined, wallet: w });
  assert.ok(!JSON.stringify(t2).includes(w.slice(0, 4)) && !shareText({ ...base, wallet: w }).includes(w.slice(0, 4)));
  assert.equal(cardText({ ...base, symbol: "<b>x</b>" }).symbol, "<b>x</b>", "drawn as text; fillText never parses it");
});

test("download name and share link: ascii file name, our own URL-encoded text, simulated label, no user HTML", () => {
  assert.equal(cardFileName(base), "ringside-paper-pepe-long.png");
  assert.equal(cardFileName({ ...base, symbol: "../../x<y>", side: "short" }), "ringside-paper-x-y-short.png");
  assert.equal(cardFileName({ ...base, symbol: "***" }), "ringside-paper-token-long.png");
  const txt = shareText(base);
  assert.match(txt, /LONG PEPE 2\.0x on Ringside: \+12\.35% ROI/); assert.ok(txt.includes("PAPER TRADE · simulated"));
  const url = new URL(xIntentUrl(base));
  assert.equal(url.origin, "https://x.com"); assert.equal(url.pathname, "/intent/post");
  assert.equal(url.searchParams.get("text"), txt);
  const hostile = xIntentUrl({ ...base, symbol: "A&b=c#<script>alert(1)</script>" });
  assert.ok(!/[<>"' ]/.test(hostile), "everything is percent-encoded");
  assert.ok(new URL(hostile).searchParams.get("text").includes("A&b=c#<scri"), "round-trips as plain text (symbol capped at 12 characters), which X shows as text");
  assert.equal([...new URL(hostile).searchParams.keys()].join(), "text");
  assert.ok(!CTRL.test(new URL(xIntentUrl({ ...base, symbol: "a\u0000b‮" })).searchParams.get("text")));
});
