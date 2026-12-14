// Copies the ZK circuit artifacts (wasm + proving keys) into client/app/public/zk/ so Vite serves them as-is.
// These are the DEV keys that match programs/ringside_zk_perps/src/vk.rs: never rerun `setup:dev` without regenerating vk.rs and redeploying.
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const build = path.resolve(here, "../../zk/build");
const out = path.resolve(here, "../app/public/zk");
const circuits = ["open", "refresh", "settle"];
const wanted = circuits.flatMap((c) => [[path.join(build, `${c}_js/${c}.wasm`), `${c}.wasm`], [path.join(build, `${c}_final.zkey`), `${c}_final.zkey`]]);

const missing = wanted.filter(([src]) => !fs.existsSync(src)).map(([src]) => src);
if (missing.length) {
  console.error(`zk-artifacts: missing circuit artifacts:\n  ${missing.join("\n  ")}\nBuild them first (cd zk && npm run setup:dev), then rerun.`);
  process.exit(1);
}
fs.mkdirSync(out, { recursive: true });
for (const [src, name] of wanted) fs.copyFileSync(src, path.join(out, name));
// The page checks every prover file against this list before proving with it (src/zk/page/prover-cache.ts).
const sha256 = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const manifest = { version: 1, files: Object.fromEntries(wanted.map(([, name]) => [name, sha256(path.join(out, name))])) };
fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`zk-artifacts: copied ${wanted.length} files to ${path.relative(process.cwd(), out)}`);
