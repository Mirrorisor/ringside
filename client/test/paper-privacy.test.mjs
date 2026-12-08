// Paper-app privacy: pseudonyms, key handling, config defaults. See docs/privacy.md. Run: npx tsc --outDir dist && node --test test/paper-privacy.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { pseudonym, pseudonymKeyFromEnv, ephemeralPseudonymKey } from "../dist/paper/pseudonym.js";
import { paperConfigFromEnv } from "../dist/paper/setup.js";
import { DEFAULT_CONFIG, fmtDelay } from "../dist/paper/service.js";

const W1 = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", W2 = "DJy816XmEuqxHmmpjhnrw3sKCMJgZx8neRsZDU1HVHAb";
const KEY = "k".repeat(32);

test("pseudonym: stable in a season, different across seasons, wallets and keys", () => {
  const a = pseudonym(KEY, 3, W1);
  assert.equal(pseudonym(KEY, 3, W1), a);
  assert.match(a, /^[A-Z][a-z]+ [A-Z][a-z]+ #\d{4}$/);
  assert.notEqual(pseudonym(KEY, 4, W1), a, "changes every season");
  assert.notEqual(pseudonym(KEY, 3, W2), a);
  assert.notEqual(pseudonym("j".repeat(32), 3, W1), a, "depends on the key");
});

test("pseudonym: spread over many wallets, never contains the wallet", () => {
  const names = new Set();
  for (let i = 0; i < 2000; i++) { const w = `Wallet${i}`.padEnd(44, "x"); const n = pseudonym(KEY, 0, w); assert.ok(!n.includes(w)); names.add(n); }
  assert.ok(names.size > 1950, `few collisions (${names.size}/2000)`);
});

test("pseudonym key: own secret wins, SESSION_SECRET is only used through an HMAC, nothing set = null", () => {
  assert.equal(pseudonymKeyFromEnv({}), null);
  assert.equal(pseudonymKeyFromEnv({ PAPER_PSEUDONYM_SECRET: "p".repeat(32) }), "p".repeat(32));
  assert.throws(() => pseudonymKeyFromEnv({ PAPER_PSEUDONYM_SECRET: "short" }), /32 bytes/);
  assert.throws(() => pseudonymKeyFromEnv({ PAPER_PSEUDONYM_SECRET: "p".repeat(20) }), /32 bytes/, "16-31 bytes is no longer enough");
  const session = "s".repeat(40), k = pseudonymKeyFromEnv({ SESSION_SECRET: session });
  assert.ok(k && k !== session && !k.includes(session), "the session secret itself is not the key");
  assert.equal(pseudonymKeyFromEnv({ SESSION_SECRET: session }), k, "deterministic");
  assert.notEqual(ephemeralPseudonymKey(), ephemeralPseudonymKey());
});

test("config: the service delays the board by an hour unless told otherwise; bounds are enforced", () => {
  assert.equal(paperConfigFromEnv({}).leaderboardDelaySec, 3_600);
  assert.equal(paperConfigFromEnv({ PAPER_LEADERBOARD_DELAY_SEC: "0" }).leaderboardDelaySec, 0);
  assert.equal(paperConfigFromEnv({ PAPER_LEADERBOARD_DELAY_SEC: "900" }).leaderboardDelaySec, 900);
  assert.throws(() => paperConfigFromEnv({ PAPER_LEADERBOARD_DELAY_SEC: "99999999" }));
  assert.throws(() => paperConfigFromEnv({ PAPER_LEADERBOARD_DELAY_SEC: "-5" }));
  assert.equal(DEFAULT_CONFIG.leaderboardDelaySec, 0, "library default is live");
  assert.equal(paperConfigFromEnv({ SESSION_SECRET: "s".repeat(40) }).pseudonymKey, pseudonymKeyFromEnv({ SESSION_SECRET: "s".repeat(40) }));
  assert.equal(fmtDelay(3600), "1 h"); assert.equal(fmtDelay(900), "15 min"); assert.equal(fmtDelay(90), "90 s");
});
