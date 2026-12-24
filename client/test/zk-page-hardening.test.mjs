// Passkey plan, stage 1: recovery code before the first open, and page hardening (SRI, own-origin scripts only, CSP).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { openGate } from "../dist/zk/page/opengate.js";
import { addSri } from "../dist/zk/page/sri.js";

test("a first open needs a passkey and a confirmed recovery code; existing wallet sign-in users keep opening", () => {
  assert.deepEqual(openGate({ passkeysOn: true, keyringKeys: false, firstOpen: true, envelopes: null }), { ok: false, reason: "set-up-first" });
  assert.deepEqual(openGate({ passkeysOn: true, keyringKeys: false, firstOpen: false, envelopes: null }), { ok: true });
  assert.deepEqual(openGate({ passkeysOn: false, keyringKeys: false, firstOpen: true, envelopes: null }), { ok: true });
});

test("keyring keys open only while the keyring read now still has a recovery code and another way in", () => {
  assert.deepEqual(openGate({ passkeysOn: true, keyringKeys: true, firstOpen: false, envelopes: null }), { ok: false, reason: "keyring-gone" });
  assert.deepEqual(openGate({ passkeysOn: true, keyringKeys: true, firstOpen: false, envelopes: [] }), { ok: false, reason: "keyring-weak" });
});

test("SRI: the page's own scripts and styles get sha384 integrity; icons and fonts are left alone", () => {
  const files = { "assets/a.js": Buffer.from("console.log(1)"), "assets/b.css": Buffer.from("body{}"), "assets/c.js": Buffer.from("x") };
  const html = '<link rel="icon" href="icon.svg"><link rel="stylesheet" href="./assets/b.css"><link rel="modulepreload" crossorigin href="/assets/c.js"><script type="module" crossorigin src="/assets/a.js"></script>';
  const out = addSri(html, (u) => files[u.replace(/^\.?\//, "")]);
  const sha = (b) => `sha384-${createHash("sha384").update(b).digest("base64")}`;
  assert.ok(out.includes(`integrity="${sha(files["assets/a.js"])}"`));
  assert.ok(out.includes(`integrity="${sha(files["assets/b.css"])}"`));
  assert.ok(out.includes(`integrity="${sha(files["assets/c.js"])}"`));
  assert.ok(out.includes('<link rel="icon" href="icon.svg">'));
  assert.equal((out.match(/crossorigin/g) ?? []).length, 3);
});

test("SRI: a script from another origin fails the build", () => {
  assert.throws(() => addSri('<script src="https://cdn.example.com/x.js"></script>', () => new Uint8Array()), /another origin/);
  assert.throws(() => addSri('<script src="//cdn.example.com/x.js"></script>', () => new Uint8Array()), /another origin/);
});

test("the pilot page's source loads no third-party script, and its CSP allows scripts from itself only", () => {
  const html = readFileSync(new URL("../app/private.html", import.meta.url), "utf8");
  for (const m of html.matchAll(/<(script|link)\b[^>]*\b(?:src|href)="([^"]+)"/gi)) assert.ok(!/^([a-z]+:)?\/\//i.test(m[2]), m[2]);
  const caddy = readFileSync(new URL("../../deploy/Caddyfile", import.meta.url), "utf8");
  const csp = /handle @zkpilot \{[\s\S]*?Content-Security-Policy "([^"]+)"/.exec(caddy)?.[1] ?? "";
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval';/);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  const scriptSrc = /script-src ([^;]+);/.exec(csp)?.[1].trim().split(/\s+/);
  assert.deepEqual(scriptSrc, ["'self'", "'wasm-unsafe-eval'"]);
});

test("passkeys are off unless the build names a passkey domain that covers the host, and devnet only", async () => {
  const { passkeyGate } = await import("../dist/zk/page/keyring.js");
  const on = { setting: "app.ringsideperps.com", hostname: "app.ringsideperps.com", cluster: "devnet", siteOk: true, configured: true };
  assert.deepEqual(passkeyGate(on), { on: true, rpId: "app.ringsideperps.com" });
  // The root domain is not the passkey domain: a build naming it has passkeys off, on the app's host too.
  assert.equal(passkeyGate({ ...on, setting: "ringsideperps.com" }).on, false, "a build naming the root domain");
  for (const hostname of ["ringsideperps.com", "www.ringsideperps.com", "app.ringsidperps.com"]) assert.equal(passkeyGate({ ...on, hostname }).on, false, hostname);
  for (const setting of [undefined, "", "  ", "off"]) assert.equal(passkeyGate({ ...on, setting }).on, false, `setting ${setting}`);
  assert.equal(passkeyGate({ ...on, hostname: "example.com" }).on, false);
  assert.equal(passkeyGate({ ...on, cluster: "mainnet" }).on, false);
  assert.equal(passkeyGate({ ...on, siteOk: false }).on, false, "nothing is asked of the wallet or a passkey on another host");
  assert.equal(passkeyGate({ ...on, configured: false }).on, false);
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.match(main, /passkeyGate\(\{ setting: \(import\.meta\.env\.VITE_ZK_PASSKEY_RP_ID[^}]*cluster: CLUSTER, siteOk: siteDomain\.ok, configured \}\)/);
  assert.ok(!main.includes("RINGSIDE_PASSKEY_RP_ID, location.hostname"), "no default that switches the card on");
});
