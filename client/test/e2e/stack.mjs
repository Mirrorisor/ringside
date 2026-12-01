// E2E stack: a REAL social server with the paper API (in-process, in-memory DB, scripted prices, no network) plus the vite-built
// paper-only app behind a tiny static server that proxies /social/* the way deploy/Caddyfile does. Needs `npx tsc --outDir dist` first.
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, sign } from "node:crypto";
import { createSocialServer } from "../../dist/social/server.js";
import { SocialStore } from "../../dist/social/store.js";
import { PaperStore } from "../../dist/paper/store.js";
import { PaperService } from "../../dist/paper/service.js";
import { createPaperHandler } from "../../dist/paper/routes.js";
import { PriceCache } from "../../dist/paper/prices.js";
import { HyperliquidPriceSource, WithHyperliquid, hlConfigFromEnv } from "../../dist/paper/hyperliquid.js";
import { LEGACY, fakeSource, b58, Q } from "../paper-harness.mjs";

const CLIENT = fileURLToPath(new URL("../..", import.meta.url));
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".map": "application/json" };

/** Builds the paper-only app (VITE_PAPER_ONLY=1) into a fresh temp dir. Never touches client/dist-app. */
export function buildPaperApp() {
  const out = mkdtempSync(join(tmpdir(), "ringside-e2e-app-"));
  execFileSync(process.execPath, [join(CLIENT, "node_modules/vite/bin/vite.js"), "build", "--outDir", out, "--emptyOutDir"], { cwd: CLIENT, env: { ...process.env, VITE_PAPER_ONLY: "1" }, stdio: "pipe" });
  return { dir: out, cleanup: () => rmSync(out, { recursive: true, force: true }) };
}

export function newWallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const wallet = b58(publicKey.export({ format: "der", type: "spki" }).subarray(-32));
  return { wallet, sign: (bytes) => sign(null, Buffer.from(bytes), privateKey) };
}

/** Hyperliquid fixture of the documented metaAndAssetCtxs shape. */
const hlDoc = (entries) => [{ universe: entries.map((e) => ({ name: e.name, szDecimals: 3, maxLeverage: e.lev })) },
  entries.map((e) => ({ funding: "0.0000125", openInterest: e.oi, prevDayPx: e.mark, dayNtlVlm: "2000000000", premium: "0", oraclePx: e.mark, markPx: e.mark, midPx: e.mark, impactPxs: [e.mark, e.mark], dayBaseVlm: "1" }))];

/**
 * @param app {dir} the built app
 * @param o {config} PaperConfig overrides
 * Returns { url, hl: {set(name, mark)}, fake, crank(n, ms), close() }.
 */
export async function startStack(app, o = {}) {
  // Sessions are checked against the real clock, so the fake clock starts 15 minutes in the past: the warm-up and later cranks never put a token's issue time in the future.
  let t = Date.now() - 900_000;
  const now = () => t;
  const store = new SocialStore(":memory:");
  const fake = fakeSource(now);
  // A Ringside-style launch, and an external PumpSwap pool market (priced in SOL like a launch, tagged "external").
  const mints = { ringside: newWallet().wallet, external: newWallet().wallet }, pool = newWallet().wallet; // valid base58 addresses
  fake.add(mints.ringside, { symbol: "RING", name: "Ringside Cat" });
  fake.add(mints.external, { symbol: "POOLY", name: "Pool Frog", creator: "", external: { venue: "pumpswap", pool, decimals: 6 } });
  const hlState = { BTC: "65000.0", ETH: "3200.5", fail: false };
  const fetchJson = async () => { if (hlState.fail) throw new Error("hl down"); return hlDoc([{ name: "BTC", lev: 40, mark: hlState.BTC, oi: "100000000" }, { name: "ETH", lev: 25, mark: hlState.ETH, oi: "800000" }]); };
  const hl = new HyperliquidPriceSource({ cfg: hlConfigFromEnv({}), fetchJson, nowMs: now });
  const cache = new PriceCache(new WithHyperliquid(fake.source, hl), { nowMs: now, ttlMs: 4_000, maxStaleMs: 30_000, fullRefreshMs: 1 });
  const svc = new PaperService({ store: new PaperStore(store), cache, now, network: "devnet", config: { ...LEGACY, leaderboardMinTrades: 2, ...o.config } });
  await cache.refresh([]);

  // static server + /social/* proxy, filled in below (the social server needs the page's host as its sign-in domain)
  let social;
  const web = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname.startsWith("/social/")) {
      const p = http.request({ host: "127.0.0.1", port: social.address().port, method: req.method, path: u.pathname.slice("/social".length) + u.search, headers: { ...req.headers, host: `127.0.0.1:${social.address().port}` } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
      p.on("error", () => { res.writeHead(502); res.end(); });
      req.pipe(p); return;
    }
    let file = normalize(join(app.dir, decodeURIComponent(u.pathname)));
    if (!file.startsWith(app.dir + sep) && file !== app.dir) { res.writeHead(403); res.end(); return; }
    if (!existsSync(file) || !statSync(file).isFile()) file = join(app.dir, "index.html"); // try_files {path} /index.html
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
    res.end(readFileSync(file));
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  const host = `127.0.0.1:${web.address().port}`;
  social = createSocialServer({ store, secret: "s".repeat(40), domain: host, now, ipRateLimit: false, authRateLimit: false, userRateLimit: false, paperWriteRateLimit: false, corsOrigins: [`http://${host}`], paper: createPaperHandler(svc) });
  await new Promise((r) => social.listen(0, "127.0.0.1", r));

  const crank = async (n = 1, ms = 5_000) => { for (let i = 0; i < n; i++) { t += ms; fake.slot += BigInt(Math.round(ms / 400)); await svc.crank(); } };
  await crank(63); // Hyperliquid's TWAP needs ~5 minutes of samples before a market is tradable
  return {
    url: `http://${host}/`, host, svc, fake, crank, now,
    hl: { set: (name, mark) => { hlState[name] = mark; } },
    mints,
    async close() { web.closeAllConnections(); web.close(); social.closeAllConnections(); social.close(); store.close(); },
  };
}
