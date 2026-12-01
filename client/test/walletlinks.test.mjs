import test from "node:test";
import assert from "node:assert/strict";
import { browseLink, openInLinks, pageUrl, INSTALL_LINKS, isMobileUA, canUseMwa } from "../dist/walletlinks.js";

const loc = { origin: "https://app.ringsideperps.com", pathname: "/", search: "" };

test("browse links use the documented patterns with url and ref encoded", () => {
  const [p, s, b] = openInLinks(loc);
  assert.equal(p.href, "https://phantom.app/ul/browse/https%3A%2F%2Fapp.ringsideperps.com%2F?ref=https%3A%2F%2Fapp.ringsideperps.com");
  assert.equal(s.href, "https://solflare.com/ul/v1/browse/https%3A%2F%2Fapp.ringsideperps.com%2F?ref=https%3A%2F%2Fapp.ringsideperps.com");
  assert.equal(b.href, "https://backpack.app/ul/v1/browse/https%3A%2F%2Fapp.ringsideperps.com%2F?ref=https%3A%2F%2Fapp.ringsideperps.com");
  assert.deepEqual(openInLinks(loc).map((l) => l.name), ["Phantom", "Solflare", "Backpack"]);
});

test("an attacker-controlled path or query cannot break out of the url parameter", () => {
  const evil = { origin: "https://app.ringsideperps.com", pathname: "/a#b?c&d=e", search: "?x=1&ref=https://evil.example#frag" };
  for (const l of openInLinks(evil)) {
    const u = new URL(l.href);
    assert.equal(u.hash, "", "no fragment");
    assert.deepEqual([...u.searchParams.keys()], ["ref"], "only the ref parameter exists");
    assert.equal(u.searchParams.get("ref"), "https://app.ringsideperps.com");
    assert.equal(u.hostname, new URL(l.href).hostname);
    assert.ok(["phantom.app", "solflare.com", "backpack.app"].includes(u.hostname));
    // the path holds exactly one segment after browse/: the encoded page url, which decodes back to the input
    const enc = u.pathname.split("/browse/")[1];
    assert.ok(!/[#?&]/.test(enc) && !enc.includes("/"));
    assert.equal(decodeURIComponent(enc), pageUrl(evil));
  }
  const raw = openInLinks(evil)[0].href;
  assert.ok(raw.includes("%23") && raw.includes("%3F") && raw.includes("%26"));
});

test("only https links are produced, and non-http(s) inputs are refused", () => {
  for (const l of openInLinks(loc)) assert.equal(new URL(l.href).protocol, "https:");
  for (const l of INSTALL_LINKS) assert.equal(new URL(l.href).protocol, "https:");
  assert.throws(() => browseLink("phantom", "javascript:alert(1)", "https://x.example"));
  assert.throws(() => browseLink("phantom", "https://x.example/", "data:text/html,hi"));
  assert.throws(() => browseLink("solflare", "not a url", "https://x.example"));
  // http pages (local testing) are encoded into an https wallet link
  assert.equal(new URL(browseLink("phantom", "http://127.0.0.1:5173/", "http://127.0.0.1:5173")).protocol, "https:");
});

test("install links", () => {
  assert.deepEqual(INSTALL_LINKS.map((l) => new URL(l.href).hostname), ["phantom.com", "solflare.com", "backpack.app", "jup.ag"]);
});

const UA = {
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
  androidWebView: "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  win: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
};

test("isMobileUA", () => {
  for (const k of ["android", "androidWebView", "iphone", "ipad"]) assert.equal(isMobileUA(UA[k]), true, k);
  for (const k of ["win", "mac", "linux"]) assert.equal(isMobileUA(UA[k]), false, k);
  assert.equal(isMobileUA(""), false);
});

test("canUseMwa: Android Chrome only, not WebViews or other platforms", () => {
  assert.equal(canUseMwa(UA.android), true);
  for (const k of ["androidWebView", "iphone", "ipad", "win", "mac", "linux"]) assert.equal(canUseMwa(UA[k]), false, k);
});
