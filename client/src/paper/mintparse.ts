/**
 * Extracts a Solana token address (mint) from what a user pasted into the market search: a bare address, or a link from pump.fun, DexScreener, GMGN,
 * Birdeye, Solscan or GeckoTerminal. Pure and self-contained (the browser app imports it too). The pasted text is only ever READ: no link is
 * fetched or followed, and only a segment that is a whole base58 string of 32 to 44 characters decoding to exactly 32 bytes is accepted.
 *
 * Note that DexScreener and GeckoTerminal links carry a POOL address, not the token's: the server's resolve step accepts that too.
 */
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const WSOL = "So11111111111111111111111111111111111111112", SYSTEM = "11111111111111111111111111111111";
/** Link hosts whose URLs are read (www. is ignored). */
export const MINT_LINK_HOSTS = ["pump.fun", "dexscreener.com", "gmgn.ai", "birdeye.so", "solscan.io", "geckoterminal.com"];
/** Path words that introduce the address in those links (pump.fun/coin/<mint>, gmgn.ai/sol/token/<mint>, birdeye.so/token/<mint>, dexscreener.com/solana/<pair>). */
const LEAD = new Set(["token", "tokens", "coin", "coins", "sol", "solana", "address", "mint", "pair", "pairs", "pool", "pools", "account"]);

/** Is `s` a whole base58 string of 32 to 44 characters that decodes to exactly 32 bytes (and is not the system program or wrapped SOL)? */
export function isSolanaAddress(s: string): boolean {
  if (s.length < 32 || s.length > 44 || s === SYSTEM || s === WSOL) return false;
  let n = 0n;
  for (const c of s) { const i = ALPHA.indexOf(c); if (i < 0) return false; n = n * 58n + BigInt(i); }
  if (n >= 1n << 256n) return false;
  const zeros = s.length - s.replace(/^1+/, "").length;
  let bytes = 0; for (let t = n; t > 0n; t >>= 8n) bytes++;
  return bytes + zeros === 32; // the canonical encoding: leading 1s are leading zero bytes
}

/** The mint in `input` (a bare address, or a supported link), or null. At most 600 characters are looked at. */
export function parseMintInput(input: string): string | null {
  if (typeof input !== "string") return null;
  const text = input.replace(/[\p{Cc}\p{Cf}\p{Z}]/gu, " ").trim(); // control, format (zero-width, bidi) and space characters become plain spaces
  if (!text || text.length > 600) return null;
  if (isSolanaAddress(text)) return text;
  if (/\s/.test(text)) return null;
  let url: URL;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (!MINT_LINK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return null;
  // segments of the path, then of the query values and the fragment; "ref_<mint>" (GMGN's referral form) splits at the underscore
  const parts: string[] = [];
  for (const seg of url.pathname.split("/")) for (const t of seg.split(/[_:@,;=&]+/)) if (t) parts.push(t);
  for (const [, v] of url.searchParams) for (const t of v.split(/[_:@,;=&/]+/)) if (t) parts.push(t);
  for (const t of url.hash.replace(/^#/, "").split(/[/_:@,;=&?]+/)) if (t) parts.push(t);
  const found: { a: string; lead: boolean }[] = [];
  parts.forEach((t, i) => { if (isSolanaAddress(t) && !found.some((f) => f.a === t)) found.push({ a: t, lead: i > 0 && LEAD.has(parts[i - 1].toLowerCase()) }); });
  if (found.length === 1) return found[0].a;
  const led = found.filter((f) => f.lead);
  return led.length === 1 ? led[0].a : null; // more than one different address and no clear lead: ambiguous
}
/** Does the text look like an address or a link the user means as one (so the search offers "Add this coin")? */
export const looksLikeMintInput = (input: string): boolean => parseMintInput(input) !== null;
