import { defineConfig, loadEnv, type Plugin } from "vite";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { addSri } from "./src/zk/page/sri";
import { provingHashes } from "./scripts/zk-proving-hashes.mjs";
import { provingProblems } from "./scripts/zk-proving-check.mjs";
import { idlProblem } from "./src/zk/proofid";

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

// The private-positions pilot page (app/private.html) is a second entry, built ONLY when VITE_ZK_PILOT is on. Without it (the default, and
// every production build today) private.html is not an entry and the copied proving files (public/zk) are removed from the output, so none of
// the zk code (proving, keys, memo, program builders) is in the bundle. VITE_PAPER_ONLY alone never includes it either; the devnet pilot
// build is VITE_PAPER_ONLY=1 VITE_ZK_PILOT=1 (docs/zk-devnet.md). The dev server serves private.html regardless.
const flagOn = (name: string) => /^(1|true|yes|on)$/i.test((process.env[name] ?? loadEnv(process.env.NODE_ENV ?? "production", process.cwd(), "VITE_")[name] ?? "").trim());
const pilotOn = () => flagOn("VITE_ZK_PILOT");
// Tool pages (a bench, not part of the app): each is built ONLY with its own flag, ALONE and into its own folder, so no app or pilot build
// can hold one. The bench (app/bench.html, docs/zk-proving-bench.md) proves test inputs with the pilot page's proving code.
const TOOL_PAGES = {
  bench: { flag: "VITE_ZK_BENCH", html: "app/bench.html", outDir: "../dist-bench", base: "/" },
  // Real-device passkey and wallet checks (docs/superpowers/specs/2026-12-14-passkey-spike.md), served under its own path (deploy/Caddyfile).
  "passkey-spike": { flag: "VITE_PASSKEY_SPIKE", html: "app/passkey-spike.html", outDir: "../dist-spike", base: "/passkey-spike/" },
};
function toolPage() {
  const on = Object.entries(TOOL_PAGES).filter(([, t]) => flagOn(t.flag));
  if (!on.length) return null;
  if (on.length > 1 || pilotOn()) throw new Error(`${on.map(([, t]) => t.flag).join(", ")}: a tool page is built alone, without another tool page or VITE_ZK_PILOT`);
  return { name: on[0][0], ...on[0][1] };
}
const benchOn = () => toolPage()?.name === "bench";
const spikeOn = () => toolPage()?.name === "passkey-spike";
const provingOn = () => pilotOn() || benchOn();
// The pilot page's Pyth fill, from the shell or client/.env*. This one reading sets the page's constant and, without the proxy, stubs the SDK.
const hermesProxyOn = () => (process.env.VITE_ZK_HERMES_PROXY ?? loadEnv(process.env.NODE_ENV ?? "production", process.cwd(), "VITE_").VITE_ZK_HERMES_PROXY) === "1";
let outDir = "";
const pilotEntry = (): Plugin => ({
  name: "ringside-private-pilot-entry",
  apply: "build",
  configResolved(c) { outDir = resolve(c.root, c.build.outDir); },
  closeBundle() {
    if (!provingOn() && outDir) rmSync(resolve(outDir, "zk"), { recursive: true, force: true });
    // A tool build copies nothing from app/public (copyPublicDir below); the bench needs only the six proving files.
    if (benchOn() && outDir) {
      const from = resolve(__dirname, "app/public/zk");
      mkdirSync(resolve(outDir, "zk"), { recursive: true });
      for (const name of Object.keys(provingHashes(from))) copyFileSync(resolve(from, name), resolve(outDir, "zk", name));
    }
    // The passkey spike is served under its own path and its script carries integrity, as the pilot page's does.
    const spike = resolve(outDir, "passkey-spike.html");
    if (spikeOn() && outDir && existsSync(spike)) writeFileSync(spike, addSri(readFileSync(spike, "utf8"), (u) => readFileSync(resolve(outDir, u.replace(/^\/passkey-spike\//, "")))));
    // Page hardening (passkey plan): the pilot page's own scripts and styles carry subresource integrity; another origin's script fails the build.
    const page = resolve(outDir, "private.html");
    if (pilotOn() && outDir && existsSync(page)) writeFileSync(page, addSri(readFileSync(page, "utf8"), (u) => readFileSync(resolve(outDir, u.replace(/^\.?\//, "")))));
  },
  // A pilot page without its proving files can never prove, and tells each user to reload: fail the build. CI builds the entry without keys.
  // Nor one whose files are not those of zk/spec/vkeys: the program would refuse every proof. VITE_ZK_ALLOW_NO_PROVING excuses neither a wrong file.
  async buildStart() {
    if (!provingOn()) return;
    // The page tells positions apart by the IDL's proof version and key fingerprint, so they must be the program's (vk.rs).
    const read = (f: string) => readFileSync(resolve(__dirname, "..", f), "utf8");
    const stale = idlProblem(JSON.parse(read("target/idl/ringside_zk_perps.json")), read("programs/ringside_zk_perps/src/vk.rs"));
    if (stale) this.error(stale);
    const dir = resolve(__dirname, "app/public/zk");
    const wrong = await provingProblems(dir, { specDir: resolve(__dirname, "../zk/spec"), requireAll: false });
    if (wrong.length) this.error(`wrong proving files (run \`npm run zk:artifacts\` after the keys are set up):\n  ${wrong.join("\n  ")}`);
    if (Object.keys(provingHashes(dir)).length === 6) return;
    const why = "pilot or bench build without the six proving files (run `npm run zk:artifacts`, then build again)";
    if (!flagOn("VITE_ZK_ALLOW_NO_PROVING")) this.error(`${why}; VITE_ZK_ALLOW_NO_PROVING=1 builds it anyway`);
    this.warn(`${why}: the page will refuse to prove`);
  },
});
const inputs = (): Record<string, string> => {
  const tool = toolPage();
  if (tool) return { [tool.name]: resolve(__dirname, tool.html) };
  return { main: resolve(__dirname, "app/index.html"), ...(pilotOn() ? { private: resolve(__dirname, "app/private.html") } : {}) };
};

export default defineConfig({
  plugins: [paperOnlyEntry(), pilotEntry()],
  root: "app",
  base: toolPage()?.base ?? "/",
  // WALLET_DEPS: a separate npm install (dir holding node_modules/) used when @solana-mobile/wallet-standard-mobile or lightweight-charts is not in client/node_modules.
  resolve: { preserveSymlinks: true, alias: {
    ...(hermesProxyOn() ? {} : { "@pythnetwork/pyth-solana-receiver": resolve(__dirname, "src/zk/page/pyth-off.ts") }),
    ...(process.env.WALLET_DEPS ? {
      "@solana-mobile/wallet-standard-mobile": `${process.env.WALLET_DEPS}/node_modules/@solana-mobile/wallet-standard-mobile/lib/esm/index.browser.js`,
      "lightweight-charts": `${process.env.WALLET_DEPS}/node_modules/lightweight-charts/dist/lightweight-charts.production.mjs`,
    } : {}),
  } },
  server: {
    // app/ is linked to the Windows Documents copy; poll so edits there reload the page.
    watch: { usePolling: true, interval: 1000 },
    port: 5173, host: true, strictPort: true, fs: { allow: ["..", "../.."] },
    // Same-origin routes to the local services, so the browser only ever talks to this page's address. None for a tool page: it calls
    // nothing, and its preview is opened from a phone, so the network must reach only the page (the Helius route adds this machine's key).
    proxy: toolPage() ? {} : {
      "/relayer": { target: "http://127.0.0.1:8787", rewrite: (p) => p.replace(/^\/relayer/, "") },
      "/faucet": { target: "http://127.0.0.1:8788", rewrite: (p) => p.replace(/^\/faucet/, "") },
      "/indexer": { target: "http://127.0.0.1:8790", rewrite: (p) => p.replace(/^\/indexer/, "") },
      // The app's own modules live in app/social/*.ts, which the dev server also serves under /social/: only
      // API paths go to the backend, never source files (otherwise the app's code is proxied and 401s).
      "^/social/(?![\\w./-]+\\.(?:ts|js|mjs|map|json)(?:\\?|$))": { target: "http://127.0.0.1:8791", rewrite: (p) => p.replace(/^\/social/, "") },
      "/sponsor": { target: "http://127.0.0.1:8792", rewrite: (p) => p.replace(/^\/sponsor/, "") },
      "^/hermes/": { target: "http://127.0.0.1:8794" },
      "/copy": { target: "http://127.0.0.1:8793", rewrite: (p) => p.replace(/^\/copy/, "") },
      "/helius": { target: "https://devnet.helius-rpc.com", changeOrigin: true, secure: true, ws: true, rewrite: withKey },
    },
  },
  // vite preview forwards server.proxy unless it has its own.
  preview: toolPage() ? { proxy: {} } : undefined,
  define: {
    "process.env": {}, global: "globalThis",
    // The pilot page refuses proving files other than the ones present here at build time (run `npm run zk:artifacts` first).
    __ZK_PROVING_HASHES__: JSON.stringify(provingOn() ? provingHashes(resolve(__dirname, "app/public/zk")) : {}),
    __ZK_PYTH_FILLS__: JSON.stringify(hermesProxyOn()),
  },
  build: { outDir: toolPage()?.outDir ?? "../dist-app", copyPublicDir: !toolPage(), emptyOutDir: true, target: "es2022", rollupOptions: { input: inputs() } },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
