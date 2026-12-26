// Read-only: may a zk build from this tree be deployed, given the sizes of the launch Curves on the cluster? The zk program reads curves
// at the current size only, so scripts/zk-gate.sh and the founder steps run this before a zk build is deployed.
// Usage: node zk-curve-size-check.mjs --rpc <url> [--program <launch program id>] [--zk-program <id the zk build goes to>]
// The launch program id defaults to the devnet one in Anchor.toml (the zk program is devnet-only).
//
// It passes when every curve is at the current size. It also passes with old-size curves when, with --zk-program, the chain shows that the
// zk program cannot read one. The zk program reads a curve only for a PerpsMarket-priced market, and this tree's validate_params refuses
// to create or set one (client/test/opening-deploy.test.mjs fails if that changes). So:
//   nothing deployed at the id (no account there, none at its program data address): a first deploy, which starts with no market;
//   a deployed program: every ZkMarket on it was read, there is at least one, and none is PerpsMarket-priced.
// Anything else, anything unreadable or of an unknown layout, is NOT READY.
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
const zkGiven = process.argv.includes("--zk-program");
const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
/** Market ids read at their own addresses, whatever the listing says (as in zk-cutover-check.mjs). */
const PROBED_IDS = 64;
const program = arg("--program")
  ?? /\[programs\.devnet\][^[]*?^ringside_launch = "(\w+)"/m.exec(readFileSync(new URL("../../Anchor.toml", import.meta.url), "utf8"))?.[1];

async function call(method, params) {
  const res = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await res.json();
  if (body.error || body.result === undefined) throw new Error(`${method} failed: ${body.error?.message ?? res.status}`);
  return body.result;
}

/** Every account of `owner` that starts with the discriminator of the account type `name`. */
async function listed(owner, disc) {
  const result = await call("getProgramAccounts", [owner, { encoding: "base64", commitment: "confirmed", filters: [{ memcmp: { offset: 0, bytes: base58(disc), encoding: "base58" } }] }]);
  if (!Array.isArray(result)) throw new Error("getProgramAccounts failed: not a list");
  return result.map((a) => ({ pubkey: a.pubkey, account: a.account }));
}

/** The accounts at the addresses, null where there is none. A reply that does not say is an error, never "none". */
async function accountsAt(keys) {
  const result = await call("getMultipleAccounts", [keys, { encoding: "base64", commitment: "confirmed" }]);
  if (!Array.isArray(result?.value) || result.value.length !== keys.length) throw new Error("getMultipleAccounts failed: not one answer per address");
  return result.value;
}

/** Why the zk program at `id` cannot read a launch curve. Throws when it can, or when that cannot be established. */
async function whyNoCurveIsRead(id) {
  const { PublicKey } = await import("@solana/web3.js");
  const zk = new PublicKey(id);
  const pda = (seeds, owner) => PublicKey.findProgramAddressSync(seeds, owner)[0].toBase58();
  const [program, programData] = await accountsAt([zk.toBase58(), pda([zk.toBuffer()], new PublicKey(LOADER))]);
  if (program === null && programData === null)
    return `nothing is deployed at ${id} on this cluster, so this is a first deploy: the new program starts with no market, and it cannot create the only kind that reads a curve (PerpsMarket)`;
  if (program === null || program.owner !== LOADER || !program.executable) throw new Error(`what is at ${id} is not a deployed upgradeable program`);

  const { BorshAccountsCoder } = (await import("@coral-xyz/anchor")).default;
  const coder = new BorshAccountsCoder(JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url), "utf8")));
  const disc = createHash("sha256").update("account:ZkMarket").digest().subarray(0, 8);
  const seeds = (n) => { const le = Buffer.alloc(4); le.writeUInt32LE(n); return [Buffer.from("zkmarket"), le]; };
  const markets = new Map((await listed(id, disc)).map((m) => [m.pubkey, m.account]));
  const probes = Array.from({ length: PROBED_IDS }, (_, i) => pda(seeds(i + 1), zk));
  // Anyone can send lamports to an address; only the program's own accounts count.
  (await accountsAt(probes)).forEach((a, i) => { if (a?.owner === id) markets.set(probes[i], a); });
  if (!markets.size) throw new Error(`a program is deployed at ${id} and no ZkMarket was read on it`);
  const size = coder.size("ZkMarket");
  for (const [key, account] of markets) {
    const data = Buffer.from(account.data[0], "base64");
    const unknown = (why) => new Error(`ZkMarket ${key} has a layout this build does not know (${why})`);
    if (data.length !== size) throw unknown(`${data.length} bytes, not ${size}`);
    let m;
    try { m = coder.decode("ZkMarket", data); } catch (e) { throw unknown(e.message); }
    if (pda(seeds(m.id), zk) !== key) throw unknown("not at the address its id derives");
    const source = Object.keys(m.price_source)[0];
    if (source === "PerpsMarket") throw new Error(`ZkMarket ${m.id} is PerpsMarket-priced, so the program reads a launch curve`);
    if (source !== "Authority" && source !== "Pyth") throw unknown(`price source ${source}`);
  }
  return `all ${markets.size} ZkMarket(s) of the program at ${id} were read and none is PerpsMarket-priced, so it reads no curve`;
}

async function main() {
  if (!rpc || !program || (zkGiven && !arg("--zk-program"))) throw new Error("usage: zk-curve-size-check.mjs --rpc <url> [--program <launch program id>] [--zk-program <id>]");
  const curves = (await listed(program, DISC)).map((a) => Buffer.from(a.account.data[0], "base64")).filter((d) => d.subarray(0, 8).equals(DISC));
  const short = curves.filter((d) => d.length < CURVE_LEN).length;
  if (short === 0) return console.log(`READY: ${curves.length} launch curve(s), all at the current size`);
  const old = `${short} of ${curves.length} launch curve(s) are still the old size`;
  if (!zkGiven) throw new Error(old);
  let why;
  try { why = await whyNoCurveIsRead(arg("--zk-program")); } catch (e) { throw new Error(`${old}, and they cannot be shown to go unread: ${e.message}`); }
  console.log(`READY: ${old}, which does not matter here: ${why}`);
}

// The RPC URL can carry a key: never print it.
main().catch((e) => {
  console.log(`NOT READY: ${String(e?.message ?? e).split(rpc ?? "\0").join("<rpc>")}`);
  process.exitCode = 1;
});
