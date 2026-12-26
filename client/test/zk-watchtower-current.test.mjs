// The watchtower against the program as it is now: BLS12-381 proofs, openings bound to the memo's nonce, positions opened under other
// proofs, and everything that keeps it off until it is configured.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider } from "@coral-xyz/anchor";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { commitment } from "../dist/zk/commit.js";
import { sealMemo } from "../dist/zk/memo.js";
import { positionOpening } from "../dist/zk/opening.js";
import { deriveKeys } from "../dist/zk/keys.js";
import { proofOfIdl, proofOfVkRs } from "../dist/zk/proofid.js";
import { vkeySetFingerprint } from "../dist/zk/watchtower-vkeys.js";
import { prove, terminateProver } from "../dist/zk/prove.js";
import { zkProgram, refresherPda } from "../dist/zk/program.js";
import { vkPieces } from "../dist/zk/vkbytes.js";
import { BuildError, buildLadder, signedUpload } from "../dist/zk/ladder-builder.js";
import { encodeLadder, ladderCentres, ladderHash, ladderRanges, maxStepBps, uploadMessage, decodeLadder } from "../dist/zk/ladder.js";
import { MemoryLadderStore } from "../dist/zk/watchtower-store.js";
import { checkUpload } from "../dist/zk/watchtower-api.js";
import { refreshVerifier } from "../dist/zk/watchtower-verify.js";
import { RefreshBackoff, fmaxFor, planWatch } from "../dist/zk/watchtower.js";
import { operatorConditions, runWatchPass } from "../dist/zk/watchtower-service.js";
import { readWatched } from "../dist/zk/watchtower-chain.js";
import { planSelf } from "../dist/zk/watchtower-self.js";
import { RefreshLog } from "../dist/zk/watchtower-log.js";
import { initialState, reduce, watchtowerWarning } from "../dist/zk/page/state.js";
import { COPY } from "../dist/zk/page/copy.js";
import { vkToProgram } from "../../zk/spec/bls12381.mjs";
import { vkeySetHash } from "../../zk/scripts/vk-common.mjs";

after(() => terminateProver());

const root = (p) => new URL(`../../${p}`, import.meta.url);
const text = (p) => readFileSync(root(p), "utf8");
const json = (p) => JSON.parse(text(p));
const idl = json("target/idl/ringside_zk_perps.json");
const vkey = json("zk/spec/vkeys/refresh_vkey.json");
const fx = json("tests/fixtures/zk/refresh_ok.json");
const PROOF = proofOfIdl(idl);
const bytes = (a) => Uint8Array.from(a);
const be32 = (x) => Uint8Array.from(Buffer.from(x.toString(16).padStart(64, "0"), "hex"));
const key = (n) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n) & 0xff));

const Q64 = 1n << 64n;
const NOW = 1_800_000_000;
const MAX_RATE = 100_000_000n, LIFETIME = 86_400, SLACK = 120;
const FMAX = fmaxFor(MAX_RATE, LIFETIME) + fmaxFor(MAX_RATE, SLACK);
const ownerKp = Keypair.fromSeed(new Uint8Array(32).fill(7));
const OWNER = ownerKp.publicKey, PROGRAM = key(1), MARKET = key(2), ACCOUNT = key(3), WT = key(5);
const C = 1_000_000_000n, N = 2_000_000_000n, E = Q64;
const keys = await deriveKeys(new Uint8Array(64).fill(9));
const memo = sealMemo(keys.memoKey, ACCOUNT, { side: 0, N, tierIndex: 0, widthBps: 2500 });
const opening = await positionOpening(keys, ACCOUNT, memo);
const CM = be32(await commitment(opening.posSecret, 0n, N, opening.salt));
const range = () => ladderRanges(E, 2500, maxStepBps(2500), 1000)[5];
const sign = (m) => ed25519.sign(m, ownerKp.secretKey.subarray(0, 32));
const fake = () => ({ a: new Uint8Array(48), b: new Uint8Array(96), c: new Uint8Array(48) });

const current = () => ({ proofVersion: PROOF.version, keysFingerprint: [...Buffer.from(PROOF.fingerprint, "hex")] });
const older = () => ({ proofVersion: 0, keysFingerprint: new Array(8).fill(0) });
const otherKeys = () => ({ proofVersion: PROOF.version, keysFingerprint: new Array(8).fill(1) });

const account = (over = {}) => ({
  address: ACCOUNT, owner: OWNER, market: MARKET, accountId: 7n, status: "Open", seq: 1n, commitment: Uint8Array.from(CM), paramsVersion: 1,
  rangeWidthsBps: [1500, 2500, 4000], ...range(), rangeExpiry: NOW + 600, outOfRangeSince: 0, rangeLifetimeSecs: LIFETIME,
  refreshSlackSecs: SLACK, collateral: C, entryQ64: E, fundingSnapshot: 0n, maintBps: 1000, memo, ...current(), ...over,
});
const market = () => ({ address: MARKET, id: 1, mark: E, ratePerHour: 0n, maxRatePerHour: MAX_RATE, fundingIndex: 0n, lastFundingTs: NOW - 5 });
const entry = () => ({ refresher: WT, commitment: Uint8Array.from(CM) });
const state = (over) => ({ account: account(over), entry: entry(), market: market() });

function ladder(over = {}) {
  const n = ladderCentres(E, 2500, maxStepBps(2500), 1000).length;
  return {
    version: 2, kind: 0, cluster: "devnet", programId: PROGRAM, market: MARKET, account: ACCOUNT, owner: OWNER, watchtower: WT, commitment: CM,
    paramsVersion: 1, widthBps: 2500, stepBps: maxStepBps(2500), bandBps: 1000, depth: 1, firstSeq: 1n, anchor: E, iProof: 0n, fmax: FMAX,
    proofs: [Array.from({ length: n }, fake)], ...over,
  };
}
const signed = (l) => {
  const enc = encodeLadder(l);
  return [enc, NOW, Buffer.from(sign(uploadMessage(l, ladderHash(enc), NOW))).toString("base64")];
};
function deps(over = {}) {
  const seen = { verified: 0, spent: 0 };
  return {
    seen,
    config: { cluster: "devnet", programId: PROGRAM, watchtower: WT, proof: PROOF },
    store: over.store ?? new MemoryLadderStore(),
    chain: { load: async () => state(over.account) },
    verify: async () => { seen.verified++; return true; },
    now: () => NOW,
    credits: { perUpload: 1, verifier: { check: () => ({ ok: true }), spend: async () => { seen.spent++; return { ok: true }; } } },
  };
}

test("the committed IDL names the proofs the program accepts", () => {
  assert.ok(PROOF, "PROOF_VERSION and KEYS_FINGERPRINT");
});

// ---- positions opened under other proofs ------------------------------------------------------------------------------------------

test("outdated: the planner never plans a refresh for a position opened under other proofs, and drops its ladder", () => {
  const watched = (over) => [{ ladder: ladder(), hash: "h", ...state(over) }];
  assert.equal(planWatch({ watchtower: WT, proof: PROOF, now: NOW, watched: watched() })[0].kind, "refresh");
  for (const over of [older(), otherKeys()]) {
    for (const status of ["Open", "PendingClose"]) {
      const [a] = planWatch({ watchtower: WT, proof: PROOF, now: NOW, watched: watched({ ...over, status }) });
      assert.deepEqual([a.kind, a.reason], ["drop", "outdated"]);
    }
  }
});

test("outdated: a pass sends nothing, tells the owner and the operator, and logs the reason", async () => {
  const store = new MemoryLadderStore();
  store.put(encodeLadder(ladder()), NOW);
  const notices = [], sent = [], refreshLog = new RefreshLog({ now: () => NOW });
  const deps = {
    store, watchtower: WT, proof: PROOF, backoff: new RefreshBackoff(), refreshLog,
    read: async () => ({ slot: (slot += 100), now: NOW, states: new Map([[ACCOUNT.toBase58(), state(older())]]) }),
    send: async (a) => { sent.push(a); }, notify: (n) => { notices.push(n); },
  };
  // A drop needs three reads, 150 slots from first to last; the ladder is then set aside.
  let slot = 0, r;
  const told = new Set();
  for (let i = 0; i < 3; i++) r = await runWatchPass(deps, told);
  assert.equal(sent.length, 0);
  assert.equal(store.size(), 0);
  assert.equal(store.aside(ACCOUNT).reason, "outdated");
  assert.deepEqual(notices.map((n) => n.reason), ["outdated"]);
  assert.deepEqual(refreshLog.page().lines.map((l) => [l.kind, l.reason]), [["drop", "outdated"]]);
  assert.equal(r.outdated.length, 1);
  const c = operatorConditions(r, { backoff: new RefreshBackoff(), covered: [], nowMs: 0, events: new Map() });
  assert.ok(c.some((x) => x.active && x.key.startsWith("outdated:") && /other proofs/.test(x.message)));
});

test("outdated: an upload is refused by name, before any proof check or credit", async () => {
  for (const over of [older(), otherKeys()]) {
    const d = deps({ account: over });
    const r = await checkUpload(...signed(ladder()), d, undefined, "credit-1");
    assert.deepEqual(r, { ok: false, status: 409, error: "outdated" });
    assert.deepEqual(d.seen, { verified: 0, spent: 0 });
    assert.equal(d.store.size(), 0);
  }
});

test("outdated: sending a held ladder again costs nothing once the position is outdated", async () => {
  const d = deps();
  assert.equal((await checkUpload(...signed(ladder()), d, undefined, "credit-1")).ok, true);
  assert.equal(d.seen.spent, 1);
  d.chain.load = async () => state(older());
  assert.equal((await checkUpload(...signed(ladder()), d, undefined, "credit-2")).error, "outdated");
  assert.equal(d.seen.spent, 1);
});

test("outdated: the builder proves nothing for it, and the self-hosted runner reports it", async () => {
  let proved = 0;
  await assert.rejects(build({ account: older() }, async () => { proved++; return fake(); }), (e) => e instanceof BuildError && e.code === "outdated");
  assert.equal(proved, 0);
  const o = { account: ACCOUNT, market: MARKET, posSecret: opening.posSecret, salt: opening.salt, side: 0, N };
  assert.equal(planSelf(o, state(), [WT], NOW, undefined, PROOF).kind, "refresh");
  assert.deepEqual(planSelf(o, state(older()), [WT], NOW, undefined, PROOF), { kind: "alert", account: ACCOUNT, reason: "outdated" });
});

test("outdated: the chain read takes the proof version and fingerprint from a real 563-byte account", async () => {
  const program = zkProgram(new AnchorProvider({}, {}, {}), PROGRAM, idl);
  const coder = program.coder.accounts;
  const name = program.idl.accounts.find((x) => x.name.toLowerCase() === "zkaccount").name;
  const def = program.idl.types.find((t) => t.name.toLowerCase() === "zkaccount");
  const { BN } = (await import("@coral-xyz/anchor")).default;
  const zero = (t) => t === "pubkey" ? PublicKey.default : t === "bool" ? false : typeof t === "string" ? (/^[ui](8|16|32)$/.test(t) ? 0 : new BN(0))
    : t.array ? Array.from({ length: t.array[1] }, () => zero(t.array[0])) : { open: {} };
  const raw = Object.fromEntries(def.type.fields.map((f) => [f.name, zero(f.type)]));
  Object.assign(raw, { owner: OWNER, market: MARKET, commitment: [...CM], proofVersion: 1, keysFingerprint: [1, 2, 3, 4, 5, 6, 7, 8] });
  const data = await coder.encode(name, raw);
  assert.equal(data.length, 563);
  const conn = {
    getMultipleAccountsInfo: async (ks) => ks.map((k) => (k.equals(ACCOUNT) ? { owner: PROGRAM, data } : null)),
    getSlot: async () => 1, getBlockTime: async () => NOW,
  };
  const { states } = await readWatched(conn, program, [{ account: ACCOUNT, market: MARKET }]);
  const a = states.get(ACCOUNT.toBase58()).account;
  assert.equal(a.proofVersion, 1);
  assert.deepEqual([...a.keysFingerprint], [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(refresherPda(PROGRAM, ACCOUNT));
});

// ---- openings ----------------------------------------------------------------------------------------------------------------------

function build(over = {}, proveFn) {
  return buildLadder(
    { keys, side: 0, N, C, E, Isnap: 0n, account: ACCOUNT, owner: OWNER },
    { cluster: "devnet", programId: PROGRAM, watchtower: WT, proof: PROOF, market: market(), account: account(over.account) },
    { prove: proveFn, depth: 1, now: NOW, confirmUnknownBucket: () => true },
  );
}

test("the builder takes the opening from the account's own memo", async () => {
  const witnesses = [];
  await build({}, async (w) => { witnesses.push(w); return fake(); });
  assert.ok(witnesses.length > 0);
  assert.ok(witnesses.every((w) => w.salt === opening.salt.toString() && w.ownerSecret === opening.posSecret.toString()));
});

test("the builder proves nothing when the account's memo does not open its commitment", async () => {
  // Same position values sealed again: another nonce, so another salt than the one committed on chain.
  const resealed = sealMemo(keys.memoKey, ACCOUNT, { side: 0, N, tierIndex: 0, widthBps: 2500 });
  let proved = 0;
  await assert.rejects(build({ account: { memo: resealed } }, async () => { proved++; return fake(); }), (e) => e instanceof BuildError && e.code === "opening");
  assert.equal(proved, 0);
});

// ---- BLS12-381 ---------------------------------------------------------------------------------------------------------------------

const I = fx.meta.inputs;
const FIXTURE = { a: bytes(fx.proof_a), b: bytes(fx.proof_b), c: bytes(fx.proof_c) };
const FIXTURE_PUB = {
  commitment: bytes(fx.public[0]), c: BigInt(I.C), e: BigInt(I.E), iSnap: 0n, iNow: 0n, fmax: BigInt(I.Fmax), lo: BigInt(I.lo), hi: BigInt(I.hi),
  maintBps: 1000, account: new PublicKey(fx.meta.keys.account), owner: new PublicKey(fx.meta.keys.owner), seq: 1n, paramsVersion: 1,
};

test("the verifier takes only the program's proof encoding", async () => {
  const v = refreshVerifier(vkey);
  assert.equal(await v(FIXTURE, FIXTURE_PUB), true);
  const flip = (p, i, mask) => { const u = Uint8Array.from(p); u[i] ^= mask; return u; };
  assert.equal(await v({ ...FIXTURE, a: flip(FIXTURE.a, 0, 0x20) }, FIXTURE_PUB), false, "A not negated");
  assert.equal(await v({ ...FIXTURE, a: flip(FIXTURE.a, 0, 0x80) }, FIXTURE_PUB), false, "no compression flag");
  assert.equal(await v({ ...FIXTURE, b: flip(FIXTURE.b, 0, 0x80) }, FIXTURE_PUB), false, "no compression flag on B");
  assert.equal(await v({ a: new Uint8Array(64), b: new Uint8Array(128), c: new Uint8Array(64) }, FIXTURE_PUB), false, "old sizes");
});

test("the verifier refuses to start on a key for another curve", () => {
  assert.throws(() => refreshVerifier({ ...vkey, curve: "bn128" }), /bls12381/);
  assert.throws(() => refreshVerifier({ ...vkey, nPublic: 14 }), /15/);
});

test("the key the watchtower verifies with is the one built into the program", () => {
  const piece = (n) => Buffer.from(vkPieces(text("programs/ringside_zk_perps/src/vk.rs")).find((p) => p.name === `REFRESH_VK.${n}`).bytes);
  const k = vkToProgram(vkey);
  for (const f of ["alpha_g1", "beta_g2", "gamma_g2", "delta_g2"]) assert.deepEqual(Buffer.from(k[f]), piece(f), f);
  assert.deepEqual(Buffer.concat(k.ic.map((x) => Buffer.from(x))), piece("ic"));
  assert.match(text("deploy/Dockerfile"), /^COPY zk\/spec\/vkeys\/refresh_vkey\.json \/app\/zk\/refresh_vkey\.json$/m);
});

const zkFile = (p) => fileURLToPath(root(`zk/build/${p}`));
const FILES = { wasm: zkFile("refresh_js/refresh.wasm"), zkey: zkFile("refresh_final.zkey") };

test("real proofs: a ladder built on this device is stored by the watchtower's real verifier", { skip: !existsSync(FILES.zkey) && "no proving files in zk/build" }, async () => {
  const l = await build({}, async (w) => { const p = await prove("refresh", w, FILES); return { a: p.a, b: p.b, c: p.c }; });
  const up = await signedUpload(l, async (m) => sign(m), NOW);
  assert.equal(decodeLadder(up.bytes).proofs[0].length, l.proofs[0].length);
  const d = { ...deps(), verify: refreshVerifier(vkey), credits: undefined };
  const r = await checkUpload(up.bytes, NOW, up.headers["x-ringside-signature"], d);
  assert.equal(r.ok, true, r.error);
});

// ---- off until configured ------------------------------------------------------------------------------------------------------------

test("off by default: the page warns about watchtower cover only when the build names a watchtower", () => {
  const view = {
    markQ64: 100n * Q64, fundingIndex: 0n, maxLev: 5, maintBps: 1000, maxNotional: 50_000_000_000n, bandBps: 100,
    tiers: [100_000_000n, 1_000_000_000n, 10_000_000_000n], openFee: 1_000_000n, rangeWidthsBps: [1500, 2500, 4000],
    forfeitPenaltyBps: 1000, closeFee: 500_000n, rangeLifetimeSecs: 86_400, maxRatePerHour: 100_000_000n, refreshSlackSecs: 600,
  };
  let s = reduce(initialState({ ok: true }), { type: "connected", address: "Trader1" });
  s = reduce(s, { type: "keys-ready" });
  s = reduce(s, { type: "market", market: view, slot: 1_000, now: 10_000 });
  s = reduce(s, { type: "form", patch: { side: 0, leverage: 5, widthIndex: 1 } });
  assert.equal(watchtowerWarning(s, false), null);
  assert.equal(watchtowerWarning(s, true), COPY.watchtowerNoCover);
  assert.equal(watchtowerWarning(reduce(s, { type: "form", patch: { leverage: 1 } }), true), null);
  const main = text("client/app/private/main.ts");
  assert.match(main, /const watchtowerConfigured = \(\(import\.meta\.env\.VITE_ZK_WATCHTOWER \?\? ""\) as string\)\.trim\(\) === "1";/);
  assert.match(main, /mount\([^\n]*watchtowerConfigured[,)]/);
  const viewTs = text("client/app/private/view.ts");
  assert.match(viewTs, /watchtowerWarning\(s, watchtowerConfigured\)/);
  assert.ok(!/COPY\.watchtowerNoCover|watchtowerCover\(/.test(viewTs), "the view shows the warning only through watchtowerWarning");
});

const service = () => {
  const c = text("deploy/docker-compose.yml");
  const at = c.indexOf("\n  zk-watchtower:\n");
  return c.slice(at, c.indexOf("\nvolumes:\n", at));
};

test("off by default: the compose service is behind its own profile, publishes nothing and is locked down like the others", () => {
  const s = service();
  for (const line of [
    'profiles: ["watchtower"]', "read_only: true", "cap_drop: [ALL]", 'security_opt: ["no-new-privileges:true"]', "restart: unless-stopped", "logging: *logging",
  ]) assert.ok(s.includes(line), line);
  assert.match(s, /^ {4}mem_limit: \d+m$/m);
  assert.match(s, /^ {4}pids_limit: \d+$/m);
  assert.match(s, /healthcheck:[\s\S]*watchtower-cli/);
  assert.ok(!/^ {4}(ports|cap_add|privileged|user):/m.test(s));
  const d = text("deploy/Dockerfile");
  const stage = d.slice(d.indexOf("AS zk-keeper"), d.indexOf("AS web"));
  assert.equal(stage.match(/^USER \w+$/gm).at(-1), "USER node", "non-root");
  assert.match(text("deploy/zk.env.example"), /^#ZK_WATCHTOWER=1$/m);
  assert.ok(!/^\s*ZK_WATCHTOWER\w*=/m.test(text("deploy/zk.env.example")), "every watchtower setting is commented out");
});

test("no other profile starts the watchtower, and every documented command names its profile", () => {
  const compose = text("deploy/docker-compose.yml");
  assert.equal(compose.match(/^ {4}profiles: \[[^\]]*"watchtower"[^\]]*\]$/gm).length, 1, "one service in the watchtower profile");
  assert.match(service(), /^ {4}profiles: \["watchtower"\]$/m, "and in no other");
  for (const p of ["deploy/docker-compose.yml", "deploy/zk.env.example", "docs/watchtower.md", "docs/zk-devnet.md"]) {
    for (const [command] of text(p).matchAll(/docker compose [^`\n]*zk-watchtower[^`\n]*/g)) {
      if (/ (up|down|stop|build|pull|run|create|start) /.test(command)) assert.match(command, /--profile watchtower /, `${p}: ${command}`);
    }
  }
  assert.match(text("docs/watchtower.md"), /docker compose --profile watchtower up -d zk-watchtower/);
});

test("a missing key file stops the container being created instead of becoming a directory", () => {
  const s = service();
  assert.match(s, /- type: bind\n {8}source: \/opt\/ringside\/zk-watchtower\.json\n {8}target: \/run\/zk\/watchtower\.json\n {8}read_only: true\n {8}bind:\n {10}create_host_path: false\n/);
  assert.ok(!/- \/opt\/ringside\//.test(s), "no short-form host mount, which creates what is missing");
});

const CIRCUITS = ["open", "refresh", "settle"];
const vkeys = () => Object.fromEntries(CIRCUITS.map((c) => [c, json(`zk/spec/vkeys/${c}_vkey.json`)]));

test("the key fingerprint is the one the key scripts, vk.rs and the IDL name", () => {
  const k = vkeys();
  const got = vkeySetFingerprint(k.open, k.refresh, k.settle);
  assert.equal(got, vkeySetHash(fileURLToPath(root("zk/spec/vkeys"))).slice(0, 16));
  assert.equal(got, proofOfVkRs(text("programs/ringside_zk_perps/src/vk.rs")).fingerprint);
  assert.equal(got, PROOF.fingerprint);
});

test("the image holds all three keys the fingerprint covers", () => {
  const d = text("deploy/Dockerfile");
  for (const c of CIRCUITS) assert.match(d, new RegExp(`^COPY zk/spec/vkeys/${c}_vkey\\.json /app/zk/${c}_vkey\\.json$`, "m"));
});

/** Starts the service on a key folder and an IDL laid out as in the image. */
async function startWith({ keys = vkeys(), idlFile = idl } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wt-keys-"));
  try {
    writeFileSync(join(dir, "key.json"), JSON.stringify([...Keypair.generate().secretKey]));
    writeFileSync(join(dir, "idl.json"), JSON.stringify(idlFile));
    for (const [c, k] of Object.entries(keys)) writeFileSync(join(dir, `${c}_vkey.json`), JSON.stringify(k));
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const env = {
      ZK_WATCHTOWER: "1", ZK_WATCHTOWER_KEYPAIR: join(dir, "key.json"), ZK_WATCHTOWER_DATA: join(dir, "data"),
      ZK_WATCHTOWER_VKEY: join(dir, "refresh_vkey.json"), ZK_WATCHTOWER_PORT: String(port), ZK_WATCHTOWER_HEALTH_PORT: String(port + 1),
    };
    return await run(env, ["--rpc", "http://127.0.0.1:1", "--program", PROGRAM.toBase58(), "--idl", join(dir, "idl.json")], /watchtower up/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const refused = (r, why) => {
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, why);
  assert.ok(!/watchtower up/.test(r.out));
};

test("the service starts on the keys its IDL names", async () => {
  const r = await startWith();
  assert.match(r.out, /watchtower up/);
});

test("the service will not start when any one of the three keys is not the IDL's", async () => {
  for (const c of CIRCUITS) {
    const keys = vkeys();
    keys[c] = { ...keys[c], vk_delta_2: keys[c].vk_gamma_2 };
    refused(await startWith({ keys }), /verifying keys .* are not the ones the IDL names/);
  }
});

test("the service will not start when the IDL names another fingerprint, or a key is missing", async () => {
  const other = { ...idl, constants: idl.constants.map((x) => (x.name === "KEYS_FINGERPRINT" ? { ...x, value: "[1, 1, 1, 1, 1, 1, 1, 1]" } : x)) };
  refused(await startWith({ idlFile: other }), /verifying keys .* are not the ones the IDL names/);
  const { open: _, ...rest } = vkeys();
  refused(await startWith({ keys: rest }), /open_vkey\.json/);
});

const cli = fileURLToPath(new URL("../dist/zk/watchtower-cli.js", import.meta.url));
/** Runs the service until it exits or says `until`. */
function run(env, args, until) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH, ...env } });
    let out = "";
    const done = (code) => { clearTimeout(t); p.kill("SIGKILL"); resolve({ code, out }); };
    const on = (d) => { out += d; if (until?.test(out)) done(null); };
    p.stdout.on("data", on); p.stderr.on("data", on);
    p.on("exit", (code) => done(code));
    const t = setTimeout(() => done("timeout"), 20_000);
  });
}

test("off by default: without ZK_WATCHTOWER=1 the service idles and reads no key", async () => {
  const r = await run({ ZK_WATCHTOWER_KEYPAIR: "/nonexistent/key.json" }, ["--rpc", "http://127.0.0.1:1", "--program", PROGRAM.toBase58()], /watchtower off/);
  assert.match(r.out, /watchtower off/);
  assert.ok(!/nonexistent|keypair file/.test(r.out));
});

test("the service will not start on an IDL that does not say which proofs the program accepts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-idl-"));
  try {
    writeFileSync(join(dir, "key.json"), JSON.stringify([...Keypair.generate().secretKey]));
    writeFileSync(join(dir, "idl.json"), JSON.stringify({ ...idl, constants: [] }));
    const env = {
      ZK_WATCHTOWER: "1", ZK_WATCHTOWER_KEYPAIR: join(dir, "key.json"), ZK_WATCHTOWER_DATA: join(dir, "data"),
      ZK_WATCHTOWER_VKEY: fileURLToPath(root("zk/spec/vkeys/refresh_vkey.json")),
    };
    const r = await run(env, ["--rpc", "http://127.0.0.1:1", "--program", PROGRAM.toBase58(), "--idl", join(dir, "idl.json")], /watchtower up/);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /which proofs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the self-hosted runner's default proving files are the ones zk/build holds", () => {
  const src = text("client/src/zk/watchtower-self-cli.ts");
  assert.match(src, /zk\/build\/refresh_final\.zkey/);
  assert.match(src, /zk\/build\/refresh_js\/refresh\.wasm/);
});
