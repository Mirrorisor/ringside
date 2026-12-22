// Fails unless every verifying key of programs/ringside_zk_perps/src/vk.rs, and its proof marker (version and key fingerprint), are found in the
// built program, the way the upgrade gate looks for them.
//   node scripts/zk-vk-in-binary.mjs <program.so>        (after `npm run build`)
import { readFileSync } from "node:fs";
import { vkPieces, missingKeys } from "../dist/zk/vkbytes.js";
import { proofOfBinary, proofOfVkRs, proofText, sameProof } from "../dist/zk/proofid.js";

const so = process.argv[2];
if (!so) throw new Error("usage: node scripts/zk-vk-in-binary.mjs <program.so>");
const vkRs = readFileSync(new URL("../../programs/ringside_zk_perps/src/vk.rs", import.meta.url), "utf8");
const pieces = vkPieces(vkRs);
if (!pieces) throw new Error("vk.rs could not be read as three verifying keys");
const elf = readFileSync(so);
const missing = missingKeys(elf, pieces);
if (missing.length) { console.error(`not found in ${so}: ${missing.join(", ")}`); process.exit(1); }
const want = proofOfVkRs(vkRs), got = proofOfBinary(elf);
if (!want) throw new Error("vk.rs has no proof version and key fingerprint");
if (!("id" in got)) { console.error(`${so}: ${got.why}`); process.exit(1); }
if (!sameProof(got.id, want)) { console.error(`${so} has the proof marker ${proofText(got.id)}, vk.rs says ${proofText(want)}`); process.exit(1); }
console.log(`all ${pieces.length} verifying-key blocks of vk.rs are in ${so}, with the proof marker ${proofText(got.id)}`);
