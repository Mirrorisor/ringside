// Deploy files for the ZK pilot: static checks that pin the fix-wave decisions (no network, no docker).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

test("C1: ZK settings are never in deploy/.env; zk.env is for the zk profile and zk-social.env is the explicit social switch", () => {
  const envExample = read("deploy/.env.example");
  assert.ok(!/^\s*#?\s*ZK_[A-Z_]+=/m.test(envExample), ".env.example must not carry ZK_* settings");
  const compose = read("deploy/docker-compose.yml");
  const social = compose.slice(compose.indexOf("  social:"), compose.indexOf("  caddy:"));
  assert.ok(/path: zk-social\.env\s+required: false/.test(social), "social reads zk-social.env only if it exists");
  assert.ok(!/zk\.env/.test(social.replace(/zk-social\.env/g, "")), "social does not read zk.env");
  const keeper = compose.slice(compose.indexOf("  zk-keeper:"), compose.indexOf("volumes:\n  ringside-data"));
  assert.ok(/path: zk\.env\s+required: false/.test(keeper));
  assert.ok(!/\$\{ZK_/.test(keeper.replace(/\$\$\{ZK_/g, "")), "the keeper takes ZK_* from zk.env, not from compose interpolation of .env");
  assert.match(read(".gitignore"), /^deploy\/zk\.env$/m);
  assert.match(read(".gitignore"), /^deploy\/zk-social\.env$/m);
  const docs = read("docs/zk-devnet.md");
  assert.match(docs, /Never add ZK settings to `deploy\/\.env`/);
});

test("C1: the social image carries the IDL", () => {
  const d = read("deploy/Dockerfile");
  const social = d.slice(d.indexOf("AS social"), d.indexOf("AS zk-keeper"));
  assert.match(social, /COPY --from=build \/repo\/target\/idl\/ringside_zk_perps\.json \/target\/idl\/ringside_zk_perps\.json/);
});

test("M6, M7: the pilot CSP has no localhost origins, and /zk-pilot/* is not served by its raw path", () => {
  const c = read("deploy/Caddyfile");
  const csp = c.split("\n").find((l) => l.includes("header >Content-Security-Policy"));
  assert.ok(csp && !/localhost/.test(csp), csp);
  assert.match(c, /handle \/zk-pilot\/\* \{\s*respond 404\s*\}/);
  assert.ok(c.indexOf("handle /zk-pilot/*") < c.indexOf("try_files {path} /zk-pilot{path}"), "the 404 comes before the catch-all handler");
});

test("M9, M11, M8, M10: runbook fixes and known limitations", () => {
  const d = read("docs/zk-devnet.md");
  assert.ok(!/--bootstrap-recipient[^\n]*\.\.\./.test(d), "no invented flag in the instructions");
  assert.match(d, /solana program close "\$ID" --recipient ~\/zk-devnet\/deploy-wallet\.json --keypair ~\/zk-devnet\/deploy-wallet\.json --url devnet/);
  assert.ok(!/^solana config set/m.test(d), "no global CLI config change");
  assert.match(d, /inlined into the built files/);
  assert.match(d, /market 1 already exists and is not yours/);
  assert.match(d, /shares the app's origin/);
  assert.match(d, /sign-in message is static/);
  assert.match(d, /fresh wallet/);
});
