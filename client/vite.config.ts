import { defineConfig, loadEnv, type Plugin } from "vite";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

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
const paperOnlyOn = () => /^(1|true|yes|on)$/i.test((process.env.VITE_PAPER_ONLY ?? loadEnv(process.env.NODE_ENV ?? "production", process.cwd(), "VITE_").VITE_PAPER_ONLY ?? "").trim());
const paperOnlyEntry = (): Plugin => ({
  name: "ringside-paper-only-entry",
  transformIndexHtml: {
    order: "pre",
    handler(html) {
      return paperOnlyOn() ? html.replace('src="./main.ts"', 'src="./paperonly.ts"') : html;
    },
  },
});

// The private-positions pilot page (app/private.html) is a second entry. A VITE_PAPER_ONLY build leaves it out entirely, so none of the zk
// code (proving, keys, memo, program builders) is in that bundle, and the copied proving files (public/zk) are removed from its output.
let outDir = "";
const pilotEntry = (): Plugin => ({
  name: "ringside-private-pilot-entry",
  apply: "build",
  configResolved(c) { outDir = resolve(c.root, c.build.outDir); },
  closeBundle() { if (paperOnlyOn() && outDir) rmSync(resolve(outDir, "zk"), { recursive: true, force: true }); },
});
const inputs = (): Record<string, string> => ({ main: resolve(__dirname, "app/index.html"), ...(paperOnlyOn() ? {} : { private: resolve(__dirname, "app/private.html") }) });

export default defineConfig({
  plugins: [paperOnlyEntry(), pilotEntry()],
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
  build: { outDir: "../dist-app", emptyOutDir: true, target: "es2022", rollupOptions: { input: inputs() } },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
