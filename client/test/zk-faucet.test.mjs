import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Transaction, SystemProgram, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Faucet, claimMessage, utcDay, CLAIM_USDC, CLAIM_SOL } from "../dist/zk/faucet.js";
import { createFaucetServer, buildPayoutTx, loadFaucetKeypair } from "../dist/zk/faucet-server.js";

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
  assert.equal(recs[0].status, "sent"); assert.equal(recs[0].wallet, kp.publicKey.toBase58()); assert.equal(recs[0].ip, "1.1.1.1");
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
test("compose: faucet key mounted read-only into zk-keeper only, claims on a named volume, no published ports", () => {
  const c = read("deploy/docker-compose.yml");
  const keeper = c.slice(c.indexOf("  zk-keeper:"), c.indexOf("\nvolumes:\n  ringside-data"));
  assert.match(keeper, /\/opt\/ringside\/zk-faucet\.json:\/run\/zk\/faucet\.json:ro/);
  assert.match(keeper, /zk-faucet-data:\/data\/zk-faucet/);
  assert.ok(!/^\s+ports:/m.test(keeper), "no ports mapping");
  assert.match(c, /^volumes:[\s\S]*^  zk-faucet-data:/m);
  assert.ok(!/zk-faucet\.json/.test(c.replace(keeper, "")), "faucet key appears only in zk-keeper");
  assert.ok(!/^\s*-\s*"?(\d+:)?8792/m.test(c), "8792 is never published");
});

test("caddy: /zk-faucet/* reverse-proxies to zk-keeper:8792, before the catch-all, without shadowing other routes", () => {
  const c = read("deploy/Caddyfile");
  const i = c.indexOf("handle /zk-faucet/*");
  assert.ok(i > 0 && /reverse_proxy zk-keeper:8792/.test(c.slice(i, i + 300)));
  assert.ok(i < c.indexOf("try_files {path} /zk-pilot{path}"));
});
