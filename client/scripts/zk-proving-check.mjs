// Do the proving files belong to the repository's verifying keys? The page build (vite.config.ts) and the check in front of a deploy
// (zk-cutover-check.mjs) both ask, so a page cannot be built or shipped with keys the program will not accept.
//   each <circuit>_final.zkey  must give zk/spec/vkeys/<circuit>_vkey.json (the curve is part of it)
//   each <circuit>.wasm        must be WebAssembly, and match zk/spec/build-hashes.json where the repository has that file
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CIRCUITS = ["open", "refresh", "settle"];
const SPEC = () => fileURLToPath(new URL("../../zk/spec", import.meta.url));
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
/** snarkjs keeps its curve's workers alive until told to stop. */
const stopCurves = async () => { for (const c of [globalThis.curve_bls12381, globalThis.curve_bn128]) await c?.terminate?.(); };

/** Whether the zkey gives the committed verifying key of its circuit: a plain message when it does not. */
export async function zkeyProblem(zkey, circuit, specDir = SPEC()) {
  let fromKey;
  const snarkjs = await import("snarkjs"); // loaded only when there is a key to read: every vite build loads this file
  try { fromKey = await snarkjs.zKey.exportVerificationKey(zkey); } catch { return `${zkey} is not a proving key`; }
  const committed = readJson(join(specDir, `vkeys/${circuit}_vkey.json`));
  return JSON.stringify(fromKey) === JSON.stringify(committed) ? null : `${zkey} does not give zk/spec/vkeys/${circuit}_vkey.json`;
}

/** What is wrong with the proving files in `dir`. With `requireAll` false, only the files that are there are compared. */
export async function provingProblems(dir, { specDir = SPEC(), requireAll = true } = {}) {
  const record = join(specDir, "build-hashes.json");
  const hashes = existsSync(record) ? readJson(record).circuits : null;
  const problems = [];
  try {
    for (const c of CIRCUITS) {
      const zkey = join(dir, `${c}_final.zkey`), wasm = join(dir, `${c}.wasm`);
      for (const file of [zkey, wasm]) if (requireAll && !existsSync(file)) problems.push(`${file} is missing`);
      if (existsSync(zkey)) { const why = await zkeyProblem(zkey, c, specDir); if (why) problems.push(why); }
      if (!existsSync(wasm)) continue;
      const bytes = readFileSync(wasm);
      if (bytes.subarray(0, 4).toString("latin1") !== "\0asm") problems.push(`${wasm} is not a WebAssembly file`);
      else if (hashes && createHash("sha256").update(bytes).digest("hex") !== hashes[c]?.wasm) problems.push(`${wasm} does not match zk/spec/build-hashes.json`);
    }
  } finally { await stopCurves(); }
  return problems;
}
