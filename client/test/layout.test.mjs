// Runs layout.mjs against the committed account bytes. The launch and perps unit tests
// check that fixtures/layout.txt is what the programs serialize.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const path = (p) => fileURLToPath(new URL(p, import.meta.url));

test("keeper and curve decoders match the Rust account layouts", () => {
  const r = spawnSync(process.execPath, [path("./layout.mjs"), path("./fixtures/layout.txt")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
