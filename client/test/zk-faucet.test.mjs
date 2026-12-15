import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Transaction, SystemProgram, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Faucet, claimMessage, utcDay, CLAIM_USDC, CLAIM_SOL, ipKey } from "../dist/zk/faucet.js";
import { createFaucetServer, buildPayoutTx, loadFaucetKeypair, faucetMint, trustedProxyFromEnv } from "../dist/zk/faucet-server.js";

const DAY_MS = 86_400_000;
const T0 = Date.UTC(2026, 11, 10, 12, 0, 0); // 2026-12-10 12:00 UTC
const tmp = () => mkdtempSync(join(tmpdir(), "zkf-"));
const sign = (kp, day, wallet = kp.publicKey.toBase58()) =>
  Buffer.from(ed25519.sign(new TextEncoder().encode(claimMessage(wallet, day)), kp.secretKey.slice(0, 32))).toString("base64");

/** In-memory chain: a signed tx "lands" only if landed has its signature. */
function fakeChain(o = {}) {
  const c = {
    usdc: 1_000_000, sol: 10, n: 0, broadcasts: [], landed: new Set(), height: 100, failNext: false, crashBroadcast: false, expired: new Set(),
    async balances() { return { usdc: c.usdc, sol: c.sol }; },
    async prepare(wallet) { const signature = `sig${++c.n}-${wallet.slice(0, 4)}`; return { signature, raw: `raw:${signature}`, lastValidBlockHeight: c.height + 150, wallet }; },
    async broadcast(raw) { c.broadcasts.push(raw); if (c.crashBroadcast) throw new Error("crash"); c.landed.add(raw.slice(4)); if (c.onBroadcast) c.onBroadcast(raw); },
    async status(signature) { return c.landed.has(signature) ? "confirmed" : c.expired.has(signature) ? "expired" : "pending"; },
    ...o,
  };
  return c;
}
const mk = (chain, dir, o = {}) => new Faucet({ chain, storePath: join(dir, "claims.json"), now: () => T0, log: () => {}, pollMs: 1, pollTries: 3, ...o });
const claim = (f, kp, o = {}) => f.claim({ wallet: kp.publicKey.toBase58(), day: "2026-12-10", signature: sign(kp, "2026-12-10"), ip: "1.1.1.1", ...o });
const err = async (p) => { try { await p; } catch (e) { return e.code ?? e.message; } return null; };

test("claim message and day helpers are exact", () => {
  assert.equal(claimMessage("W", "2026-12-10"), "Ringside devnet faucet v1\nwallet: W\nday: 2026-12-10");
  assert.equal(utcDay(Date.UTC(2026, 0, 2, 23, 59, 59)), "2026-01-02");
  assert.equal(CLAIM_USDC, 1000);
  assert.equal(CLAIM_SOL, 0.05);
});

test("a valid claim pays once and is persisted as sent", async () => {
  const dir = tmp(), chain = fakeChain(), f = mk(chain, dir), kp = Keypair.generate();
  const r = await claim(f, kp);
  assert.equal(r.ok, true); assert.equal(r.usdc, 1000); assert.equal(r.sol, 0.05); assert.ok(r.signature);
  assert.equal(chain.broadcasts.length, 1);
  const recs = JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).claims;
  assert.equal(recs.length, 1);
  assert.equal(recs[0].status, "sent"); assert.equal(recs[0].wallet, kp.publicKey.toBase58()); assert.equal(recs[0].ip, undefined, "no raw IP stored"); assert.match(recs[0].ipHash, /^[0-9a-f]{64}$/);
  assert.equal(recs[0].day, "2026-12-10"); assert.ok(recs[0].usdcSig && recs[0].solSig);
  assert.deepEqual(readdirSync(dir), ["claims.json"], "no temp file left behind");
});

test("pending is on disk BEFORE the transaction is broadcast", async () => {
  const dir = tmp(), chain = fakeChain(), f = mk(chain, dir), kp = Keypair.generate();
  let seen;
  chain.onBroadcast = () => { seen = JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).claims.map((c) => c.status); };
  await claim(f, kp);
  assert.deepEqual(seen, ["pending"]);
});

test("second claim the same day is refused, also with a fresh IP", async () => {
  const dir = tmp(), chain = fakeChain(), f = mk(chain, dir), kp = Keypair.generate();
  await claim(f, kp);
  assert.equal(await err(claim(f, kp, { ip: "9.9.9.9" })), "already_claimed");
  assert.equal(chain.broadcasts.length, 1);
  // next UTC day is a new claim
  const f2 = mk(chain, dir, { now: () => T0 + DAY_MS });
  const r = await f2.claim({ wallet: kp.publicKey.toBase58(), day: "2026-12-11", signature: sign(kp, "2026-12-11"), ip: "1.1.1.1" });
  assert.equal(r.ok, true);
});

test("concurrent double claim pays once", async () => {
  const dir = tmp(), chain = fakeChain(), f = mk(chain, dir), kp = Keypair.generate();
  const res = await Promise.allSettled([claim(f, kp), claim(f, kp), claim(f, kp, { ip: "2.2.2.2" })]);
  assert.equal(res.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(chain.broadcasts.length, 1);
});

test("signature of another wallet, another day, or garbage is refused; nothing is sent", async () => {
  const dir = tmp(), chain = fakeChain(), f = mk(chain, dir), a = Keypair.generate(), b = Keypair.generate();
  assert.equal(await err(claim(f, a, { signature: sign(b, "2026-12-10", a.publicKey.toBase58()) })), "bad_signature");
  assert.equal(await err(claim(f, a, { signature: sign(a, "2026-12-09") })), "bad_signature");
  assert.equal(await err(claim(f, a, { signature: sign(b, "2026-12-10") })), "bad_signature");
  assert.equal(await err(claim(f, a, { signature: "AAAA" })), "bad_request");
  assert.equal(await err(claim(f, a, { wallet: "nope" })), "bad_request");
  assert.equal(await err(claim(f, a, { day: "10/12/2026" })), "bad_request");
  assert.equal(chain.broadcasts.length, 0);
});

test("day must be today (UTC); yesterday only in the first 5 minutes after midnight", async () => {
  const kp = Keypair.generate();
  const day = (d) => ({ day: d, signature: sign(kp, d) });
  let chain = fakeChain(), f = mk(chain, tmp());
  assert.equal(await err(claim(f, kp, day("2026-12-09"))), "wrong_day");
  assert.equal(await err(claim(f, kp, day("2026-12-11"))), "wrong_day");
  const midnight = Date.UTC(2026, 11, 11, 0, 0, 0);
  chain = fakeChain(); f = mk(chain, tmp(), { now: () => midnight + 3 * 60_000 });
  assert.equal((await claim(f, kp, day("2026-12-10"))).ok, true, "yesterday accepted at 00:03");
  chain = fakeChain(); f = mk(chain, tmp(), { now: () => midnight + 6 * 60_000 });
  assert.equal(await err(claim(f, kp, day("2026-12-10"))), "wrong_day", "refused at 00:06");
  chain = fakeChain(); f = mk(chain, tmp(), { now: () => midnight + 6 * 60_000 });
  assert.equal((await claim(f, kp, day("2026-12-11"))).ok, true);
});

test("2 per IP per day, then ip_limit; another IP still works; the next day resets", async () => {
  const dir = tmp(), chain = fakeChain(), f = mk(chain, dir);
  await claim(f, Keypair.generate()); await claim(f, Keypair.generate());
  assert.equal(await err(claim(f, Keypair.generate())), "ip_limit");
  assert.equal((await claim(f, Keypair.generate(), { ip: "3.3.3.3" })).ok, true);
  assert.equal(chain.broadcasts.length, 3);
});

test("50 per day globally, then global_limit", async () => {
  const chain = fakeChain(), f = mk(chain, tmp());
  for (let i = 0; i < 50; i++) await claim(f, Keypair.generate(), { ip: `10.0.0.${i}` });
  assert.equal(await err(claim(f, Keypair.generate(), { ip: "10.9.9.9" })), "global_limit");
  assert.equal(chain.broadcasts.length, 50);
  assert.equal((await f.status()).remainingToday, 0);
});

test("empty faucet (USDC or SOL) -> faucet_empty, nothing recorded or sent", async () => {
  for (const o of [{ usdc: 999 }, { sol: 0.05 }]) {
    const dir = tmp(), chain = fakeChain(o), f = mk(chain, dir), kp = Keypair.generate();
    assert.equal(await err(claim(f, kp)), "faucet_empty");
    assert.equal(chain.broadcasts.length, 0);
    assert.ok(!existsSync(join(dir, "claims.json")) || JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).claims.length === 0);
  }
});

test("crash after pending was recorded: restart finds the transfer on chain -> sent, never resent", async () => {
  const dir = tmp(), chain = fakeChain({ crashBroadcast: true }), kp = Keypair.generate();
  // the process "dies" during broadcast, but the transaction did reach the network
  chain.broadcast = async (raw) => { chain.broadcasts.push(raw); chain.landed.add(raw.slice(4)); throw new Error("killed"); };
  const realStatus = chain.status;
  chain.status = async () => { throw new Error("rpc down"); }; // the process dies before it can confirm
  const f = mk(chain, dir);
  await err(claim(f, kp));
  assert.equal(JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).claims[0].status, "pending");
  chain.status = realStatus;
  const f2 = mk(chain, dir); // restart
  await f2.reconcile();
  const rec = JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).claims[0];
  assert.equal(rec.status, "sent"); assert.ok(rec.usdcSig);
  assert.equal(chain.broadcasts.length, 1, "no second payout");
  assert.equal(await err(claim(f2, kp)), "already_claimed");
});

test("crash before the transaction reached the network: still-valid blockhash -> the SAME signed tx is rebroadcast (not a new one)", async () => {
  const dir = tmp(), chain = fakeChain(), kp = Keypair.generate();
  chain.broadcast = async (raw) => { chain.broadcasts.push(raw); throw new Error("killed before send"); };
  await err(claim(mk(chain, dir), kp));
  chain.broadcast = async (raw) => { chain.broadcasts.push(raw); chain.landed.add(raw.slice(4)); };
  const f2 = mk(chain, dir);
  await f2.reconcile();
  assert.equal(chain.broadcasts.length, 2);
  assert.equal(chain.broadcasts[0], chain.broadcasts[1], "same raw transaction");
  assert.equal(JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).claims[0].status, "sent");
});

test("crash and the blockhash expired without landing: record is failed, wallet may claim again, only one payout results", async () => {
  const dir = tmp(), chain = fakeChain(), kp = Keypair.generate();
  chain.broadcast = async (raw) => { chain.broadcasts.push(raw); throw new Error("killed"); };
  await err(claim(mk(chain, dir), kp));
  const sig = JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).claims[0].usdcSig ?? "sig1-" + kp.publicKey.toBase58().slice(0, 4);
  chain.expired.add("sig1-" + kp.publicKey.toBase58().slice(0, 4));
  const f2 = mk(chain, dir);
  await f2.reconcile();
  assert.equal(JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).claims[0].status, "failed");
  chain.broadcast = async (raw) => { chain.broadcasts.push(raw); chain.landed.add(raw.slice(4)); };
  assert.equal((await claim(f2, kp)).ok, true);
  assert.equal(chain.landed.size, 1);
  void sig;
});

test("a claim while the earlier one is still pending (blockhash valid, unconfirmed) is refused, not double paid", async () => {
  const dir = tmp(), chain = fakeChain(), kp = Keypair.generate();
  chain.broadcast = async (raw) => { chain.broadcasts.push(raw); }; // sent but never lands in the window
  const f = mk(chain, dir);
  assert.equal(await err(claim(f, kp)), "pending");
  assert.equal(await err(claim(f, kp)), "pending");
  assert.equal(new Set(chain.broadcasts).size, 1, "only one distinct transaction exists");
});

test("a corrupt claims file stops the faucet instead of being overwritten", () => {
  const dir = tmp(); writeFileSync(join(dir, "claims.json"), "{not json");
  assert.throws(() => mk(fakeChain(), dir));
  assert.equal(readFileSync(join(dir, "claims.json"), "utf8"), "{not json");
});

test("status has counts and balances only, no wallet data", async () => {
  const dir = tmp(), chain = fakeChain(), f = mk(chain, dir), kp = Keypair.generate();
  await claim(f, kp);
  const s = await f.status();
  assert.deepEqual(Object.keys(s).sort(), ["faucetSol", "faucetUsdc", "remainingToday"]);
  assert.equal(s.remainingToday, 49);
  assert.ok(!JSON.stringify(s).includes(kp.publicKey.toBase58()));
});

test("payout is ONE transaction: idempotent ATA (faucet pays), 1,000 USDC checked transfer, 0.05 SOL", () => {
  const faucet = Keypair.generate(), mint = Keypair.generate().publicKey, wallet = Keypair.generate().publicKey;
  const tx = buildPayoutTx({ faucet: faucet.publicKey, mint, wallet, blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 5 });
  assert.equal(tx.instructions.length, 3);
  const [ata, xfer, sol] = tx.instructions;
  assert.ok(ata.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)); assert.equal(ata.data[0], 1, "idempotent create");
  assert.ok(ata.keys[0].pubkey.equals(faucet.publicKey), "faucet pays rent");
  assert.ok(ata.keys[1].pubkey.equals(getAssociatedTokenAddressSync(mint, wallet)));
  assert.ok(xfer.programId.equals(TOKEN_PROGRAM_ID)); assert.equal(xfer.data[0], 12, "transferChecked");
  assert.equal(xfer.data.readBigUInt64LE(1), 1_000_000_000n); assert.equal(xfer.data[9], 6);
  assert.ok(xfer.keys[0].pubkey.equals(getAssociatedTokenAddressSync(mint, faucet.publicKey)));
  assert.ok(xfer.keys[2].pubkey.equals(getAssociatedTokenAddressSync(mint, wallet)));
  assert.ok(sol.programId.equals(SystemProgram.programId)); assert.equal(sol.data.readBigUInt64LE(4), 50_000_000n);
  assert.ok(sol.keys[1].pubkey.equals(wallet));
  assert.equal(tx.feePayer.toBase58(), faucet.publicKey.toBase58());
});

// ---- OC-08: hashed IPs under a per-day salt ------------------------------------------------------------------------------------
const mkAt = (chain, dir, t, o = {}) => new Faucet({ chain, storePath: join(dir, "claims.json"), now: () => t.v, log: () => {}, pollMs: 1, pollTries: 3, ...o });
const RAW_IPS = ["203.0.113.7", "198.51.100.9", "2001:db8:aaaa:bbbb:1:2:3:4"];

test("OC-08: no raw IP string appears anywhere in the claims file", async () => {
  const dir = tmp(), t = { v: T0 }, f = mkAt(fakeChain(), dir, t);
  for (const ip of RAW_IPS) await claim(f, Keypair.generate(), { ip });
  const text = readFileSync(join(dir, "claims.json"), "utf8");
  for (const ip of [...RAW_IPS, "2001:db8:aaaa:bbbb", "203.0.113", "198.51.100"]) assert.ok(!text.includes(ip), `leaked ${ip}`);
  assert.ok(!/"ip"\s*:/.test(text));
});

test("OC-08: per-IP and per-/64 limits still trip on the hashed key", async () => {
  const dir = tmp(), t = { v: T0 }, f = mkAt(fakeChain(), dir, t);
  await claim(f, Keypair.generate(), { ip: "203.0.113.7" }); await claim(f, Keypair.generate(), { ip: "203.0.113.7" });
  assert.equal(await err(claim(f, Keypair.generate(), { ip: "203.0.113.7" })), "ip_limit");
  assert.equal((await claim(f, Keypair.generate(), { ip: "203.0.113.8" })).ok, true, "a different IP is a different key");
  await claim(f, Keypair.generate(), { ip: "2001:db8:1:2::1" }); await claim(f, Keypair.generate(), { ip: "2001:db8:1:2:ffff::9" });
  assert.equal(await err(claim(f, Keypair.generate(), { ip: "2001:db8:1:2:5::5" })), "ip_limit", "same /64");
  assert.equal(await err(claim(f, Keypair.generate(), { ip: "::ffff:203.0.113.7" })), "ip_limit", "mapped IPv4 is the same key");
});

test("OC-08: a restart on the same day keeps the limits (the salt survives in the file)", async () => {
  const dir = tmp(), t = { v: T0 }, f = mkAt(fakeChain(), dir, t);
  await claim(f, Keypair.generate(), { ip: "203.0.113.7" }); await claim(f, Keypair.generate(), { ip: "203.0.113.7" });
  const f2 = mkAt(fakeChain(), dir, t);
  assert.equal(await err(claim(f2, Keypair.generate(), { ip: "203.0.113.7" })), "ip_limit");
  assert.equal(JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).salt.day, "2026-12-10");
});

test("OC-08: after the day rolls over the old salt is gone and the old hashes cannot be recomputed", async () => {
  const dir = tmp(), t = { v: T0 }, f = mkAt(fakeChain(), dir, t);
  await claim(f, Keypair.generate(), { ip: "203.0.113.7" });
  const before = JSON.parse(readFileSync(join(dir, "claims.json"), "utf8"));
  t.v = T0 + DAY_MS;
  const kp = Keypair.generate(), d2 = "2026-12-11";
  await f.claim({ wallet: kp.publicKey.toBase58(), day: d2, signature: sign(kp, d2), ip: "203.0.113.7" });
  const text = readFileSync(join(dir, "claims.json"), "utf8"), after = JSON.parse(text);
  assert.equal(after.salt.day, "2026-12-11");
  assert.notEqual(after.salt.key, before.salt.key);
  assert.ok(!text.includes(before.salt.key), "yesterday's salt is not in the file");
  assert.notEqual(after.claims[1].ipHash, before.claims[0].ipHash, "same IP, new day: new hash");
  // yesterday's claim from this IP does not count against today's limit of 2
  const kp2 = Keypair.generate();
  assert.equal((await f.claim({ wallet: kp2.publicKey.toBase58(), day: d2, signature: sign(kp2, d2), ip: "203.0.113.7" })).ok, true);
});

test("OC-08: an idle rollover (no claim on the new day) scrubs the old salt from memory and the file on reconcile()", async () => {
  const dir = tmp(), t = { v: T0 }, f = mkAt(fakeChain(), dir, t);
  await claim(f, Keypair.generate(), { ip: "203.0.113.7" });
  const oldKey = JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).salt.key;
  assert.equal(f.salt?.key, oldKey);
  t.v = T0 + DAY_MS + 60_000; // midnight passed; nobody claims
  await f.reconcile();
  assert.ok(!readFileSync(join(dir, "claims.json"), "utf8").includes(oldKey), "old salt gone from the file");
  assert.equal(f.salt, null, "old salt gone from memory");
  assert.equal(JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).claims.length, 1, "claims kept");
});

test("OC-08: a restart on the next day drops yesterday's salt from memory and rewrites the file without it", async () => {
  const dir = tmp(), t = { v: T0 }, f = mkAt(fakeChain(), dir, t);
  await claim(f, Keypair.generate(), { ip: "203.0.113.7" });
  const oldKey = JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).salt.key;
  t.v = T0 + DAY_MS;
  const f2 = mkAt(fakeChain(), dir, t);
  assert.equal(f2.salt, null);
  assert.ok(!readFileSync(join(dir, "claims.json"), "utf8").includes(oldKey));
  // a malformed salt is also scrubbed
  writeFileSync(join(dir, "claims.json"), JSON.stringify({ salt: { day: "2026-12-11", key: "zz" }, claims: [] }));
  const f3 = mkAt(fakeChain(), dir, t);
  assert.equal(f3.salt, null); assert.equal(JSON.parse(readFileSync(join(dir, "claims.json"), "utf8")).salt, null);
});

test("OC-08: leftover .claims.*.tmp files (possibly holding raw IPs) are removed on load", () => {
  const dir = tmp();
  writeFileSync(join(dir, ".claims.123.tmp"), JSON.stringify({ claims: [{ wallet: "w", day: "2026-12-10", ip: "203.0.113.7", status: "sent" }] }));
  writeFileSync(join(dir, "claims.json"), JSON.stringify({ claims: [] }));
  writeFileSync(join(dir, "other.txt"), "keep");
  mkAt(fakeChain(), dir, { v: T0 });
  assert.deepEqual(readdirSync(dir).sort(), ["claims.json", "other.txt"]);
});

test("OC-08: temp cleanup never deletes the live claims file, even when its name matches the temp pattern", async () => {
  const dir = tmp(), t = { v: T0 }, storePath = join(dir, ".claims.live.tmp");
  const f = new Faucet({ chain: fakeChain(), storePath, now: () => t.v, log: () => {}, pollMs: 1, pollTries: 3 });
  await claim(f, Keypair.generate(), { ip: "203.0.113.7" });
  writeFileSync(join(dir, ".claims.999.tmp"), "stale");
  const f2 = new Faucet({ chain: fakeChain(), storePath, now: () => t.v, log: () => {}, pollMs: 1, pollTries: 3 });
  assert.ok(existsSync(storePath), "live file kept");
  assert.equal(JSON.parse(readFileSync(storePath, "utf8")).claims.length, 1);
  assert.ok(!existsSync(join(dir, ".claims.999.tmp")), "other temp file removed");
  assert.equal(await err(claim(f2, Keypair.generate(), { ip: "203.0.113.7", })), null, "second claim from the IP still fine (limit 2)");
});

test("OC-08: a temp-pattern directory or a failing entry does not stop the cleanup; one log line per failure, base name only", () => {
  const dir = tmp(), logs = [];
  mkdirSync(join(dir, ".claims.a.tmp")); writeFileSync(join(dir, ".claims.a.tmp", "x"), "1");
  writeFileSync(join(dir, ".claims.b.tmp"), "stale"); writeFileSync(join(dir, ".claims.c.tmp"), "stale");
  writeFileSync(join(dir, "claims.json"), JSON.stringify({ claims: [] }));
  new Faucet({ chain: fakeChain(), storePath: join(dir, "claims.json"), now: () => T0, log: (m) => logs.push(m), pollMs: 1, pollTries: 3 });
  assert.ok(!existsSync(join(dir, ".claims.b.tmp")) && !existsSync(join(dir, ".claims.c.tmp")), "files still deleted");
  assert.ok(existsSync(join(dir, ".claims.a.tmp")), "directory left alone");
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes(".claims.a.tmp") && !logs[0].includes(dir), logs[0]);
});

test("OC-08: a claim that crosses midnight while settling a pending record uses the new day's quota and salt", async () => {
  const dir = tmp(), t = { v: Date.UTC(2026, 11, 10, 23, 59, 59) }, kp = Keypair.generate();
  writeFileSync(join(dir, "claims.json"), JSON.stringify({ claims: [{ wallet: kp.publicKey.toBase58(), day: "2026-12-10", status: "pending", usdcSig: "s1", solSig: "s1", raw: "raw:s1", lastValidBlockHeight: 1 }] }));
  const base = fakeChain(); let first = true;
  const chain = fakeChain({ async status(sig) { if (first) { first = false; t.v = Date.UTC(2026, 11, 11, 0, 0, 1); return "expired"; } return base.landed.has(sig) || chain.landed.has(sig) ? "confirmed" : "pending"; } });
  const f = mkAt(chain, dir, t);
  await claim(f, kp, { ip: "203.0.113.7" }); // signed for the 10th, accepted at 23:59:59
  const j = JSON.parse(readFileSync(join(dir, "claims.json"), "utf8"));
  const rec = j.claims.find((c) => c.status === "sent");
  assert.equal(rec.day, "2026-12-11", "quota day is the day after the settle await");
  assert.equal(j.salt.day, "2026-12-11");
});

test("OC-08: old claims files with raw IPs are migrated (today's rehashed, older dropped, pending kept without the IP)", async () => {
  const dir = tmp(), t = { v: T0 }, w = () => Keypair.generate().publicKey.toBase58();
  const old = [
    { wallet: w(), day: "2026-12-10", ip: "203.0.113.7", status: "sent" },
    { wallet: w(), day: "2026-12-10", ip: "203.0.113.7", status: "sent" },
    { wallet: w(), day: "2026-12-08", ip: "198.51.100.9", status: "sent" },
    { wallet: w(), day: "2026-12-09", ip: "198.51.100.9", status: "pending", usdcSig: "s", raw: "r", lastValidBlockHeight: 1 },
  ];
  writeFileSync(join(dir, "claims.json"), JSON.stringify({ claims: old }));
  const f = mkAt(fakeChain(), dir, t);
  assert.equal(await err(claim(f, Keypair.generate(), { ip: "203.0.113.7" })), "ip_limit", "today's old entries still count");
  const text = readFileSync(join(dir, "claims.json"), "utf8");
  assert.ok(!text.includes("203.0.113.7") && !text.includes("198.51.100.9"));
  const recs = JSON.parse(text).claims;
  assert.ok(!recs.some((r) => r.wallet === old[2].wallet), "old sent entry with a raw IP dropped");
  assert.ok(recs.some((r) => r.wallet === old[3].wallet && r.status === "pending"), "pending entry kept");
});

test("OC-17a: trustedProxyFromEnv trusts only the configured peers; with none configured nothing is trusted", async () => {
  const none = await trustedProxyFromEnv(undefined);
  assert.equal(none.trust("172.18.0.2"), false); assert.equal(none.trust("127.0.0.1"), false);
  const t = await trustedProxyFromEnv("172.18.0.5, fd00::5");
  assert.equal(t.trust("172.18.0.5"), true); assert.equal(t.trust("::ffff:172.18.0.5"), true); assert.equal(t.trust("fd00::5"), true);
  assert.equal(t.trust("172.18.0.6"), false, "another compose peer is not trusted"); assert.equal(t.trust(undefined), false);
  const h = await trustedProxyFromEnv("localhost");
  assert.equal(h.trust("127.0.0.1") || h.trust("::1"), true, "a hostname is resolved");
  h.stop();
});

test("OC-17a: the server ignores X-Forwarded-For from an untrusted peer and uses it from the trusted proxy (no trustProxy option: socket only)", async () => {
  const claimFrom = (req) => async (xff) => { const kp = Keypair.generate(); return (await req("POST", "/zk-faucet/claim", { wallet: kp.publicKey.toBase58(), day: "2026-12-10", signature: sign(kp, "2026-12-10") }, { "x-forwarded-for": xff })).status; };
  await withServer({ trustProxy: undefined }, async ({ req }) => { // default: nothing trusted
    const c = claimFrom(req);
    assert.equal(await c("7.7.7.1"), 200); assert.equal(await c("7.7.7.2"), 200);
    assert.equal(await c("7.7.7.3"), 429, "all three share the socket address");
  });
  const trusted = await trustedProxyFromEnv("127.0.0.1");
  await withServer({ trustProxy: trusted.trust }, async ({ req }) => {
    const c = claimFrom(req);
    assert.equal(await c("8.8.8.1"), 200); assert.equal(await c("8.8.8.1"), 200);
    assert.equal(await c("8.8.8.1"), 429); assert.equal(await c("8.8.8.2"), 200, "XFF from the trusted peer is used");
  });
  trusted.stop();
  const other = await trustedProxyFromEnv("10.255.255.1");
  await withServer({ trustProxy: other.trust }, async ({ req }) => {
    const c = claimFrom(req);
    assert.equal(await c("9.9.9.1"), 200); assert.equal(await c("9.9.9.2"), 200); assert.equal(await c("9.9.9.3"), 429, "peer 127.0.0.1 is not the trusted proxy");
  });
  other.stop();
});

test("OC-17a: compose sets FAUCET_TRUSTED_PROXY on zk-faucet to the caddy service", () => {
  const c = read("deploy/docker-compose.yml");
  const faucet = c.slice(c.indexOf("  zk-faucet:"), c.indexOf("\nvolumes:\n  ringside-data"));
  assert.match(faucet, /FAUCET_TRUSTED_PROXY:\s*caddy\b/);
  assert.match(faucet, /depends_on:\s*\n\s*- caddy/);
});

// ---- HTTP ----------------------------------------------------------------------------------------------------------------------
async function withServer(o, fn) {
  const dir = tmp(), chain = fakeChain(), logs = [], faucet = mk(chain, dir, { log: (m) => logs.push(m) });
  const srv = createFaucetServer({ faucet, log: (m) => logs.push(m), trustProxy: () => true, ...o });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const req = (method, path, body, headers = {}) => new Promise((res, rej) => {
    const r = http.request({ port, host: "127.0.0.1", method, path, headers: { "content-type": "application/json", ...headers } }, (x) => {
      let d = ""; x.on("data", (c) => (d += c)); x.on("end", () => res({ status: x.statusCode, body: d ? JSON.parse(d) : null }));
    });
    r.on("error", rej); if (body !== undefined) r.write(typeof body === "string" ? body : JSON.stringify(body)); r.end();
  });
  try { await fn({ req, chain, logs, faucet }); } finally { await new Promise((r) => srv.close(r)); }
}

test("HTTP: claim, status, errors and limits on the wire", async () => {
  await withServer({}, async ({ req, chain }) => {
    const kp = Keypair.generate();
    const body = { wallet: kp.publicKey.toBase58(), day: "2026-12-10", signature: sign(kp, "2026-12-10") };
    const ok = await req("POST", "/zk-faucet/claim", body);
    assert.equal(ok.status, 200); assert.equal(ok.body.ok, true); assert.equal(ok.body.usdc, 1000);
    const again = await req("POST", "/zk-faucet/claim", body);
    assert.equal(again.status, 429); assert.deepEqual(again.body, { error: "already_claimed" });
    const st = await req("GET", "/zk-faucet/status");
    assert.equal(st.status, 200); assert.equal(st.body.remainingToday, 49);
    assert.equal((await req("GET", "/zk-faucet/claim")).status, 405);
    assert.equal((await req("GET", "/nope")).status, 404);
    assert.equal((await req("POST", "/zk-faucet/claim", { ...body, signature: "x".repeat(10) })).status, 400);
    assert.equal(chain.broadcasts.length, 1);
  });
});

test("HTTP: body over 2 KB -> 413; non-JSON content-type -> 415; bad JSON -> 400", async () => {
  await withServer({}, async ({ req, chain }) => {
    assert.equal((await req("POST", "/zk-faucet/claim", "x".repeat(2049))).status, 413);
    assert.equal((await req("POST", "/zk-faucet/claim", "{}", { "content-type": "text/plain" })).status, 415);
    assert.equal((await req("POST", "/zk-faucet/claim", "{oops")).status, 400);
    assert.equal(chain.broadcasts.length, 0);
  });
});

test("HTTP: client IP is the FIRST X-Forwarded-For hop, only from a trusted proxy", async () => {
  await withServer({}, async ({ req }) => {
    const claimFrom = async (xff) => { const kp = Keypair.generate(); return (await req("POST", "/zk-faucet/claim", { wallet: kp.publicKey.toBase58(), day: "2026-12-10", signature: sign(kp, "2026-12-10") }, xff ? { "x-forwarded-for": xff } : {})).status; };
    assert.equal(await claimFrom("5.5.5.5"), 200);
    assert.equal(await claimFrom("5.5.5.5, 172.18.0.2"), 200);
    assert.equal(await claimFrom("5.5.5.5"), 429, "third from the same first hop");
    assert.equal(await claimFrom("6.6.6.6, 5.5.5.5"), 200, "later hops are ignored");
  });
  await withServer({ trustProxy: () => false }, async ({ req }) => {
    const claimFrom = async (xff) => { const kp = Keypair.generate(); return (await req("POST", "/zk-faucet/claim", { wallet: kp.publicKey.toBase58(), day: "2026-12-10", signature: sign(kp, "2026-12-10") }, { "x-forwarded-for": xff })).status; };
    assert.equal(await claimFrom("7.7.7.1"), 200); assert.equal(await claimFrom("7.7.7.2"), 200);
    assert.equal(await claimFrom("7.7.7.3"), 429, "spoofed XFF from an untrusted peer is ignored (socket address is used)");
  });
});

test("the faucet keypair path and bytes never appear in logs, responses, or load errors", async () => {
  const dir = tmp(), kp = Keypair.generate(), path = join(dir, "secret-faucet-path.json");
  writeFileSync(path, JSON.stringify([...kp.secretKey]));
  const loaded = loadFaucetKeypair(path);
  assert.equal(loaded.publicKey.toBase58(), kp.publicKey.toBase58());
  const secretFragments = [path, "secret-faucet-path", JSON.stringify([...kp.secretKey]), [...kp.secretKey].slice(0, 8).join(",")];
  const bad = join(dir, "bad-keypair-path.json"); writeFileSync(bad, "[1,2,3]");
  const dirPath = join(dir, "adir"); mkdirSync(dirPath);
  for (const p of [bad, dirPath, join(dir, "missing-keypair-path.json")]) {
    let msg = ""; try { loadFaucetKeypair(p); } catch (e) { msg = String(e.message); }
    assert.ok(msg.length > 0, "throws");
    assert.ok(!msg.includes(p) && !msg.includes(dir) && !msg.includes("[1,2,3]"), msg);
  }
  assert.match((() => { try { loadFaucetKeypair(dirPath); } catch (e) { return e.message; } })(), /directory/);
  await withServer({}, async ({ req, logs }) => {
    const w = Keypair.generate();
    const r1 = await req("POST", "/zk-faucet/claim", { wallet: w.publicKey.toBase58(), day: "2026-12-10", signature: sign(w, "2026-12-10") });
    const r2 = await req("POST", "/zk-faucet/claim", { wallet: w.publicKey.toBase58(), day: "2026-12-10", signature: sign(w, "2026-12-10") });
    const r3 = await req("POST", "/zk-faucet/claim", "{bad");
    const all = JSON.stringify([r1, r2, r3, logs]);
    for (const s of secretFragments) assert.ok(!all.includes(s), `leaked ${s.slice(0, 20)}`);
    assert.ok(logs.length > 0 && !all.includes(w.publicKey.toBase58()), "logs use short ids, not full wallets");
  });
});

// ---- deploy files ------------------------------------------------------------------------------------------------------------------
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
test("compose: faucet key mounted read-only into zk-faucet only (never the keeper), claims on a named volume, no published ports", () => {
  const c = read("deploy/docker-compose.yml");
  const keeper = c.slice(c.indexOf("  zk-keeper:"), c.indexOf("  zk-faucet:"));
  const faucet = c.slice(c.indexOf("  zk-faucet:"), c.indexOf("\nvolumes:\n  ringside-data"));
  assert.ok(keeper.length > 0 && faucet.length > 0);
  assert.match(faucet, /\/opt\/ringside\/zk-faucet\.json:\/run\/zk\/faucet\.json:ro/);
  assert.match(faucet, /zk-faucet-data:\/data\/zk-faucet/);
  assert.match(faucet, /exec node dist\/zk\/faucet-cli\.js/);
  assert.match(faucet, /profiles: \["zk"\]/);
  assert.match(faucet, /read_only: true/);
  assert.ok(!/zk-keeper\.json/.test(faucet), "the keeper's key (the market authority) is never mounted in the faucet");
  assert.ok(!/zk-faucet\.json|zk-faucet-data/.test(keeper), "the keeper no longer carries the faucet's key or claims");
  assert.ok(!/^\s+ports:/m.test(faucet) && !/^\s+ports:/m.test(keeper), "no ports mapping");
  assert.match(c, /^volumes:[\s\S]*^  zk-faucet-data:/m);
  assert.ok(!/zk-faucet\.json/.test(c.replace(faucet, "")), "faucet key appears only in zk-faucet");
  assert.ok(!/^\s*-\s*"?(\d+:)?8792/m.test(c), "8792 is never published");
});

test("caddy: /zk-faucet/* reverse-proxies to zk-faucet:8792, before the catch-all, without shadowing other routes", () => {
  const c = read("deploy/Caddyfile");
  const i = c.indexOf("handle /zk-faucet/*");
  assert.ok(i > 0 && /reverse_proxy zk-faucet:8792/.test(c.slice(i, i + 300)));
  assert.ok(!/reverse_proxy zk-keeper/.test(c), "nothing is proxied to the keeper");
  assert.ok(i < c.indexOf("try_files {path} /zk-pilot{path}"));
});

test("the keeper process no longer serves the faucet; faucet-cli does", () => {
  const k = read("client/src/zk/keeper-cli.ts"), f = read("client/src/zk/faucet-cli.ts");
  assert.ok(!/createFaucetServer|loadFaucetKeypair|solanaFaucetChain|new Faucet\(/.test(k), "keeper-cli builds no faucet");
  assert.match(f, /createFaucetServer/);
  assert.ok(!/loadKeeperKeypair|--keypair/.test(f), "faucet-cli never reads the keeper's key");
});

test("faucetMint: refuses a faucet key that is a listed market's authority; else ZK_FAUCET_MINT, else the first market's mint", () => {
  const faucet = Keypair.generate().publicKey, auth = Keypair.generate().publicKey, m1 = Keypair.generate().publicKey, env = Keypair.generate().publicKey;
  const markets = [{ id: 1, authority: auth, usdcMint: m1 }, { id: 2, authority: auth, usdcMint: Keypair.generate().publicKey }];
  assert.equal(faucetMint(faucet, markets).toBase58(), m1.toBase58());
  assert.equal(faucetMint(faucet, markets, ` ${env.toBase58()} `).toBase58(), env.toBase58());
  assert.equal(faucetMint(faucet, [], env.toBase58()).toBase58(), env.toBase58(), "a set mint works before any market exists");
  assert.throws(() => faucetMint(faucet, []), /no USDC mint/);
  assert.throws(() => faucetMint(faucet, markets, "not-a-key"), /ZK_FAUCET_MINT is not a valid address/);
  const err = (() => { try { faucetMint(auth, markets, env.toBase58()); } catch (e) { return e; } })();
  assert.ok(err instanceof Error && /market 1's authority/.test(err.message), "the authority key is refused, even with a mint set");
  assert.ok(!err.message.includes(auth.toBase58()), "the error never quotes the key");
});

// ---- I2 / M1 / M2 ---------------------------------------------------------------------------------------------------------------
test("I2: status() shares one in-flight balances fetch and caches it for 15 s (N concurrent + repeated requests: one fetch, i.e. 2 RPC calls)", async () => {
  let t = T0, calls = 0, release;
  const gate = new Promise((r) => { release = r; });
  const chain = fakeChain({ async balances() { calls++; await gate; return { usdc: 5000, sol: 2 }; } });
  const f = new Faucet({ chain, storePath: join(tmp(), "claims.json"), now: () => t, log: () => {}, pollMs: 1, pollTries: 3 });
  const burst = Array.from({ length: 50 }, () => f.status());
  release();
  const rs = await Promise.all(burst);
  assert.equal(calls, 1, "50 concurrent status requests share one fetch");
  assert.ok(rs.every((r) => r.faucetUsdc === 5000 && r.faucetSol === 2 && r.remainingToday === 50));
  t += 14_000;
  for (let i = 0; i < 20; i++) await f.status();
  assert.equal(calls, 1, "repeated requests inside 15 s are served from the cache");
  t += 2_000; // 16 s
  await f.status();
  assert.equal(calls, 2, "after the window one more fetch");
  assert.ok(calls * 2 <= 4);
});

test("I2: remainingToday stays live while balances are cached; a failed fetch is cached only briefly and reports nulls", async () => {
  let t = T0, calls = 0, fail = true;
  const chain = fakeChain({ async balances() { calls++; if (fail) throw new Error("rpc down"); return { usdc: 1, sol: 1 }; } });
  const f = new Faucet({ chain, storePath: join(tmp(), "claims.json"), now: () => t, log: () => {}, pollMs: 1, pollTries: 3 });
  const a = await Promise.all([f.status(), f.status(), f.status()]);
  assert.equal(calls, 1);
  assert.ok(a.every((r) => r.faucetUsdc === null && r.faucetSol === null));
  await f.status(); assert.equal(calls, 1, "a failure is cached for a few seconds, not hammered");
  fail = false; t += 5_000;
  const b = await f.status();
  assert.equal(calls, 2, "a failure is not cached for the full 15 s");
  assert.equal(b.faucetUsdc, 1);
});

test("I2: the claim path still reads fresh balances (a cached 'full' faucet never pays out of an empty one)", async () => {
  const chain = fakeChain(); let calls = 0; const real = chain.balances;
  chain.balances = async () => { calls++; return real(); };
  const f = mk(chain, tmp());
  await f.status();
  await claim(f, Keypair.generate());
  assert.equal(calls, 2);
});

test("M1: an empty faucet logs one line per transition, not per request, and never secrets", async () => {
  const lines = [], chain = fakeChain({ usdc: 0 }), f = mk(chain, tmp(), { log: (m) => lines.push(m) });
  for (let i = 0; i < 5; i++) assert.equal(await err(claim(f, Keypair.generate(), { ip: `9.9.9.${i}` })), "faucet_empty");
  assert.equal(lines.filter((l) => /empty/i.test(l)).length, 1, lines.join("|"));
  chain.usdc = 1_000_000;
  await claim(f, Keypair.generate(), { ip: "8.8.8.8" });
  chain.usdc = 0;
  for (let i = 0; i < 3; i++) await err(claim(f, Keypair.generate(), { ip: `7.7.7.${i}` }));
  assert.equal(lines.filter((l) => /empty/i.test(l)).length, 2, "logged again after it was refilled and emptied again");
  assert.ok(lines.every((l) => !/secret|keypair|[1-9A-HJ-NP-Za-km-z]{60,}/i.test(l)));
});

test("M2: the per-IP limit counts an IPv6 /64 as one address; IPv4 and v4-mapped addresses are unchanged", async () => {
  const f = mk(fakeChain(), tmp());
  const go = (ip) => err(claim(f, Keypair.generate(), { ip }));
  assert.equal(await go("2001:db8:1:2::1"), null);
  assert.equal(await go("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"), null, "same /64, written differently");
  assert.equal(await go("2001:DB8:1:2:abcd::9"), "ip_limit", "third address of one /64 is refused");
  assert.equal(await go("2001:db8:1:3::1"), null, "the next /64 is a different client");
  assert.equal(await go("::ffff:5.6.7.8"), null);
  assert.equal(await go("5.6.7.8"), null);
  assert.equal(await go("5.6.7.8"), "ip_limit", "a v4-mapped address and the plain one are the same client");
  assert.equal(await go("unknown"), null);
});

test("item 10: a balances() that never settles cannot hang status(); it is a failure cached for 3 s", async () => {
  let t = T0, calls = 0, hang = true;
  const chain = fakeChain({ balances() { calls++; return hang ? new Promise(() => {}) : Promise.resolve({ usdc: 7, sol: 1 }); } });
  const f = new Faucet({ chain, storePath: join(tmp(), "claims.json"), now: () => t, log: () => {}, pollMs: 1, pollTries: 3, balancesTimeoutMs: 40 });
  const a = await Promise.all([f.status(), f.status()]);
  assert.equal(calls, 1, "one shared in-flight fetch");
  assert.ok(a.every((r) => r.faucetUsdc === null && r.faucetSol === null && r.remainingToday === 50), "answers without the balances");
  await f.status(); assert.equal(calls, 1, "cached as a failure, like any other failed fetch");
  t += 2_999; await f.status(); assert.equal(calls, 1, "still cached at 2.999 s");
  t += 1; hang = false;
  const b = await f.status();
  assert.equal(calls, 2, "asked again after 3 s: the hung call did not wedge every later status");
  assert.equal(b.faucetUsdc, 7);
});

test("item 10: the default balances() timeout is about 10 s and its timer does not outlive the answer", async () => {
  const src = readFileSync(new URL("../src/zk/faucet.ts", import.meta.url), "utf8");
  assert.match(src, /BALANCES_TIMEOUT_MS = 10_000/);
  assert.match(src, /Promise\.race/);
  let calls = 0;
  const f = mk(fakeChain({ async balances() { calls++; return { usdc: 1, sol: 1 }; } }), tmp());
  await f.status(); await f.status();
  assert.equal(calls, 1);
});

test("item 11: IPv6 forms of an IPv4 address are the IPv4 key; ::1 is its own key", () => {
  for (const ip of ["::ffff:0102:0304", "::FFFF:102:304", "::1.2.3.4", "0:0:0:0:0:ffff:1.2.3.4", "0000:0000:0000:0000:0000:ffff:0102:0304", "::ffff:1.2.3.4", "0:0:0:0:0:0:1.2.3.4", "::ffff:1.2.3.4%eth0", " ::ffff:0102:0304 "])
    assert.equal(ipKey(ip), "1.2.3.4", ip);
  assert.equal(ipKey("1.2.3.4"), "1.2.3.4");
  // only the mapped (::ffff:x) and the dotted (::a.b.c.d) forms are IPv4; other ::/96 hex is an ordinary /64
  assert.equal(ipKey("::0102:0304"), "0000:0000:0000:0000::/64");
  assert.equal(ipKey("::7f00:1"), "0000:0000:0000:0000::/64");
  assert.equal(ipKey("::1"), "::1", "loopback keeps its own key");
  assert.equal(ipKey("0:0:0:0:0:0:0:1"), "::1");
  assert.equal(ipKey("::"), "::");
  assert.notEqual(ipKey("::1"), ipKey("::2:0:0:0"), "::1 is not pooled with the rest of 0000:0000:0000:0000::/64");
  assert.equal(ipKey("2001:db8:1:2::1"), "2001:0db8:0001:0002::/64");
  assert.equal(ipKey("64:ff9b::1.2.3.4"), "0064:ff9b:0000:0000::/64", "NAT64 is an ordinary /64");
  assert.equal(ipKey("2001:db8::ffff:1.2.3.4"), "2001:0db8:0000:0000::/64");
  assert.equal(ipKey("::ffff:999.1.1.1"), "::ffff:999.1.1.1", "not an address: kept as is");
  assert.equal(ipKey("unknown"), "unknown");
});

test("item 11: every spelling of one IPv4 client shares one per-IP quota", async () => {
  const f = mk(fakeChain(), tmp());
  const go = (ip) => err(claim(f, Keypair.generate(), { ip }));
  assert.equal(await go("::ffff:0102:0304"), null);
  assert.equal(await go("::1.2.3.4"), null);
  assert.equal(await go("1.2.3.4"), "ip_limit");
  assert.equal(await go("0:0:0:0:0:ffff:1.2.3.4"), "ip_limit");
  assert.equal(await go("::1"), null); assert.equal(await go("::1"), null); assert.equal(await go("::1"), "ip_limit");
});

test("fix minor 7: the default 10 s balances timer is cleared after a fast answer, and fires into a cached failure when the read hangs", async () => {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const made = [], cleared = new Set();
  let fire = false;
  globalThis.setTimeout = (fn, ms, ...a) => {
    if (ms !== 10_000) return realSet(fn, ms, ...a);
    const h = realSet(fire ? fn : () => {}, fire ? 1 : 60_000, ...a); // a hung read: let the timeout fire at once
    made.push(h); return h;
  };
  globalThis.clearTimeout = (h) => { cleared.add(h); return realClear(h); };
  try {
    let t = T0, calls = 0, hang = false;
    const chain = fakeChain({ balances() { calls++; return hang ? new Promise(() => {}) : Promise.resolve({ usdc: 5, sol: 1 }); } });
    const f = new Faucet({ chain, storePath: join(tmp(), "claims.json"), now: () => t, log: () => {} });
    assert.equal((await f.status()).faucetUsdc, 5);
    assert.equal(made.length, 1);
    assert.ok(cleared.has(made[0]), "the timer is cleared once the balances arrive");
    t += 20_000; hang = true; fire = true;
    const r = await f.status();
    assert.equal(r.faucetUsdc, null, "a hang resolves to the failure answer");
    await f.status(); assert.equal(calls, 2, "and is cached for 3 s");
    t += 3_000; hang = false; assert.equal((await f.status()).faucetUsdc, 5);
  } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
});
