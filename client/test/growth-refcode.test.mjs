import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRefCode, captureRef, inviteText, inviteIntentUrl } from "../dist/growth/refcode.js";
import { normalizeCode } from "../dist/growth/referrals.js";

test("parseRefCode accepts exactly what the server's normalizeCode accepts", () => {
  for (const v of ["ABCDEFGH", "abcdefgh", " 0123ABCD ", "O0I1L1ZZ", "7ZZZZZZZ", "ABCDEFG", "ABCDEFGHJ", "ABCDEFGU", "ABC DEFG", "", "ref=ABCDEFGH", "ÄBCDEFGH", null, undefined, 12345678, "A".repeat(40)]) {
    assert.equal(parseRefCode(v), normalizeCode(v), JSON.stringify(v));
  }
  assert.equal(parseRefCode("o0il1lab"), "00111LAB".replace("L", "1")); // look-alikes: O -> 0, I and L -> 1
});

test("captureRef: a valid ref is kept and removed from the query", () => {
  assert.deepEqual(captureRef("?ref=abcd2345", null), { code: "ABCD2345", search: "", hadRef: true });
  assert.deepEqual(captureRef("?a=1&ref=ABCD2345&b=2", null), { code: "ABCD2345", search: "?a=1&b=2", hadRef: true });
});

test("captureRef: an invalid ref is stripped too, and never replaces a stored valid code", () => {
  assert.deepEqual(captureRef("?ref=nope", null), { code: null, search: "", hadRef: true });
  assert.deepEqual(captureRef("?ref=nope&x=1", "ABCD2345"), { code: "ABCD2345", search: "?x=1", hadRef: true });
  assert.deepEqual(captureRef("?ref=", null), { code: null, search: "", hadRef: true });
});

test("captureRef: a new valid ref wins over the stored one; the first valid of several is used", () => {
  assert.equal(captureRef("?ref=ZZZZ2345", "ABCD2345").code, "ZZZZ2345");
  const r = captureRef("?ref=bad&ref=abcd2345&ref=ZZZZ2345", null);
  assert.deepEqual(r, { code: "ABCD2345", search: "", hadRef: true });
});

test("captureRef: without a ref the query is untouched and the stored code is kept (a bad stored value is dropped)", () => {
  assert.deepEqual(captureRef("", "ABCD2345"), { code: "ABCD2345", search: "", hadRef: false });
  assert.deepEqual(captureRef("?x=1", null), { code: null, search: "?x=1", hadRef: false });
  assert.deepEqual(captureRef("?x=1", "garbage"), { code: null, search: "?x=1", hadRef: false });
  assert.deepEqual(captureRef("?", null), { code: null, search: "", hadRef: false });
});

test("share text: ours, with the link; the X intent URL-encodes it", () => {
  const link = "https://ringside.test/?ref=ABCD2345";
  assert.equal(inviteText(link), "Paper-trade memecoin perps with me on Ringside — free, no real money. https://ringside.test/?ref=ABCD2345");
  const u = new URL(inviteIntentUrl(link));
  assert.equal(u.origin + u.pathname, "https://x.com/intent/post");
  assert.equal(u.searchParams.get("text"), inviteText(link));
  assert.ok(!inviteIntentUrl(link).includes(" "));
});
