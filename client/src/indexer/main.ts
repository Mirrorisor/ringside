/**
 * Runs the indexer.
 *   INDEXER_PORT           HTTP port (default 8787)
 *   INDEXER_DB             SQLite file (default ./indexer.db)
 *   HELIUS_WEBHOOK_SECRET  shared secret Helius sends in the Authorization header (required)
 *   INDEXER_SPONSOR_ADDRESSES     comma-separated sponsor / relayer / fee wallets, never taken as traders
 *   INDEXER_RATE_LIMIT_MAX        read requests per client IP per window (default 120; 0 disables)
 *   INDEXER_RATE_LIMIT_WINDOW_MS  rate-limit window (default 60000)
 *   INDEXER_REQUEST_TIMEOUT_MS    whole-request timeout (default 10000)
 *   INDEXER_RPC_URL               Solana JSON-RPC URL: looks up signers of third-party-gas trades (bots, gasless apps) in the background; unset = no lookup
 *   INDEXER_SIGNER_QUEUE_MAX      pending lookups kept at most (default 1000; the oldest are dropped, counted in /health)
 *   INDEXER_SIGNER_MIN_INTERVAL_MS  gap between RPC lookups (default 100)
 *   INDEXER_TRUST_PROXY=1         key clients by the last X-Forwarded-For entry (behind one trusted proxy)
 */
import { DEVNET_READ_PRICE, PaidReads } from "./agent-paid.js";
import { HttpSettler } from "../credits/issuer.js";
import { DEVNET_USDC } from "../facilitator.js";
import { isAddress } from "./helius.js";
import { readFileSync } from "node:fs";
import { createIndexerServer, DEFAULT_RATE_LIMIT, DEFAULT_REQUEST_TIMEOUT_MS, type IndexerOptions } from "./server.js";
import { rpcCloseState, ZkBook, zkIxTable } from "./zk-book.js";
import { DEFAULT_SIGNER_MIN_INTERVAL_MS, DEFAULT_SIGNER_QUEUE_MAX, RpcSignerPort, SignerQueue } from "./signers.js";
import { SqliteStore } from "./store.js";
import { Connection, PublicKey } from "@solana/web3.js";
import { scanningSource, type AgentMarketSource } from "./agent-api.js";
import { zkProgram } from "../zk/program.js";
import { pagePriceSource, pageMark, priceRemaining } from "../zk/page/price.js";
import { installLogRedaction } from "../logredact.js";
installLogRedaction(); // before anything can log

const port = Number(process.env.INDEXER_PORT ?? 8787);
const dbPath = process.env.INDEXER_DB ?? "./indexer.db";
const secret = process.env.HELIUS_WEBHOOK_SECRET ?? "";

if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("INDEXER_PORT must be a port number");
if (secret.length < 16) {
  console.error("HELIUS_WEBHOOK_SECRET must be set (at least 16 characters)");
  process.exit(1);
}

const sponsorAddresses = (process.env.INDEXER_SPONSOR_ADDRESSES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const badSponsor = sponsorAddresses.find((a) => !isAddress(a));
if (badSponsor) throw new Error(`INDEXER_SPONSOR_ADDRESSES: not an address: ${badSponsor}`);
const intEnv = (name: string, def: number) => {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  if (!/^\d{1,12}$/.test(v)) throw new Error(`${name} must be a non-negative integer`);
  return Number(v);
};
const rateMax = intEnv("INDEXER_RATE_LIMIT_MAX", DEFAULT_RATE_LIMIT.max);
const rateWindow = intEnv("INDEXER_RATE_LIMIT_WINDOW_MS", DEFAULT_RATE_LIMIT.windowMs);
const requestTimeoutMs = intEnv("INDEXER_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
if (sponsorAddresses.length === 0) console.warn("[indexer] INDEXER_SPONSOR_ADDRESSES is empty: sponsored trades rely on account order alone");

const store = new SqliteStore(dbPath);
const rpcUrl = process.env.INDEXER_RPC_URL ?? "";
if (rpcUrl && !/^https?:\/\//.test(rpcUrl)) throw new Error("INDEXER_RPC_URL must be an http(s) URL");
const signerQueue = rpcUrl
  ? new SignerQueue(new RpcSignerPort(rpcUrl, { minIntervalMs: intEnv("INDEXER_SIGNER_MIN_INTERVAL_MS", DEFAULT_SIGNER_MIN_INTERVAL_MS) }), store, {
      maxQueue: intEnv("INDEXER_SIGNER_QUEUE_MAX", DEFAULT_SIGNER_QUEUE_MAX),
      parse: { sponsors: new Set(sponsorAddresses) },
    })
  : undefined;
// Agent read API (agent access PR 3): on when INDEXER_ZK_PROGRAM_ID, INDEXER_ZK_IDL and INDEXER_RPC_URL are set.
let agentMarkets: AgentMarketSource | undefined;
const zkProgramId = process.env.INDEXER_ZK_PROGRAM_ID ?? "";
if (zkProgramId && rpcUrl && process.env.INDEXER_ZK_IDL) {
  const conn = new Connection(rpcUrl, "confirmed");
  const pid = new PublicKey(zkProgramId);
  const ro = new PublicKey(new Uint8Array(32));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const program: any = zkProgram({ connection: conn, publicKey: ro, wallet: { publicKey: ro } } as never, pid, JSON.parse(readFileSync(process.env.INDEXER_ZK_IDL, "utf8")));
  agentMarkets = scanningSource(
    async () => (await program.account.zkMarket.all()).map((m: { publicKey: PublicKey; account: unknown }) => ({ address: m.publicKey.toBase58(), raw: m.account })),
    async (raw) => {
      const src = pagePriceSource(raw);
      const rem = priceRemaining(src);
      const [feeds, slot] = await Promise.all([rem.length ? conn.getMultipleAccountsInfo(rem, "confirmed") : Promise.resolve([]), conn.getSlot("confirmed")]);
      const mk = pageMark(src, BigInt(raw.markQ64.toString()), feeds[0] as never, Math.floor(Date.now() / 1000));
      return { markQ64: mk.ok ? mk.markQ64 : null, slot };
    },
    intEnv("INDEXER_AGENT_TTL_MS", 5_000),
  );
}
// Paid agent reads over the free limit (agent access PR 5): devnet only, on when INDEXER_PAID_READS=1.
let paidReads: PaidReads | undefined;
if (process.env.INDEXER_PAID_READS === "1") {
  const need = ["INDEXER_FACILITATOR_URL", "INDEXER_FACILITATOR_TOKEN", "INDEXER_TREASURY", "INDEXER_FEE_PAYER", "INDEXER_QUOTE_SECRET", "INDEXER_PUBLIC_URL"];
  const missing = need.filter((k) => !process.env[k]);
  if (missing.length || !agentMarkets) throw new Error(`INDEXER_PAID_READS=1 needs the agent read API and ${missing.join(", ") || "nothing else"}.`);
  if (process.env.INDEXER_CLUSTER && process.env.INDEXER_CLUSTER !== "devnet") throw new Error("Paid agent reads are devnet only until the outside audit.");
  paidReads = new PaidReads({
    cluster: "devnet",
    price: BigInt(process.env.INDEXER_READ_PRICE ?? DEVNET_READ_PRICE.toString()),
    usdcMint: process.env.INDEXER_USDC_MINT ?? DEVNET_USDC,
    treasury: process.env.INDEXER_TREASURY!,
    feePayer: process.env.INDEXER_FEE_PAYER!,
    quoteSecret: process.env.INDEXER_QUOTE_SECRET!,
    quoteTtlSeconds: intEnv("INDEXER_QUOTE_TTL_SECS", 120),
    publicUrl: process.env.INDEXER_PUBLIC_URL!,
  }, new HttpSettler(process.env.INDEXER_FACILITATOR_URL!, process.env.INDEXER_FACILITATOR_TOKEN!));
}
// Private book (risk total plan, R PR1): set INDEXER_ZK_PROGRAM_ID and INDEXER_ZK_IDL (and INDEXER_RPC_URL for settles).
let zkBook: IndexerOptions["zkBook"];
if (zkProgramId) {
  const idlPath = process.env.INDEXER_ZK_IDL ?? "";
  if (!idlPath) throw new Error("INDEXER_ZK_IDL is required with INDEXER_ZK_PROGRAM_ID");
  if (!rpcUrl) throw new Error("INDEXER_RPC_URL is required with INDEXER_ZK_PROGRAM_ID (settles read the closed account)");
  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  zkBook = {
    programId: zkProgramId,
    table: zkIxTable(idl),
    book: new ZkBook({
      k: intEnv("INDEXER_ZK_SKEW_K", 10),
      file: process.env.INDEXER_ZK_BOOK_FILE || undefined,
      closeState: rpcCloseState({ rpcUrl, programId: zkProgramId, idl }),
    }),
  };
}
const server = createIndexerServer({
  store,
  zkBook,
  agentMarkets,
  paidReads,
  publicUrl: process.env.INDEXER_PUBLIC_URL,
  signerQueue,
  webhookSecret: secret,
  sponsorAddresses,
  rateLimit: rateMax > 0 ? { windowMs: rateWindow, max: rateMax } : false,
  requestTimeoutMs,
  trustProxy: process.env.INDEXER_TRUST_PROXY === "1",
});
server.listen(port, () => console.log(`[indexer] listening on :${port}, db ${dbPath}`));

const shutdown = () => server.close(() => { store.close(); process.exit(0); });
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
