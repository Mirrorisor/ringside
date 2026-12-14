/**
 * Subresource integrity for the pilot page (passkey plan, page hardening). Build-time only: the Vite config calls addSri on the built
 * private.html, which adds integrity="sha384-…" and crossorigin to every same-origin <script src> and <link rel="stylesheet"|"modulepreload">.
 * A tag that points at another origin is refused outright: the pilot page loads no third-party code.
 * Chunks loaded later by import() are not covered by SRI (browsers have no per-import integrity yet); the page's CSP (script-src 'self')
 * still limits them to the page's own origin.
 */
import { createHash } from "node:crypto";

const TAG = /<(script|link)\b([^>]*)>/gi;
const attr = (attrs: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i").exec(attrs)?.[1];

/** Adds integrity to the page's own scripts and styles. `read` returns a built file's bytes by its path as written in the tag. */
export function addSri(html: string, read: (path: string) => Uint8Array): string {
  return html.replace(TAG, (whole, tag: string, attrs: string) => {
    const url = tag.toLowerCase() === "script" ? attr(attrs, "src") : attr(attrs, "href");
    if (!url) return whole;
    const rel = (attr(attrs, "rel") ?? "").toLowerCase();
    if (tag.toLowerCase() === "link" && rel !== "stylesheet" && rel !== "modulepreload") return whole;
    if (/^([a-z][a-z0-9+.-]*:)?\/\//i.test(url)) throw new Error(`the pilot page loads ${url} from another origin; it must load only its own files`);
    if (/\bintegrity\s*=/i.test(attrs)) return whole;
    const digest = createHash("sha384").update(read(url)).digest("base64");
    const cors = /\bcrossorigin\b/i.test(attrs) ? "" : " crossorigin";
    return `<${tag}${attrs.replace(/\s*\/?$/, "")} integrity="sha384-${digest}"${cors}>`;
  });
}
