// client/src/zk/curve.ts must agree with zk/spec/curve.json: the proving keys, the circuits and the
// on-chain verifier are built for that curve, and Poseidon and key derivation work in its scalar field.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ZK_CURVE, ZK_CURVES } from "../dist/zk/curve.js";
import { FIELD_P } from "../dist/zk/field.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const setting = JSON.parse(fs.readFileSync(path.join(repo, "zk/spec/curve.json"), "utf8")).curve;

test("client curve equals zk/spec/curve.json", () => {
  assert.equal(ZK_CURVE.name, setting);
  assert.equal(FIELD_P, ZK_CURVE.r);
});

test("client curve constants equal the zk spec's", async () => {
  const { CURVES } = await import(path.join(repo, "zk/spec/curve.mjs"));
  for (const name of ["bn254", "bls12381"]) {
    for (const k of ["r", "q", "fqBytes", "snarkjs"]) assert.equal(ZK_CURVES[name][k], CURVES[name][k], `${name}.${k}`);
  }
});
