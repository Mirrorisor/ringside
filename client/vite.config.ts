import { defineConfig, loadEnv, type Plugin } from "vite";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Helius key stays on this machine: the dev server adds it to proxied requests,
// so the browser only ever talks to /helius on this page's own address.
const keyFile = process.env.HELIUS_KEY_FILE ?? "/mnt/c/Users/glyde/Documents/helius-key.txt";
const heliusKey = existsSync(keyFile)
  ? (() => { const t = readFileSync(keyFile, "utf8").replace(/^\uFEFF/, "").trim(); return /api-key=([A-Za-z0-9-]+)/.exec(t)?.[1] ?? t; })()
  : "";
const withKey = (path: string) => {
  const p = path.replace(/^\/helius/, "") || "/";
  return p + (p.includes("?") ? "&" : "?") + `api-key=${heliusKey}`;
};

// VITE_PAPER_ONLY=1 builds the paper-only app: index.html loads app/paperonly.ts (paper perps, wallet-signature sign-in, no
// launch / spot / real perps / transaction code) instead of app/main.ts, so none of that code is in the bundle.
const paperOnlyEntry = (): Plugin => ({
  name: "ringside-paper-only-entry",
  transformIndexHtml: {
    order: "pre",
    handler(html) {
      const on = /^(1|true|yes|on)$/i.test((process.env.VITE_PAPER_ONLY ?? loadEnv(process.env.NODE_ENV ?? "production", process.cwd(), "VITE_").VITE_PAPER_ONLY ?? "").trim());
      return on ? html.replace('src="./main.ts"', 'src="./paperonly.ts"') : html;
    },
  },
});

// @arcium-hq/client (private market order encryption) imports Node's `crypto` and `fs` at top level and Anchor's default
// export (absent in Anchor's browser build). Only for that package, point those at small browser shims (app/private/shims);
// every other module keeps Vite's default handling.
const ARCIUM_IMPORTER = /[\\/]@arcium-hq[\\/]client[\\/]/;
const ARCIUM_SHIMS: Record<string, string> = { crypto: "crypto", fs: "fs", "@anchor-lang/core": "anchor" };
const arciumShim = (id: string) => (ARCIUM_SHIMS[id] ? fileURLToPath(new URL(`./app/private/shims/${ARCIUM_SHIMS[id]}.ts`, import.meta.url)) : null);
const arciumBrowserShims = (): Plugin => ({
  name: "ringside-arcium-browser-shims",
  enforce: "pre",
  resolveId(id, importer) { return importer && ARCIUM_IMPORTER.test(importer) ? arciumShim(id) : null; },
});
// Same redirect for the dev server's esbuild dependency pre-bundling.
const arciumEsbuildShims = {
  name: "ringside-arcium-browser-shims",
  setup(build: { onResolve: (o: { filter: RegExp }, cb: (a: { path: string; importer: string }) => { path: string } | undefined) => void }) {
    build.onResolve({ filter: /^(crypto|fs|@anchor-lang\/core)$/ }, (a) => { const p = ARCIUM_IMPORTER.test(a.importer) ? arciumShim(a.path) : null; return p ? { path: p } : undefined; });
  },
};
// The private market screen (app/private.html) is devnet/localnet work in progress: it is built only when VITE_PRIVATE_MARKET=1,
// so the production paper-only build never contains it. The dev server serves it at /private.html regardless.
const privateMarketBuilt = /^(1|true|yes|on)$/i.test((process.env.VITE_PRIVATE_MARKET ?? "").trim());

export default defineConfig({
  plugins: [paperOnlyEntry(), arciumBrowserShims()],
  root: "app",
  // WALLET_DEPS: a separate npm install (dir holding node_modules/) used when @solana-mobile/wallet-standard-mobile or lightweight-charts is not in client/node_modules.
  resolve: { preserveSymlinks: true, alias: process.env.WALLET_DEPS ? {
    "@solana-mobile/wallet-standard-mobile": `${process.env.WALLET_DEPS}/node_modules/@solana-mobile/wallet-standard-mobile/lib/esm/index.browser.js`,
    "lightweight-charts": `${process.env.WALLET_DEPS}/node_modules/lightweight-charts/dist/lightweight-charts.production.mjs`,
  } : {} },
  server: {
    // app/ is linked to the Windows Documents copy; poll so edits there reload the page.
    watch: { usePolling: true, interval: 1000 },
    port: 5173, host: true, strictPort: true, fs: { allow: ["..", "../.."] },
    // Same-origin routes to the local services, so the browser only ever talks to this page's address.
    proxy: {
      "/relayer": { target: "http://127.0.0.1:8787", rewrite: (p) => p.replace(/^\/relayer/, "") },
      "/faucet": { target: "http://127.0.0.1:8788", rewrite: (p) => p.replace(/^\/faucet/, "") },
      "/indexer": { target: "http://127.0.0.1:8790", rewrite: (p) => p.replace(/^\/indexer/, "") },
      // The app's own modules live in app/social/*.ts, which the dev server also serves under /social/: only
      // API paths go to the backend, never source files (otherwise the app's code is proxied and 401s).
      "^/social/(?![\\w./-]+\\.(?:ts|js|mjs|map|json)(?:\\?|$))": { target: "http://127.0.0.1:8791", rewrite: (p) => p.replace(/^\/social/, "") },
      "/sponsor": { target: "http://127.0.0.1:8792", rewrite: (p) => p.replace(/^\/sponsor/, "") },
      "/copy": { target: "http://127.0.0.1:8793", rewrite: (p) => p.replace(/^\/copy/, "") },
      "/helius": { target: "https://devnet.helius-rpc.com", changeOrigin: true, secure: true, ws: true, rewrite: withKey },
    },
  },
  define: { "process.env": {}, global: "globalThis" },
  build: { outDir: "../dist-app", emptyOutDir: true, target: "es2022", ...(privateMarketBuilt ? { rollupOptions: { input: { main: fileURLToPath(new URL("./app/index.html", import.meta.url)), private: fileURLToPath(new URL("./app/private.html", import.meta.url)) } } } : {}) },
  optimizeDeps: { esbuildOptions: { target: "es2022", plugins: [arciumEsbuildShims] } },
});
