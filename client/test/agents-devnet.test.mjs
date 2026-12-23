// Every agent and payment service is off unless asked for, and refuses to run against anything but devnet.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { MAINNET_GENESIS_HASH, DEVNET_GENESIS_HASH } from "../dist/cluster.js";
import { SqliteStore } from "../dist/indexer/store.js";
import { createIndexerServer } from "../dist/indexer/server.js";

const dist = (p) => new URL(`../dist/${p}`, import.meta.url).pathname;
const idlPath = new URL("../../target/idl/ringside_zk_perps.json", import.meta.url).pathname;
const tmp = () => mkdtempSync(join(tmpdir(), "agents-devnet-"));
const address = () => Keypair.generate().publicKey.toBase58();

/** A JSON-RPC node that knows its genesis hash (and what a facilitator asks at start). `set(null)` makes the genesis read fail. */
async function node(genesis) {
  const answers = { getIdentity: { identity: "A" }, getMinimumLedgerSlot: 1, getSlot: 1_000, getBlockTime: Math.floor(Date.now() / 1000) - 3 * 86_400, getSignatureStatuses: { context: { slot: 1 }, value: [null] } };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { id, method } = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/json" });
      const result = method === "getGenesisHash" ? genesis : answers[method];
      res.end(JSON.stringify(result === undefined || result === null ? { jsonrpc: "2.0", id, error: { code: -32601, message: "no" } } : { jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${server.address().port}`, set: (g) => { genesis = g; } };
}

const freePort = async () => {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
};

/** Starts an entry point and leaves it running once it prints that it is listening. */
function start(script, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [dist(script)], { env: { PATH: process.env.PATH, RINGSIDE_GENESIS_RECHECK_MS: "50", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => { p.kill("SIGKILL"); reject(new Error(out)); }, 20_000);
    const read = (d) => { out += d; if (/listening on/.test(out)) { clearTimeout(timer); resolve({ kill: () => p.kill("SIGKILL"), out: () => out }); } };
    p.stdout.on("data", read);
    p.stderr.on("data", read);
    p.on("exit", () => { clearTimeout(timer); reject(new Error(out)); });
  });
}

async function until(what, fn) {
  let last;
  for (let i = 0; i < 100; i++) { last = await fn(); if (last) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(what);
}

/** Runs an entry point until it exits or prints that it is listening. */
function run(script, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [dist(script)], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const done = (code) => { clearTimeout(timer); p.kill("SIGKILL"); resolve({ code, out }); };
    const timer = setTimeout(() => done("timeout"), 20_000);
    const read = (d) => { out += d; if (/listening on/.test(out)) done("listening"); };
    p.stdout.on("data", read);
    p.stderr.on("data", read);
    p.on("exit", (code) => done(code));
  });
}

const indexerEnv = (rpc, extra = {}) => ({
  INDEXER_PORT: "0", INDEXER_DB: join(tmp(), "i.db"), HELIUS_WEBHOOK_SECRET: "s".repeat(16), INDEXER_RPC_URL: rpc, ...extra,
});
const issuerEnv = (rpc) => ({ RPC_URL: rpc, ISSUER_KEY_DIR: mkdtempSync(join(tmpdir(), "issuer-keys-")), ISSUER_QUOTE_SECRET: "q".repeat(32), ISSUER_TREASURY: address(),
  ISSUER_FACILITATOR_URL: "http://127.0.0.1:1", ISSUER_FACILITATOR_TOKEN: "t", ISSUER_FEE_PAYER: address(), ISSUER_PUBLIC_URL: "https://c.example/", ISSUER_SINGLE_INSTANCE: "1" });
const agentEnv = () => ({ INDEXER_ZK_PROGRAM_ID: address(), INDEXER_ZK_IDL: idlPath });
const paidEnv = () => ({ INDEXER_PAID_READS: "1", INDEXER_FACILITATOR_URL: "http://127.0.0.1:1", INDEXER_FACILITATOR_TOKEN: "t", INDEXER_TREASURY: address(),
  INDEXER_FEE_PAYER: address(), INDEXER_QUOTE_SECRET: "q".repeat(32), INDEXER_PUBLIC_URL: "https://api.example/", INDEXER_SINGLE_INSTANCE: "1" });

test("the indexer's read API, hosted MCP and paid reads refuse to start on anything but devnet", async () => {
  for (const [genesis, name] of [[MAINNET_GENESIS_HASH, "mainnet"], ["11111111111111111111111111111111", "unknown"]]) {
    const n = await node(genesis);
    try {
      for (const extra of [{}, { INDEXER_HOSTED_MCP: "1" }, paidEnv()]) {
        const r = await run("indexer/main.js", indexerEnv(n.url, { ...agentEnv(), ...extra }));
        assert.equal(r.code, 1, `${name} ${Object.keys(extra)}: ${r.out}`);
        assert.match(r.out, /devnet only/);
      }
    } finally { n.server.close(); }
  }
});

test("on devnet they start; a declared cluster other than devnet is refused; without them the indexer runs on any cluster", async () => {
  const dev = await node(DEVNET_GENESIS_HASH), main = await node(MAINNET_GENESIS_HASH);
  try {
    assert.equal((await run("indexer/main.js", indexerEnv(dev.url, { ...agentEnv(), INDEXER_HOSTED_MCP: "1", ...paidEnv() }))).code, "listening");
    for (const extra of [{}, { INDEXER_HOSTED_MCP: "1" }]) {
      const r = await run("indexer/main.js", indexerEnv(dev.url, { ...agentEnv(), ...extra, INDEXER_CLUSTER: "mainnet" }));
      assert.equal(r.code, 1, r.out);
    }
    assert.equal((await run("indexer/main.js", indexerEnv(main.url))).code, "listening");
  } finally { dev.server.close(); main.server.close(); }
});

test("asking for the hosted MCP or paid reads without the read API is an error, not silently off", async () => {
  for (const extra of [{ INDEXER_HOSTED_MCP: "1" }, paidEnv()]) {
    const r = await run("indexer/main.js", indexerEnv("", extra));
    assert.equal(r.code, 1, r.out);
  }
});

test("off by default: an indexer with no agent settings serves no agent path", async () => {
  const server = createIndexerServer({ store: new SqliteStore(":memory:"), webhookSecret: "s" });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ["/agent/markets", "/agent/markets/1", "/llms.txt", "/agent/openapi.json"]) assert.equal((await fetch(base + path)).status, 404, path);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status, 405);
  } finally { server.close(); }
});

test("the facilitator and the credit issuer refuse a mainnet RPC", async () => {
  const n = await node(MAINNET_GENESIS_HASH);
  const dir = tmp();
  try {
    const f = await run("facilitator.js", { RPC_URL: n.url, FACILITATOR_KEYPAIR_PATH: join(dir, "k.json"), FACILITATOR_TREASURY: address(), FACILITATOR_TREASURY_USDC: address() });
    assert.equal(f.code, 1, f.out);
    assert.match(f.out, /devnet only/);
    const i = await run("credits/issuer.js", { RPC_URL: n.url, ISSUER_KEY_DIR: dir, ISSUER_QUOTE_SECRET: "q".repeat(32), ISSUER_TREASURY: address(),
      ISSUER_FACILITATOR_URL: "http://127.0.0.1:1", ISSUER_FACILITATOR_TOKEN: "t", ISSUER_FEE_PAYER: address(), ISSUER_PUBLIC_URL: "https://c.example/" });
    assert.equal(i.code, 1, i.out);
    assert.match(i.out, /devnet only/);
  } finally { n.server.close(); }
});

test("the kit's MCP process refuses a mainnet RPC and a mainnet secrets file", async () => {
  const main = await node(MAINNET_GENESIS_HASH), dev = await node(DEVNET_GENESIS_HASH);
  const dir = tmp(), work = tmp();
  try {
    for (const [cluster, rpc] of [["devnet", main.url], ["mainnet", dev.url]]) {
      const file = join(dir, `${cluster}.json`);
      writeFileSync(file, JSON.stringify({ cluster, rpc, programId: address(), keypair: [...Keypair.generate().secretKey], markets: [1], zkDir: dir, idlPath,
        guard: { maxCollateralPerOpen: "1", maxOpensPerDay: 1, maxOpenCollateral: "1" } }), { mode: 0o600 });
      const r = await run("agent/mcp-cli.js", { RINGSIDE_AGENT_SECRETS: file, PWD: work });
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /devnet only/);
    }
  } finally { main.server.close(); dev.server.close(); }
});

test("off by default: no deploy compose profile runs an agent or payment service", () => {
  const compose = readFileSync(new URL("../../deploy/docker-compose.yml", import.meta.url), "utf8");
  assert.doesNotMatch(compose, /facilitator|issuer|INDEXER_|mcp-cli|indexer\/main/i);
});

test("the kit's process needs a market list and a whole guard, and says when no authority is set", async () => {
  const dev = await node(DEVNET_GENESIS_HASH);
  try {
    const good = {
      cluster: "devnet", rpc: dev.url, programId: address(), keypair: [...Keypair.generate().secretKey], markets: [1], zkDir: tmp(), idlPath,
      guard: { maxCollateralPerOpen: "1", maxOpensPerDay: 1, maxOpenCollateral: "1" },
    };
    const start = async (s) => {
      const file = join(tmp(), "secrets.json");
      writeFileSync(file, JSON.stringify(s), { mode: 0o600 });
      return run("agent/mcp-cli.js", { RINGSIDE_AGENT_SECRETS: file });
    };
    const ok = await start(good);
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /authority/);
    assert.doesNotMatch((await start({ ...good, authority: address() })).out, /authority/);
    for (const [bad, why] of [[{ markets: undefined }, /markets/], [{ markets: [] }, /markets/], [{ guard: { maxCollateralPerOpen: "1", maxOpenCollateral: "1" } }, /guard/]]) {
      const r = await start({ ...good, ...bad });
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, why);
    }
  } finally { dev.server.close(); }
});

test("a failed genesis read at start disables only the agent features of the indexer, and a later change of cluster disables them again", async () => {
  const n = await node(null), port = await freePort(), base = `http://127.0.0.1:${port}`;
  const p = await start("indexer/main.js", indexerEnv(n.url, { ...agentEnv(), INDEXER_HOSTED_MCP: "1", INDEXER_PORT: String(port) }));
  const status = async (path, init) => (await fetch(base + path, init)).status;
  const mcp = () => status("/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
  try {
    assert.equal(await status("/health"), 200);
    assert.deepEqual([await status("/llms.txt"), await status("/agent/markets"), await mcp()], [503, 503, 503]);
    n.set(DEVNET_GENESIS_HASH);
    await until("the agent API comes up", async () => (await status("/llms.txt")) === 200);
    const r = await fetch(base + "/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    assert.equal(r.status, 200, await r.text());
    n.set(MAINNET_GENESIS_HASH);
    await until("the agent API goes off", async () => (await status("/llms.txt")) === 503);
    assert.equal(await status("/health"), 200);
  } finally { p.kill(); n.server.close(); }
});

test("the facilitator and the credit issuer stop serving when the RPC stops being devnet", async () => {
  const n = await node(DEVNET_GENESIS_HASH), dir = tmp(), fport = await freePort(), iport = await freePort();
  writeFileSync(join(dir, "k.json"), JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  const f = await start("facilitator.js", { RPC_URL: n.url, FACILITATOR_KEYPAIR_PATH: join(dir, "k.json"), FACILITATOR_TREASURY: address(), FACILITATOR_TREASURY_USDC: address(),
    FACILITATOR_ALLOW_ANON: "1", FACILITATOR_SINGLE_INSTANCE: "1", FACILITATOR_STATE_FILE: join(dir, "state.json"), FACILITATOR_PORT: String(fport) });
  const i = await start("credits/issuer.js", { ...issuerEnv(n.url), ISSUER_PORT: String(iport) }).catch((e) => { f.kill(); n.server.close(); throw e; });
  const health = async () => (await fetch(`http://127.0.0.1:${fport}/health`)).json();
  const buy = async () => (await fetch(`http://127.0.0.1:${iport}/credits/buy`, { method: "POST", body: "{}" })).status;
  try {
    assert.equal((await health()).disabled, false);
    assert.notEqual(await buy(), 503);
    n.set(MAINNET_GENESIS_HASH);
    await until("the facilitator is disabled", async () => (await health()).disabled === true);
    await until("the issuer refuses", async () => (await buy()) === 503);
  } finally { f.kill(); i.kill(); n.server.close(); }
});

test("the credit issuer's default port is its own", async () => {
  const n = await node(DEVNET_GENESIS_HASH);
  const p = await start("credits/issuer.js", issuerEnv(n.url));
  try {
    assert.match(p.out(), /listening on :8794/);
  } finally { p.kill(); n.server.close(); }
});
