// NOT Caddy. A small static server that copies the routes and headers of deploy/Caddyfile for the local rehearsal, so the pilot page and
// /private-old/ can be driven in a browser. It does not validate the Caddyfile: `caddy validate` stays a server step.
//   node static.mjs <Caddyfile> <site dir: zk-pilot/ zk-pilot-old/ srv/> <port> "<connect-src of the local RPC>"
import http from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, normalize, extname, sep } from "node:path";

const [caddyfile, siteDir, port, connect] = process.argv.slice(2);
const cf = readFileSync(caddyfile, "utf8");
/** The CSP written after `marker` in the Caddyfile, with the RPC origins of this rehearsal. */
const cspAfter = (marker) => {
  const at = cf.indexOf(marker);
  const m = at < 0 ? null : /Content-Security-Policy "([^"]*)"/.exec(cf.slice(at));
  if (!m) throw new Error(`no Content-Security-Policy after ${marker} in ${caddyfile}`);
  return m[1].replace(/\{\$ZK_CONNECT_SRC:[^}]*\}/g, connect);
};
const siteCsp = cspAfter("\t?Content-Security-Policy"), pilotCsp = cspAfter("handle @zkpilot"), oldCsp = cspAfter("handle_path /private-old/*");
const pilot = join(siteDir, "zk-pilot"), old = join(siteDir, "zk-pilot-old");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".wasm": "application/wasm", ".zkey": "application/octet-stream", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".json": "application/json" };
const BASE = { "Strict-Transport-Security": "max-age=31536000", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin", "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()", "Cross-Origin-Opener-Policy": "same-origin" };
const file = (root, p) => { const f = normalize(join(root, p)); return f.startsWith(root + sep) && existsSync(f) && statSync(f).isFile() ? f : null; };
const send = (res, f, headers = {}) => {
  if (!f) { res.writeHead(404, BASE); return res.end(); }
  res.writeHead(200, { ...BASE, "content-type": MIME[extname(f)] ?? "application/octet-stream", ...headers });
  res.end(readFileSync(f));
};
function proxy(req, res, path, to) {
  const up = http.request({ host: "127.0.0.1", port: to, path, method: req.method, headers: { ...req.headers, "x-forwarded-for": "127.0.0.1" } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on("error", () => { res.writeHead(502); res.end(); });
  req.pipe(up);
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x"), p = decodeURIComponent(url.pathname);
  res.on("finish", () => { if (res.statusCode >= 400) console.log(res.statusCode, p); });
  if (p.startsWith("/social/")) return proxy(req, res, p.slice("/social".length) + url.search, 8791);
  if (p.startsWith("/zk-faucet/")) return proxy(req, res, p + url.search, 8792);
  if ((p === "/private" || p === "/private.html" || p.startsWith("/zk/")) && existsSync(join(pilot, "private.html"))) {
    return send(res, file(pilot, p === "/private" ? "private.html" : p), { "Content-Security-Policy": pilotCsp, "Cache-Control": "no-cache", "Cross-Origin-Resource-Policy": "same-origin", "Permissions-Policy": `${BASE["Permissions-Policy"]}, publickey-credentials-get=(self), publickey-credentials-create=(self)` });
  }
  if (p === "/private-old") { res.writeHead(308, { location: "/private-old/" }); return res.end(); }
  if (p.startsWith("/private-old/")) {
    const rest = p.slice("/private-old".length);
    return send(res, file(old, rest === "/" ? "private.html" : rest), { "Content-Security-Policy": oldCsp, "Cache-Control": "no-cache" });
  }
  if (p.startsWith("/zk-pilot")) return send(res, null);
  if (p.startsWith("/assets/")) return send(res, file(pilot, p) ?? file(old, p), { "Content-Security-Policy": siteCsp, "Cache-Control": "public, max-age=31536000, immutable" });
  return send(res, file(join(siteDir, "srv"), p) ?? file(join(siteDir, "srv"), "index.html"), { "Content-Security-Policy": siteCsp, "Cache-Control": "no-cache" });
}).listen(Number(port), "127.0.0.1", () => console.log("static server (not Caddy) on", port));
