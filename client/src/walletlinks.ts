/**
 * Pure helpers for the "no wallet found" screen: wallet browse deep links, install links and user-agent checks.
 * No DOM access here, so everything is unit-tested in Node. Every link produced is https.
 */

export type WalletId = "phantom" | "solflare" | "backpack";

/** The page address a wallet's in-app browser should open: origin + path + query (no fragment), exactly as given. */
export function pageUrl(loc: { origin: string; pathname: string; search: string }): string {
  return loc.origin + loc.pathname + loc.search;
}

// Documented browse deep links. url and ref are encodeURIComponent'd, so a '#', '?', '&', '/' or '%' in the page's own
// path or query stays inside the one parameter and can never add or replace a parameter of the wallet's link.
const BROWSE: Record<WalletId, string> = {
  // Phantom and Solflare: documented browse deeplinks.
  phantom: "https://phantom.app/ul/browse/",
  solflare: "https://solflare.com/ul/v1/browse/",
  // Backpack documents a browse deeplink taking url and ref in this same pattern; NOT verified on a real device.
  backpack: "https://backpack.app/ul/v1/browse/",
};

/** `https://<wallet>/.../browse/<url>?ref=<ref>` with both values fully percent-encoded. Throws unless both are http(s) origins/URLs. */
export function browseLink(wallet: WalletId, url: string, ref: string): string {
  for (const [name, v] of [["url", url], ["ref", ref]] as const) {
    let p: string;
    try { p = new URL(v).protocol; } catch { throw new Error(`walletlinks: ${name} is not a URL`); }
    if (p !== "https:" && p !== "http:") throw new Error(`walletlinks: ${name} must be http(s)`);
  }
  const out = `${BROWSE[wallet]}${encodeURIComponent(url)}?ref=${encodeURIComponent(ref)}`;
  if (new URL(out).protocol !== "https:") throw new Error("walletlinks: link is not https");
  return out;
}

export const WALLET_LABEL: Record<WalletId, string> = { phantom: "Phantom", solflare: "Solflare", backpack: "Backpack" };

/** The three browse deep links for the page currently open. */
export function openInLinks(loc: { origin: string; pathname: string; search: string }): { id: WalletId; name: string; href: string }[] {
  const url = pageUrl(loc);
  return (Object.keys(BROWSE) as WalletId[]).map((id) => ({ id, name: WALLET_LABEL[id], href: browseLink(id, url, loc.origin) }));
}

/** Where to install each wallet on a desktop browser. Plain https anchors. */
export const INSTALL_LINKS: readonly { name: string; href: string }[] = [
  { name: "Phantom", href: "https://phantom.com/" },
  { name: "Solflare", href: "https://solflare.com/" },
  { name: "Backpack", href: "https://backpack.app/" },
  { name: "Jupiter Mobile", href: "https://jup.ag/mobile" },
];

/** True for phones and tablets (touch user agents). Desktop and unknown agents are false. */
export function isMobileUA(ua: string): boolean {
  if (!ua) return false;
  return /Android|iPhone|iPad|iPod|Mobile|webOS|BlackBerry|IEMobile|Opera Mini/i.test(ua);
}

/** Android Chrome-like browser where Mobile Wallet Adapter can connect (a plain browser, not a WebView or a wallet's in-app browser). */
export function canUseMwa(ua: string): boolean {
  if (!/Android/i.test(ua)) return false;
  if (/; wv\)|\bwv\b|WebView/i.test(ua)) return false;
  return /Chrome\/\d+/.test(ua);
}
