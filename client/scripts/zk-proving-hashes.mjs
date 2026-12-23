// SHA-256 of each proving file in a directory (app/public/zk, filled by zk-artifacts.mjs). vite.config.ts builds them into the pilot page,
// which refuses files that do not match (src/zk/page/provingfiles.ts).
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function provingHashes(dir) {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(readdirSync(dir).filter((n) => n.endsWith(".wasm") || n.endsWith(".zkey"))
    .map((n) => [n, createHash("sha256").update(readFileSync(join(dir, n))).digest("hex")]));
}
