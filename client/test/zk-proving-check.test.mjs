// The page's proving files against the repository's verifying keys (scripts/zk-proving-check.mjs). No real keys are needed: a proving key's
// verifying key is read from its header and IC sections alone, so a file holding just those is written here from the committed vkeys.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildBls12381, buildBn128 } from "ffjavascript";
import { provingProblems } from "../scripts/zk-proving-check.mjs";

const specDir = fileURLToPath(new URL("../../zk/spec", import.meta.url));
const CIRCUITS = ["open", "refresh", "settle"];
const vkey = (c) => JSON.parse(readFileSync(join(specDir, `vkeys/${c}_vkey.json`), "utf8"));
const scratch = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "proving-")); scratch.push(d); return d; };
after(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));
/** The committed vkeys without build-hashes.json: the wasm here is a stand-in, and its hash check has its own test below. */
const keysOnly = () => {
  const spec = tmp();
  mkdirSync(join(spec, "vkeys"));
  for (const c of CIRCUITS) copyFileSync(join(specDir, `vkeys/${c}_vkey.json`), join(spec, `vkeys/${c}_vkey.json`));
  return spec;
};

/** The header and IC sections of a Groth16 zkey that give `vk` on `curve`. */
async function zkeyOf(vk, curve) {
  const big = (x) => (Array.isArray(x) ? x.map(big) : BigInt(x));
  const { G1, G2 } = curve;
  const n8q = G1.F.n8, n8r = curve.Fr.n8;
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const le = (n, size) => Buffer.from(n.toString(16).padStart(size * 2, "0"), "hex").reverse();
  const point = (G, p) => { const b = new Uint8Array(G.F.n8 * 2); G.toRprLEM(b, 0, G.toAffine(G.fromObject(big(p)))); return Buffer.from(b); };
  const header = Buffer.concat([u32(n8q), le(curve.q, n8q), u32(n8r), le(curve.r, n8r), u32(vk.nPublic + 1), u32(vk.nPublic), u32(16),
    point(G1, vk.vk_alpha_1), point(G1, vk.vk_alpha_1), point(G2, vk.vk_beta_2), point(G2, vk.vk_gamma_2), point(G1, vk.vk_alpha_1), point(G2, vk.vk_delta_2)]);
  const sections = [[1, u32(1)], [2, header], [3, Buffer.concat(vk.IC.map((p) => point(G1, p)))]];
  return Buffer.concat([Buffer.from("zkey"), u32(1), u32(sections.length),
    ...sections.flatMap(([type, body]) => { const size = Buffer.alloc(8); size.writeBigUInt64LE(BigInt(body.length)); return [u32(type), size, body]; })]);
}

const WASM = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
/** A directory with the six proving files; `keys[c]` overrides the vkey circuit c's zkey gives. */
async function files(keys = {}) {
  const dir = tmp(), curve = await buildBls12381(true);
  for (const c of CIRCUITS) {
    writeFileSync(join(dir, `${c}_final.zkey`), await zkeyOf(keys[c] ?? vkey(c), curve));
    writeFileSync(join(dir, `${c}.wasm`), WASM);
  }
  await curve.terminate();
  return dir;
}

test("the six files that match zk/spec/vkeys pass", { timeout: 120_000 }, async () => {
  assert.deepEqual(await provingProblems(await files(), { specDir: keysOnly() }), []);
});

test("a proving key of another setup is named", { timeout: 120_000 }, async () => {
  const other = { ...vkey("open"), vk_delta_2: vkey("open").vk_gamma_2 };
  const problems = await provingProblems(await files({ open: other }), { specDir: keysOnly() });
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /open_final\.zkey does not give .*open_vkey\.json/);
});

test("keys of another curve, junk, a wrong name and junk wasm do not pass", { timeout: 120_000 }, async () => {
  const dir = await files(), curve = await buildBn128(true);
  const g1 = ["1", "2", "1"], g2 = [["10857046999023057135944570762232829481370756359578518086990519993285655852781", "11559732032986387107991004021392285783925812861821192530917403151452391805634"], ["8495653923123431417604973247489272438418190587263600148770280649306958101930", "4082367875863433681332203403145435568316851327593401208105741076214120093531"], ["1", "0"]];
  writeFileSync(join(dir, "open_final.zkey"), await zkeyOf({ nPublic: vkey("open").nPublic, vk_alpha_1: g1, vk_beta_2: g2, vk_gamma_2: g2, vk_delta_2: g2, IC: Array(vkey("open").nPublic + 1).fill(g1) }, curve));
  await curve.terminate();
  writeFileSync(join(dir, "refresh_final.zkey"), "junk");
  writeFileSync(join(dir, "settle.wasm"), "junk");
  const spec = keysOnly();
  const text = (await provingProblems(dir, { specDir: spec })).join("\n");
  assert.match(text, /open_final\.zkey does not give/);
  assert.match(text, /refresh_final\.zkey .*not a proving key/);
  assert.match(text, /settle\.wasm is not a WebAssembly file/);
  const six = await files();
  copyFileSync(join(six, "open.wasm"), join(six, "extra.wasm"));
  rmSync(join(six, "settle.wasm"));
  assert.match((await provingProblems(six, { specDir: spec })).join("\n"), /settle\.wasm is missing/, "six files are not enough: these six");
  assert.deepEqual(await provingProblems(six, { specDir: spec, requireAll: false }), [], "only what is there is compared");
});

test("wasm hashes are checked when the repository records them", { timeout: 120_000 }, async () => {
  const dir = await files(), spec = keysOnly();
  const sha = createHash("sha256").update(WASM).digest("hex");
  const record = (open) => writeFileSync(join(spec, "build-hashes.json"), JSON.stringify({ circuits: { open: { wasm: open }, refresh: { wasm: sha }, settle: { wasm: sha } } }));
  record(sha);
  assert.deepEqual(await provingProblems(dir, { specDir: spec }), []);
  record("00".repeat(32));
  assert.match((await provingProblems(dir, { specDir: spec })).join("\n"), /open\.wasm .*build-hashes\.json/);
});
