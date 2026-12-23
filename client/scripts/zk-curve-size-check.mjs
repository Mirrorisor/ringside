// Read-only: passes only when every launch Curve on the cluster is at the current size. The zk program
// reads curves at that size, so scripts/zk-gate.sh runs this before a zk build is deployed.
// Usage: node zk-curve-size-check.mjs --rpc <url> [--program <launch program id>]
// The program id defaults to the devnet one in Anchor.toml (the zk program is devnet-only).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** 8 + Curve::INIT_SPACE, as in resize-accounts.ts. */
const CURVE_LEN = 1540;
const DISC = createHash("sha256").update("account:Curve").digest().subarray(0, 8);

const base58 = (b) => {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt(`0x${b.toString("hex")}`), out = "";
  while (n > 0n) { out = A[Number(n % 58n)] + out; n /= 58n; }
  for (const x of b) { if (x !== 0) break; out = `1${out}`; }
  return out;
};
const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const rpc = arg("--rpc");
const program = arg("--program")
  ?? /\[programs\.devnet\][^[]*?^ringside_launch = "(\w+)"/m.exec(readFileSync(new URL("../../Anchor.toml", import.meta.url), "utf8"))?.[1];

async function main() {
  if (!rpc || !program) throw new Error("usage: zk-curve-size-check.mjs --rpc <url> [--program <launch program id>]");
  const res = await fetch(rpc, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: [program, { encoding: "base64", filters: [{ memcmp: { offset: 0, bytes: base58(DISC), encoding: "base58" } }] }] }),
  });
  const body = await res.json();
  if (!Array.isArray(body.result)) throw new Error(`getProgramAccounts failed: ${body.error?.message ?? res.status}`);
  const curves = body.result.map((a) => Buffer.from(a.account.data[0], "base64")).filter((d) => d.subarray(0, 8).equals(DISC));
  const short = curves.filter((d) => d.length < CURVE_LEN).length;
  if (short > 0) throw new Error(`${short} of ${curves.length} launch curve(s) are still the old size`);
  console.log(`READY: ${curves.length} launch curve(s), all at the current size`);
}

// The RPC URL can carry a key: never print it.
main().catch((e) => {
  console.log(`NOT READY: ${String(e?.message ?? e).split(rpc ?? "\0").join("<rpc>")}`);
  process.exitCode = 1;
});
