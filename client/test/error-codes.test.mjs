// Program error codes are append-only: clients, the keeper and the page match on the numbers, so an error may be added at the
// end but never renumbered, renamed or removed. test/fixtures/error-codes.json pins every code as of 21 Dec 2026 (main at
// b3b3442; ringside_vaults from its first committed IDL); each committed IDL must still carry each pinned code under the same name, and any new code must come after them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const pinned = JSON.parse(readFileSync(new URL("./fixtures/error-codes.json", import.meta.url), "utf8"));
const idl = (p) => JSON.parse(readFileSync(new URL(`../../target/idl/${p}.json`, import.meta.url), "utf8"));

for (const [program, codes] of Object.entries(pinned)) {
  test(`${program}: error codes are append-only`, () => {
    const errors = idl(program).errors ?? [];
    const byCode = new Map(errors.map((e) => [e.code, e.name]));
    for (const [code, name] of Object.entries(codes)) {
      assert.equal(byCode.get(Number(code)), name, `${program} error ${code} must stay ${name}`);
    }
    const last = Math.max(...Object.keys(codes).map(Number));
    const codesSorted = errors.map((e) => e.code);
    assert.deepEqual(codesSorted, [...codesSorted].sort((a, b) => a - b), `${program} error codes are in order`);
    assert.equal(new Set(codesSorted).size, codesSorted.length, `${program} error codes are unique`);
    for (const e of errors) if (!(String(e.code) in codes)) assert.ok(e.code > last, `${program} new error ${e.name} (${e.code}) must come after ${last}`);
    // Codes stay contiguous from 6000, as Anchor numbers them.
    assert.deepEqual(codesSorted, codesSorted.map((_, i) => 6000 + i), `${program} error codes are contiguous from 6000`);
  });
}
