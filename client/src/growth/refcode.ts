/**
 * Referral code capture for the web app (pure, no DOM access): the format check mirrors the server's normalizeCode in referrals.ts
 * (8 characters of Crockford base32, I/L read as 1 and O as 0), and `captureRef` decides what to remember and what the address bar
 * should look like afterwards. The page never learns whether a code is real: the server answers the same either way.
 */
const CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/; // Crockford base32: no I, L, O, U

/** The canonical code, or null when `v` cannot be one. */
export function parseRefCode(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 32) return null;
  const c = v.trim().toUpperCase().replace(/[IL]/g, "1").replace(/O/g, "0");
  return CODE.test(c) ? c : null;
}

export interface RefCapture {
  /** The code to remember: a valid one from the URL, else the one already stored (or null). */
  code: string | null;
  /** The query string without `ref` ("" or "?a=b"), valid or not. */
  search: string;
  /** True when the URL carried a `ref` parameter (so the address bar should be cleaned). */
  hadRef: boolean;
}

/** `search` is location.search; `stored` is what sessionStorage held (a bad stored value is ignored). */
export function captureRef(search: string, stored: string | null): RefCapture {
  const keep = parseRefCode(stored);
  let p: URLSearchParams;
  try { p = new URLSearchParams(search); } catch { return { code: keep, search, hadRef: false }; }
  if (!p.has("ref")) return { code: keep, search: search === "?" ? "" : search, hadRef: false };
  const fresh = p.getAll("ref").map(parseRefCode).find((c) => c !== null) ?? null;
  p.delete("ref");
  const rest = p.toString();
  return { code: fresh ?? keep, search: rest ? `?${rest}` : "", hadRef: true };
}

/** The text we put in a share (X post or system share sheet). Ours, never from the server. */
export const inviteText = (link: string): string => `Paper-trade memecoin perps with me on Ringside — free, no real money. ${link}`;
export const INVITE_LEAD = "Paper-trade memecoin perps with me on Ringside — free, no real money.";
/** X's compose link with our text URL-encoded. */
export const inviteIntentUrl = (link: string): string => `https://x.com/intent/post?text=${encodeURIComponent(inviteText(link))}`;

/** `search` with `ref=<code>` set (unchanged when there is no code). Used for the "open in wallet" links: a wallet's in-app browser has its own storage, so the code must travel in the address. */
export function withRef(search: string, code: string | null): string {
  if (!code) return search;
  const p = new URLSearchParams(search);
  p.set("ref", code);
  return `?${p.toString()}`;
}
