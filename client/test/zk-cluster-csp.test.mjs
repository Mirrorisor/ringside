import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveCluster } from "../dist/zk/page/cluster.js";

test("CR-14: /private cluster is a build-time setting that defaults to devnet", () => {
  assert.deepEqual(resolveCluster(undefined), { cluster: "devnet", chain: "solana:devnet", ok: true });
  assert.deepEqual(resolveCluster(""), { cluster: "devnet", chain: "solana:devnet", ok: true });
  assert.deepEqual(resolveCluster(" Devnet "), { cluster: "devnet", chain: "solana:devnet", ok: true });
  assert.deepEqual(resolveCluster("mainnet"), { cluster: "mainnet", chain: "solana:mainnet", ok: true });
  assert.equal(resolveCluster("testnet").ok, false);
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.ok(!/const CLUSTER = "devnet"/.test(main), "no hardcoded cluster");
  assert.match(main, /resolveCluster\(import\.meta\.env\.VITE_ZK_CLUSTER/);
  assert.ok(!/params\.get\("(cluster|network)"\)/.test(main), "the cluster is not taken from the URL");
});

test("CR-14: the /private CSP allows images from its own origin only", () => {
  const c = readFileSync(new URL("../../deploy/Caddyfile", import.meta.url), "utf8");
  const csp = c.split("\n").find((l) => l.includes("header >Content-Security-Policy"));
  assert.ok(csp);
  const img = /img-src ([^;]*);/.exec(csp)[1].trim();
  assert.equal(img, "'self'");
  // The page loads no remote, data: or blob: images.
  for (const f of ["../app/private.html", "../app/private/main.ts", "../app/private/view.ts"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.ok(!/<img|createObjectURL|toDataURL|data:image/.test(src), f);
  }
});
