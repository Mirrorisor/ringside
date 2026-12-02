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
import { createGrowth } from "../../dist/growth/routes.js";
import { createPaperHandler } from "../../dist/paper/routes.js";
import { PriceCache } from "../../dist/paper/prices.js";
import { TokenInfoService } from "../../dist/paper/tokeninfo.js";
import { HyperliquidPriceSource, WithHyperliquid, hlConfigFromEnv } from "../../dist/paper/hyperliquid.js";
import { LEGACY, fakeSource, b58, Q } from "../paper-harness.mjs";
import { CompositePriceSource } from "../../dist/paper/external.js";
import { MarketResolver } from "../../dist/paper/resolve.js";
import { world, key, gecko, SOL } from "../external-harness.mjs";

const CLIENT = fileURLToPath(new URL("../..", import.meta.url));
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".map": "application/json" };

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

/** A fake of TradingView's Advanced Charts (the real library is proprietary and never used in tests): records the widget options, then calls the datafeed the way the library does. */
const PRO_STUB = `(() => {
  const st = (window.__tvStub = { constructed: 0, removed: 0, options: null, ready: null, info: null, bars: null, meta: null, ticks: [], error: null, subscribed: 0 });
  window.TradingView = { widget: function (opts) {
    st.constructed++;
    st.options = { symbol: opts.symbol, interval: opts.interval, library_path: opts.library_path, theme: opts.theme, locale: opts.locale, timezone: opts.timezone, disabled_features: opts.disabled_features, container: !!opts.container, datafeed: Object.keys(opts.datafeed).sort() };
    const div = document.createElement("div"); div.id = "tv-stub"; div.textContent = "stub advanced chart"; opts.container.appendChild(div);
    const df = opts.datafeed;
    df.onReady((cfg) => { st.ready = cfg; df.resolveSymbol(opts.symbol, (info) => { st.info = info; const to = Math.floor(Date.now() / 1000);
      df.getBars(info, "1", { from: to - 86400, to: to + 600, countBack: 2000, firstDataRequest: true }, (bars, meta) => { st.bars = bars; st.meta = meta; df.subscribeBars(info, "1", (b) => st.ticks.push(b), "stub-guid", () => {}); st.subscribed++; }, (e) => { st.error = String(e); });
    }, (e) => { st.error = String(e); }); });
    this.remove = () => { st.removed++; div.remove(); df.unsubscribeBars("stub-guid"); };
  } };
})();
`;

/** Hyperliquid fixture of the documented metaAndAssetCtxs shape. */
const hlDoc = (entries) => [{ universe: entries.map((e) => ({ name: e.name, szDecimals: 3, maxLeverage: e.lev })) },
  entries.map((e) => ({ funding: "0.0000125", openInterest: e.oi, prevDayPx: e.mark, dayNtlVlm: "2000000000", premium: "0", oraclePx: e.mark, markPx: e.mark, midPx: e.mark, impactPxs: [e.mark, e.mark], dayBaseVlm: "1" }))];

/**
 * @param app {dir} the built app
 * @param o {config} PaperConfig overrides; o.proStub: serve the fake Advanced Charts library at /charting_library/charting_library.standalone.js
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
  // Token info fixtures (GeckoTerminal's JSON:API shape): RING has a logo, a long description and every link; POOLY has none of them.
  const gt = (mint, isInfo) => {
    const a = mint === mints.ringside
      ? { address: mint, name: "Ringside Cat", symbol: "RING", image_url: "https://img.ringside.test/ring.png", description: "Ringside Cat is the mascot of the Ringside launchpad: a scrappy tabby who never skips a round. Holders get bragging rights, a seat ringside and absolutely no promises. Fully community driven, fair launched on a bonding curve, no team allocation.", websites: ["https://cat.ringside.test/"], twitter_handle: "ringsidecat", telegram_handle: "ringsidecat_chat", discord_url: "https://discord.gg/ringside", gt_score: 70 }
      : { address: mint, name: "Pool Frog", symbol: "POOLY", image_url: null, description: "A frog that lives in a PumpSwap pool.", websites: [], twitter_handle: null, telegram_handle: null, discord_url: null, gt_score: 40 };
    return isInfo ? { data: { id: `solana_${mint}`, type: "token", attributes: a } }
      : { data: { id: `solana_${mint}`, type: "token", attributes: { address: mint, fdv_usd: mint === mints.ringside ? "4200000" : "880000", market_cap_usd: mint === mints.ringside ? "3900000" : null, volume_usd: { h24: mint === mints.ringside ? "310500" : "52000" }, total_supply: "1000000000", price_usd: "0.0042" } } };
  };
  const tokenInfo = new TokenInfoService({ fetchJson: async (url) => { const rest = url.split("/tokens/")[1]; return gt(rest.replace("/info", ""), rest.endsWith("/info")); }, sleep: async () => {}, nowMs: now, gapMs: 0 });
  // Hyperliquid candle backfill fixture: a gentle random walk that ends at the current mark, so majors have a full 24 h and 7 d chart at once.
  const walk = (coin, interval, start, end) => {
    const step = interval === "1m" ? 60_000 : 900_000, base = coin === "BTC" ? 65_000 : 3_200, out = [];
    let seed = coin.charCodeAt(0) * 7 + (interval === "1m" ? 1 : 3);
    const n = Math.floor((end - start) / step);
    for (let i = 0; i < n; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const wave = Math.sin((i / n) * 6.5) * 0.03 + Math.sin((i / n) * 21) * 0.008 + ((seed % 1000) / 1000 - 0.5) * 0.004, c = base * (1 + wave * (interval === "1m" ? 0.5 : 1));
      out.push({ t: Math.ceil(start / step) * step + i * step, T: 0, s: coin, i: interval, o: String(c.toFixed(2)), h: String((c * 1.001).toFixed(2)), l: String((c * 0.999).toFixed(2)), c: String(c.toFixed(2)), v: "1", n: 1 });
    }
    return out;
  };
  const hlPost = async (_u, body) => { const { req } = JSON.parse(body); return walk(req.coin, req.interval, req.startTime, req.endTime); };
  // o.resolve: "search any coin" runs for real (MarketResolver + ExternalPriceSource) over a fake RPC world and a fake GeckoTerminal; `addCoin` puts a coin there.
  const pstore = new PaperStore(store);
  let ext, resolver, w, fakeGt;
  if (o.resolve) {
    w = world(t); Object.defineProperty(w, "now", { get: () => t, set: (v) => { t = v; }, configurable: true }); // one fake clock for the whole stack
    ext = w.source({ nowMs: now, exposure: () => [...pstore.exposedMints(), ...pstore.openOrderMints(), ...pstore.triggerMints()] });
    fakeGt = { calls: [], routes: new Map() };
    fakeGt.fetchJson = async (u) => { fakeGt.calls.push(u); const r = fakeGt.routes.get(u.slice("https://api.geckoterminal.com/api/v2/networks/solana/".length)); if (r === undefined) throw new Error("GeckoTerminal answered 404"); return r; };
    resolver = new MarketResolver({ ext, fetchJson: fakeGt.fetchJson, nowMs: now, sleep: async () => {}, ...(o.resolve === true ? {} : o.resolve) });
  }
  const cache = new PriceCache(new WithHyperliquid(ext ? new CompositePriceSource(fake.source, ext) : fake.source, hl), { nowMs: now, ttlMs: 4_000, maxStaleMs: 30_000, fullRefreshMs: 1 });
  const svc = new PaperService({ store: pstore, cache, now, network: "devnet", tokenInfo, resolver, onTrade: ext ? (m) => ext.touch(m) : undefined, hlBackfill: { apiUrl: "https://hl.test/info", post: hlPost, sleep: async () => {}, gapMs: 0 }, config: { ...LEGACY, leaderboardMinTrades: 2, ...o.config } });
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
    if (u.pathname.startsWith("/charting_library/")) { // like Caddy: the library's files if they are there, else a plain 404 (never the app's index.html)
      if (o.proStub && u.pathname === "/charting_library/charting_library.standalone.js") { res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" }); res.end(req.method === "HEAD" ? undefined : PRO_STUB); } else { res.writeHead(404); res.end(); }
      return;
    }
    let file = normalize(join(app.dir, decodeURIComponent(u.pathname)));
    if (!file.startsWith(app.dir + sep) && file !== app.dir) { res.writeHead(403); res.end(); return; }
    if (!existsSync(file) || !statSync(file).isFile()) file = join(app.dir, "index.html"); // try_files {path} /index.html
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
    res.end(readFileSync(file));
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  const host = `127.0.0.1:${web.address().port}`;
  // Growth (invites, daily challenge) runs on the real clock: sessions and first_seen use it too. o.adminWallets feeds PAPER_ADMIN_WALLETS.
  const growth = createGrowth({ store, secret: "s".repeat(40), domain: host, tz: o.tz, adminWallets: o.adminWallets ?? [] });
  social = createSocialServer({ store, growth, secret: "s".repeat(40), domain: host, now, ipRateLimit: false, authRateLimit: false, userRateLimit: false, paperWriteRateLimit: false, corsOrigins: [`http://${host}`], paper: createPaperHandler(svc) });
  await new Promise((r) => social.listen(0, "127.0.0.1", r));

  const crank = async (n = 1, ms = 5_000) => { for (let i = 0; i < n; i++) { t += ms; fake.slot += BigInt(Math.round(ms / 400)); await svc.crank(); } };
  await svc.crank(); svc.markets({}); await tokenInfo.idle();
  await crank(63); await svc.backfillIdle(); // Hyperliquid's TWAP needs ~5 minutes of samples before a market is tradable
  return {
    url: `http://${host}/`, host, svc, store, growth, ps: new PaperStore(store), fake, crank, now, tokenInfo,
    hl: { set: (name, mark) => { hlState[name] = mark; } },
    mints, ext, gt: fakeGt, world: w,
    /** A real-looking coin for the search: a Raydium CP-Swap pool with `sol` SOL on the fake chain, listed by the fake GeckoTerminal as "<symbol> / SOL". */
    addCoin({ symbol, sol = 900n }) {
      const p = w.cp(sol * SOL, 10n ** 12n, 6);
      fakeGt.routes.set(`tokens/${p.mint}/pools?page=1`, gecko("raydium", [{ pool: p.pool, mint: p.mint, name: `${symbol} / SOL`, liq: "1000000", dex: "raydium" }]));
      return { mint: p.mint, pool: p.pool, symbol };
    },
    async close() { web.closeAllConnections(); web.close(); social.closeAllConnections(); social.close(); store.close(); },
  };
}
