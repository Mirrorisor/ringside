// Fails unless every verifying key of programs/ringside_zk_perps/src/vk.rs is found in the built program, the way the upgrade gate looks for it.
//   node scripts/zk-vk-in-binary.mjs <program.so>        (after `npm run build`)
import { readFileSync } from "node:fs";
import { vkPieces, missingKeys } from "../dist/zk/vkbytes.js";

const so = process.argv[2];
if (!so) throw new Error("usage: node scripts/zk-vk-in-binary.mjs <program.so>");
const pieces = vkPieces(readFileSync(new URL("../../programs/ringside_zk_perps/src/vk.rs", import.meta.url), "utf8"));
if (!pieces) throw new Error("vk.rs could not be read as three verifying keys");
const missing = missingKeys(readFileSync(so), pieces);
if (missing.length) { console.error(`not found in ${so}: ${missing.join(", ")}`); process.exit(1); }
console.log(`all ${pieces.length} verifying-key blocks of vk.rs are in ${so}`);
