// Program IDs per network: the resolver, the env default and the IDL address override. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PROGRAM_IDS, assertNetworkMatches, networkFromEnv, programIds, programIdsFromEnv, withProgramAddress } from "../dist/programids.js";

const DEV = { launch: "AfZWCTaDQEC9CVTwXkH7pFtDXs4RtLWCK5godexWQDVH", perps: "DsZ69w3q25nRmAzJCRBMLbwZWN6NyVbYipTWsCAUsg1F" };
const MAIN = { launch: "93SNU1SHESDHoMkHqyd24wy7NMnRSxJvvpvHWj3UEf7w", perps: "FdgkU8W4pGfMHSxbL3ZAfAVmuKkP7vRogdZuF3NzRnLw" };

test("resolver returns each network's IDs and they are distinct", () => {
  assert.deepEqual(programIds("devnet"), DEV);
  assert.deepEqual(programIds("mainnet"), MAIN);
  assert.deepEqual(PROGRAM_IDS.devnet, DEV);
  for (const k of ["launch", "perps"]) assert.notEqual(DEV[k], MAIN[k]);
  assert.throws(() => programIds("testnet"), /unknown network/);
  programIds("mainnet").launch = "x"; // a copy: cannot corrupt the table
  assert.equal(programIds("mainnet").launch, MAIN.launch);
});

test("IDs match Anchor.toml and the declare_id! lines", async () => {
  const { readFileSync } = await import("node:fs");
  const root = new URL("../../", import.meta.url);
  const toml = readFileSync(new URL("Anchor.toml", root), "utf8");
  const section = (n) => toml.split(`[programs.${n}]`)[1].split("[")[0];
  for (const [net, ids] of [["devnet", DEV], ["mainnet", MAIN], ["localnet", MAIN]]) {
    assert.ok(section(net).includes(`ringside_launch = "${ids.launch}"`), net);
    assert.ok(section(net).includes(`ringside_perps = "${ids.perps}"`), net);
  }
  const rs = (p) => readFileSync(new URL(`programs/${p}/src/lib.rs`, root), "utf8");
  assert.match(rs("ringside_launch"), new RegExp(`feature = "devnet"\\)\\]\\s*declare_id!\\("${DEV.launch}"\\);\\s*#\\[cfg\\(not\\(feature = "devnet"\\)\\)\\]\\s*declare_id!\\("${MAIN.launch}"\\)`));
  assert.match(rs("ringside_perps"), new RegExp(`feature = "devnet"\\)\\]\\s*declare_id!\\("${DEV.perps}"\\);\\s*#\\[cfg\\(not\\(feature = "devnet"\\)\\)\\]\\s*declare_id!\\("${MAIN.perps}"\\)`));
});

test("NETWORK env: unset is devnet, mainnet/devnet accepted, anything else throws; program ID env overrides", () => {
  assert.equal(networkFromEnv({}), "devnet");
  assert.equal(networkFromEnv({ NETWORK: " Mainnet " }), "mainnet");
  assert.throws(() => networkFromEnv({ NETWORK: "main" }), /NETWORK must be/);
  assert.deepEqual(programIdsFromEnv({}), DEV);
  assert.deepEqual(programIdsFromEnv({ NETWORK: "mainnet" }), MAIN);
  assert.deepEqual(programIdsFromEnv({ NETWORK: "mainnet", PERPS_PROGRAM_ID: "P" }), { launch: MAIN.launch, perps: "P" });
});

test("withProgramAddress replaces the address without touching the original IDL", () => {
  const idl = { address: MAIN.perps, metadata: { name: "ringside_perps" }, instructions: [] };
  const dev = withProgramAddress(idl, DEV.perps);
  assert.equal(dev.address, DEV.perps);
  assert.equal(idl.address, MAIN.perps);
  assert.equal(dev.instructions, idl.instructions);
});

test("a declared network that contradicts the RPC's cluster is refused; unknown passes", () => {
  assert.throws(() => assertNetworkMatches("devnet", "mainnet", "keeper"), /RPC serves mainnet/);
  assert.throws(() => assertNetworkMatches("mainnet", "devnet", "keeper"), /RPC serves devnet/);
  assertNetworkMatches("devnet", "devnet", "x");
  assertNetworkMatches("mainnet", "unknown", "x");
});
