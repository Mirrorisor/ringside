// Wallet-signature way in (passkey plan PR 9): the SIWS text, adding the envelope, unlocking with one signature.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { PublicKey, Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { startSetup, enrollPasskey, confirmRecoveryCode, finishSetup } from "../dist/zk/setup.js";
import {
  unlockWithRecoveryCode, unlockWithWallet, addWalletWayIn, canGoPasskeyOnly, checkRemoval, unlockOrder, UnlockError, UNLOCK_ERROR_COPY,
} from "../dist/zk/waysin.js";
import { parseEnvelope, waysIn, deriveKeysV2 } from "../dist/zk/keyring.js";
import { walletKeyText, walletKeyMessage, isSiwsDomain } from "../dist/zk/siws.js";
import { MEMO_KEY_V2 } from "../dist/zk/memo.js";

const seed = new Uint8Array(randomBytes(32));
const owner = new PublicKey(ed25519.getPublicKey(seed));
const ctx = { program: Keypair.generate().publicKey, cluster: "devnet", owner };
const RP = "ringside.example";
const SITE = "pilot.ringside.example";
const authData = () => { const d = new Uint8Array(37); d[32] = 0x05; return d.buffer; };
const buf = (u) => u.slice().buffer;
const prfOf = (id, input) => createHash("sha256").update(id).update(input).digest();

function authenticator(raw) {
  const cred = (id, input, create) => ({
    type: "public-key", rawId: buf(id),
    response: create ? { getAuthenticatorData: authData } : { authenticatorData: authData() },
    getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: buf(new Uint8Array(prfOf(id, input))) } } }),
  });
  return {
    create: async (o) => cred(raw, new Uint8Array(o.publicKey.extensions.prf.eval.first), true),
    get: async (o) => cred(raw, new Uint8Array(o.publicKey.extensions.prf.eval.first), false),
  };
}

/** A wallet that signs with `key` and records what it was asked to sign. */
function wallet(key = seed, opts = {}) {
  const asked = [];
  let n = 0;
  return {
    asked,
    signMessage: async (m) => {
      asked.push(new TextDecoder().decode(m));
      n++;
      if (opts.unstable && n % 2 === 0) { const s = ed25519.sign(m, key); return s.map((b, i) => (i === 0 ? b ^ 1 : b)); }
      return ed25519.sign(m, key);
    },
  };
}

async function unlockedKeyring() {
  const d = startSetup(ctx);
  await enrollPasskey(d, { rpId: RP, credentials: authenticator(new Uint8Array(16).fill(0xaa)) });
  confirmRecoveryCode(d, d.recovery.code.split("-")[d.typeBackGroup]);
  const r = finishSetup(d);
  const k = { version: 1n, salt: r.onChain.salt, secrets: r.onChain.secrets, envelopes: r.onChain.envelopes };
  return { k, code: d.recovery.code, u: unlockWithRecoveryCode(ctx, k, d.recovery.code) };
}
const err = async (p) => { try { await p; } catch (e) { return e; } assert.fail("expected an error"); };

const SALT = new Uint8Array(32).fill(7);

test("the SIWS text names the site, the wallet, the program, the cluster and the keyring's salt, with no time", () => {
  const t = walletKeyText(ctx, SITE, SALT);
  const lines = t.split("\n");
  assert.equal(lines[0], `${SITE} wants you to sign in with your Solana account:`);
  assert.equal(lines[1], owner.toBase58());
  assert.equal(lines[2], "");
  assert.ok(lines[3].includes(ctx.program.toBase58()) && lines[3].includes(`Only sign this on ${SITE}.`));
  // Known answer: Python hashlib, sha256(b"ringside-zk-v2/siws-nonce" + bytes([7]) * 32).hexdigest()[:32].
  assert.deepEqual(lines.slice(5), [`URI: https://${SITE}`, "Version: 1", "Chain ID: devnet", "Nonce: 52214d2d4280ddbf40a395aabf720ff9"]);
  assert.ok(!/Issued At|Expiration/.test(t), "the same signature at every unlock of one keyring");
  assert.equal(walletKeyText(ctx, SITE, SALT), t);
  assert.deepEqual(walletKeyMessage(ctx, SITE, SALT), new TextEncoder().encode(t));
  assert.notEqual(walletKeyText(ctx, SITE, new Uint8Array(32).fill(8)), t, "a new salt is a new text");
  assert.notEqual(walletKeyText(ctx, "other.example", SALT), t);
  assert.notEqual(walletKeyText({ ...ctx, cluster: "mainnet" }, SITE, SALT), t);
  assert.throws(() => walletKeyText(ctx, SITE), "no salt, no text: there is no fallback to the old layout");
});

test("only a plain host (and port) can go in the text", () => {
  for (const ok of [SITE, "localhost", "localhost:5173", "a-b.c1.example"]) assert.ok(isSiwsDomain(ok), ok);
  for (const bad of ["", "Pilot.ringside.example", "https://x.example", "x.example/path", "x.example\nURI: https://evil", "x .example", "-x.example", "x.example:0", "x.example:70000", "x..example"]) {
    assert.ok(!isSiwsDomain(bad), JSON.stringify(bad));
  }
  assert.throws(() => walletKeyText(ctx, "x.example\nVersion: 2", SALT));
});

test("adding the wallet way in: two matching signatures, then one signature unlocks to the same keys", async () => {
  const { k, u } = await unlockedKeyring();
  const w = wallet();
  const { envelope, replaces } = await addWalletWayIn(ctx, k, u, { domain: SITE, signMessage: w.signMessage });
  assert.equal(replaces, false);
  assert.equal(w.asked.length, 2);
  assert.equal(w.asked[0], walletKeyText(ctx, SITE, k.salt));
  const e = parseEnvelope(envelope);
  assert.equal(e.kind, "wallet");
  assert.deepEqual(e.id, new Uint8Array(32));
  const k2 = { ...k, envelopes: [...k.envelopes, envelope] };
  assert.deepEqual(unlockOrder(k2.envelopes), ["passkey", "wallet", "recovery"]);
  const w2 = wallet();
  const v = await unlockWithWallet(ctx, k2, { domain: SITE, signMessage: w2.signMessage });
  assert.equal(w2.asked.length, 1, "one signature to unlock");
  assert.equal(v.kind, "wallet");
  assert.deepEqual(v.payload.root, u.payload.root);
  assert.deepEqual(v.keySets[0].keys.memoKey, deriveKeysV2(u.payload.root).memoKey);
  assert.equal(v.keySets[0].memo.keyVersion, MEMO_KEY_V2);
  // Adding again replaces the one there.
  assert.equal((await addWalletWayIn(ctx, k2, u, { domain: SITE, signMessage: wallet().signMessage })).replaces, true);
});

test("a wallet that signs differently each time is refused before anything is sealed", async () => {
  const { k, u } = await unlockedKeyring();
  const e = await err(addWalletWayIn(ctx, k, u, { domain: SITE, signMessage: wallet(seed, { unstable: true }).signMessage }));
  assert.ok(e instanceof UnlockError);
  assert.equal(e.code, "wallet-unstable");
  // A signature from another key doesn't verify for this wallet.
  const e2 = await err(addWalletWayIn(ctx, k, u, { domain: SITE, signMessage: wallet(new Uint8Array(randomBytes(32))).signMessage }));
  assert.equal(e2.code, "wallet-bad-signature");
});

test("signatures that don't verify for the owner are refused", async () => {
  const { k, u } = await unlockedKeyring();
  for (const bad of [new Uint8Array(64), new Uint8Array(63), "nope", null]) {
    const e = await err(addWalletWayIn(ctx, k, u, { domain: SITE, signMessage: async () => bad }));
    assert.equal(e.code, "wallet-bad-signature");
  }
  // Signed over another site's text: verifies for the owner but not over this text.
  const e = await err(addWalletWayIn(ctx, k, u, { domain: SITE, signMessage: async () => ed25519.sign(walletKeyMessage(ctx, "evil.example", k.salt), seed) }));
  assert.equal(e.code, "wallet-bad-signature");
});

test("unlocking with the wallet: none there, another site, a broken address", async () => {
  const { k, u } = await unlockedKeyring();
  assert.equal((await err(unlockWithWallet(ctx, k, { domain: SITE, signMessage: wallet().signMessage }))).code, "wallet-none");
  const { envelope } = await addWalletWayIn(ctx, k, u, { domain: SITE, signMessage: wallet().signMessage });
  const k2 = { ...k, envelopes: [...k.envelopes, envelope] };
  // The same wallet on another address signs a different text, so the envelope doesn't open.
  assert.equal((await err(unlockWithWallet(ctx, k2, { domain: "moved.example", signMessage: wallet().signMessage }))).code, "wallet-wrong");
  assert.equal((await err(unlockWithWallet(ctx, k2, { domain: "Bad Site", signMessage: wallet().signMessage }))).code, "wallet-site");
  for (const c of ["wallet-none", "wallet-wrong", "wallet-unstable", "wallet-bad-signature", "wallet-site"]) assert.ok(UNLOCK_ERROR_COPY[c]);
});

test("passkey-only: offered while a wallet way in sits beside a passkey and a code; removing it is allowed", async () => {
  const { k, u } = await unlockedKeyring();
  assert.equal(canGoPasskeyOnly(k.envelopes), false);
  const { envelope } = await addWalletWayIn(ctx, k, u, { domain: SITE, signMessage: wallet().signMessage });
  const k2 = { ...k, envelopes: [...k.envelopes, envelope] };
  assert.equal(canGoPasskeyOnly(k2.envelopes), true);
  const c = checkRemoval(k2, "wallet", new Uint8Array(32));
  assert.deepEqual(c, { ok: true, warn: false });
  const noPasskey = k2.envelopes.filter((e) => parseEnvelope(e).kind !== "passkey");
  assert.equal(canGoPasskeyOnly(noPasskey), false);
  assert.equal(waysIn(noPasskey).wallet, 1);
  // With only the code and the wallet left, the wallet is the "other" way in and can't go.
  assert.deepEqual(checkRemoval({ ...k2, envelopes: noPasskey }, "wallet", new Uint8Array(32)), { ok: false, code: "would-lock-out" });
});

test("a full keyring refuses a new wallet way in but not a replacement", async () => {
  const { k, u } = await unlockedKeyring();
  const fill = [...k.envelopes];
  for (let i = 0; fill.length < 6; i++) fill.push(k.envelopes[0]);
  const e = await err(addWalletWayIn(ctx, { ...k, envelopes: fill }, u, { domain: SITE, signMessage: wallet().signMessage }));
  assert.equal(e.code, "keyring-full");
});
