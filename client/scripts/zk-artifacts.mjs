// Copies the ZK circuit artifacts (wasm + proving keys) into client/app/public/zk/ so Vite serves them as-is.
// These are the DEV keys that match programs/ringside_zk_perps/src/vk.rs: copy the kept files into zk/build (docs/zk-devnet.md step 3).
// `setup:dev` makes other keys, which this program refuses.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const build = path.resolve(here, "../../zk/build");
const out = path.resolve(here, "../app/public/zk");
const circuits = ["open", "refresh", "settle"];
const wanted = circuits.flatMap((c) => [[path.join(build, `${c}_js/${c}.wasm`), `${c}.wasm`], [path.join(build, `${c}_final.zkey`), `${c}_final.zkey`]]);

const missing = wanted.filter(([src]) => !fs.existsSync(src)).map(([src]) => src);
if (missing.length) {
  console.error(`zk-artifacts: missing circuit artifacts:\n  ${missing.join("\n  ")}\nCopy the kept proving files that match vk.rs into zk/build first (docs/zk-devnet.md step 3), then rerun.`);
  process.exit(1);
}
fs.mkdirSync(out, { recursive: true });
for (const [src, name] of wanted) fs.copyFileSync(src, path.join(out, name));
console.log(`zk-artifacts: copied ${wanted.length} files to ${path.relative(process.cwd(), out)}`);
