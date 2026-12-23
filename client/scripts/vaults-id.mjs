// One source for the vault program's id: `declare_id!` in the program (which `anchor keys sync` rewrites).
//   node client/scripts/vaults-id.mjs check   exits 1 if the SDK, the committed IDL or Anchor.toml differ from it
//   node client/scripts/vaults-id.mjs sync    writes it into them
// Plain node, no packages. Anchor.toml has no mainnet entry for vaults, and this adds none.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const cmd = args[0];
const at = args.indexOf("--root");
const root = at >= 0 ? args[at + 1] : resolve(import.meta.dirname, "../..");
if (cmd !== "check" && cmd !== "sync") {
  console.error("usage: vaults-id.mjs check|sync");
  process.exit(2);
}

/** The 32 bytes of a base58 key. The IDL holds the program id this way too, in the ProgramData seeds. */
function keyBytes(key) {
  let n = 0n;
  for (const c of key) n = n * 58n + BigInt("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".indexOf(c));
  return Array.from({ length: 32 }, (_, i) => Number((n >> BigInt(8 * (31 - i))) & 0xffn));
}
/** `text` with every byte array equal to `from` replaced by `to`, its layout kept; and how many differ from `to`. */
function replaceBytes(text, from, to) {
  let replaced = 0;
  const out = text.replace(/\[[\d\s,]+\]/g, (array) => {
    const nums = array.match(/\d+/g) ?? [];
    if (nums.join() !== from.join() || from.join() === to.join()) return array;
    replaced++;
    let i = 0;
    return array.replace(/\d+/g, () => String(to[i++]));
  });
  return { out, replaced };
}

const read = (f) => readFileSync(resolve(root, f), "utf8");
const source = /^declare_id!\("(\w+)"\);/m.exec(read("programs/ringside_vaults/src/lib.rs"))?.[1];
if (!source) {
  console.error("no declare_id! in programs/ringside_vaults/src/lib.rs");
  process.exit(1);
}

// Each copy: the file, the pattern around the id, and how many there must be.
const copies = [
  ["client/src/vaults/sdk.ts", /(VAULTS_PROGRAM_ID = new PublicKey\(")(\w+)("\))/g, 1],
  ["target/idl/ringside_vaults.json", /^( {2}"address": ")(\w+)(")/gm, 1],
  ["Anchor.toml", /^(ringside_vaults = ")(\w+)(")/gm, 2],
];
let bad = false;
for (const [file, pattern, count] of copies) {
  const text = read(file);
  const found = [...text.matchAll(pattern)];
  if (found.length !== count) {
    console.error(`${file}: expected ${count} program id(s), found ${found.length}`);
    bad = true;
    continue;
  }
  let next = text.replace(pattern, `$1${source}$3`);
  if (file.endsWith(".json")) {
    // The byte arrays spell the id too, so they move with the address.
    const old = found[0][2] !== source ? found[0][2] : undefined;
    if (old) next = replaceBytes(next, keyBytes(old), keyBytes(source)).out;
  }
  if (next === text) continue;
  if (cmd === "sync") {
    writeFileSync(resolve(root, file), next);
    console.log(`${file}: set to ${source} (commit this)`);
  } else {
    console.error(`${file}: has ${found.map((m) => m[2]).join(", ")}, the program declares ${source}`);
    bad = true;
  }
}
process.exit(bad ? 1 : 0);
