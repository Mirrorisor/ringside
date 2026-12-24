/**
 * Production chain reader for the social server's /zk routes: `ZkAccount` and its market's mark from a Solana RPC.
 * Public fields only. The coin label is not read here: the server maps the market address through ZK_MARKETS. The account must be owned by the ZK program (a lookalike account owned by anything else is "no such position") and decode
 * as a `ZkAccount`; the market is the account's own `market` field.
 */
import { readFileSync } from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { anchor, type Idl } from "../perps/anchor.js";
import { withProgramAddress } from "../programids.js";
import type { FetchZkAccount, FetchZkMarket, ZkStatus } from "./zk.js";
import { proofOfIdl, proofOutdated } from "../zk/proofid.js";

export interface ZkChainOptions { rpcUrl: string; programId: string; idl: Idl | object; connection?: Connection }

const big = (x: { toString(): string }) => BigInt(x.toString());
/** The raw coder returns the IDL's own (snake_case) names, the Program client camelCase: accept either. */
type Rec = Record<string, unknown>;
const field = (r: Rec, camel: string): never => {
  const snake = camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`).replace(/q_64/, "q64");
  const v = r[camel] ?? r[snake];
  if (v === undefined) throw new Error(`ZkAccount field missing: ${camel}`);
  return v as never;
};
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

export function zkChainReader(o: ZkChainOptions): FetchZkAccount {
  const programId = new PublicKey(o.programId);
  const coder = new anchor.BorshAccountsCoder(withProgramAddress(o.idl as Idl, programId.toBase58()));
  const conn = o.connection ?? new Connection(o.rpcUrl, { commitment: "confirmed" });
  return async (account) => {
    const key = new PublicKey(account);
    const info = await conn.getAccountInfo(key, "confirmed");
    if (!info || !info.owner.equals(programId)) return null;
    let a: Rec;
    try { a = coder.decode("ZkAccount", info.data) as Rec; } catch { return null; }
    const market = field(a, "market") as PublicKey;
    const minfo = await conn.getAccountInfo(market, "confirmed");
    if (!minfo || !minfo.owner.equals(programId)) return null;
    const m = coder.decode("ZkMarket", minfo.data) as Rec;
    return {
      owner: (field(a, "owner") as PublicKey).toBase58(), market: market.toBase58(),
      commitment: Uint8Array.from(field(a, "commitment") as number[]),
      entryQ64: big(field(a, "entryQ64")), collateral: big(field(a, "collateral")), tierIndex: field(a, "tierIndex") as number,
      outdated: proofOutdated({ proofVersion: a.proof_version ?? a.proofVersion, keysFingerprint: a.keys_fingerprint ?? a.keysFingerprint } as never, proofOfIdl(o.idl)),
      createdSlot: big(field(a, "createdSlot")),
      status: lowerFirst(Object.keys(field(a, "status") as object)[0]) as ZkStatus, closeMarkQ64: big(field(a, "closeMarkQ64")), markQ64: big(field(m, "markQ64")),
    };
  };
}

/** Reads a market account's public params and mark, plus the cluster slot (for the mark's age). Owned by the ZK program, else `null`. */
export function zkMarketReader(o: ZkChainOptions): FetchZkMarket {
  const programId = new PublicKey(o.programId);
  const coder = new anchor.BorshAccountsCoder(withProgramAddress(o.idl as Idl, programId.toBase58()));
  const conn = o.connection ?? new Connection(o.rpcUrl, { commitment: "confirmed" });
  const nums = (v: unknown) => (v as number[]).map(Number);
  return async (address) => {
    const [info, slot] = await Promise.all([conn.getAccountInfo(new PublicKey(address), "confirmed"), conn.getSlot("confirmed")]);
    if (!info || !info.owner.equals(programId)) return null;
    let m: Rec;
    try { m = coder.decode("ZkMarket", info.data) as Rec; } catch { return null; }
    return {
      id: Number(field(m, "id")), maxLev: Number(field(m, "maxLev")), maintBps: Number(field(m, "maintBps")), bandBps: Number(field(m, "bandBps")),
      graceSlots: big(field(m, "graceSlots")), maxMarkAgeSlots: big(field(m, "maxMarkAgeSlots")), rangeWidthsBps: nums(field(m, "rangeWidthsBps")),
      maxNotional: big(field(m, "maxNotional")), tiers: (field(m, "tiers") as { toString(): string }[]).map(big), openFee: big(field(m, "openFee")), closeFee: big(field(m, "closeFee")),
      markQ64: big(field(m, "markQ64")), markSlot: big(field(m, "markSlot")), currentSlot: BigInt(slot),
      openAccounts: Number(field(m, "openAccounts")), minPrivatePositions: Number(field(m, "minPrivatePositions")),
    };
  };
}

const MARKET_ENTRY = /^([1-9A-HJ-NP-Za-km-z]{32,44}):([A-Za-z0-9._-]{1,16})$/;
/** ZK_MARKETS: comma list of `<marketPubkey>:<COIN>`. The only markets the server accepts; the coin label comes from here and nowhere else. */
export function parseZkMarkets(v: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of (v ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const r = MARKET_ENTRY.exec(part);
    if (!r) throw new Error("ZK_MARKETS entries must look like <marketPubkey>:<COIN>");
    new PublicKey(r[1]);
    m.set(r[1], r[2].toUpperCase());
  }
  if (!m.size) throw new Error("ZK_MARKETS is empty");
  return m;
}

export interface ZkStartup { programId: string; cluster: "devnet" | "mainnet"; fetchZkAccount: FetchZkAccount; fetchZkMarket: FetchZkMarket; markets: ReadonlyMap<string, string> }
const PROBE_MS = 8_000;

/**
 * The ZK routes' startup: never throws and never takes the social server down. Enabled only when ZK_ENABLED=1 AND ZK_PROGRAM_ID, ZK_RPC_URL and ZK_MARKETS are
 * valid, the IDL loads (ZK_IDL_PATH, default ../target/idl/ringside_zk_perps.json) and the RPC answers for the program. Any failure logs ONE warning with a
 * fixed reason (never an env value: an RPC URL can carry a key) and returns null: the /zk routes then answer 404 and everything else works.
 */
export async function startZk(env: NodeJS.ProcessEnv, warn: (line: string) => void = (l) => console.warn(l), connection?: Connection): Promise<ZkStartup | null> {
  if (env.ZK_ENABLED !== "1") return null;
  let step = "config";
  try {
    const rpcUrl = (env.ZK_RPC_URL ?? "").trim(), programId = (env.ZK_PROGRAM_ID ?? "").trim();
    if (!rpcUrl || !programId) throw new Error("missing");
    // The cluster named in the view-key text (ZK_CLUSTER: unset or blank is devnet, the pilot). Anything but devnet or mainnet disables /zk like any other bad config.
    step = "cluster"; const clusterEnv = (env.ZK_CLUSTER ?? "").trim() || "devnet";
    if (clusterEnv !== "devnet" && clusterEnv !== "mainnet") throw new Error("cluster");
    const cluster: "devnet" | "mainnet" = clusterEnv;
    step = "markets"; const markets = parseZkMarkets(env.ZK_MARKETS);
    step = "program id"; new PublicKey(programId);
    step = "idl"; const idl = JSON.parse(readFileSync(env.ZK_IDL_PATH || "../target/idl/ringside_zk_perps.json", "utf8")) as object;
    step = "rpc"; const conn = connection ?? new Connection(rpcUrl, { commitment: "confirmed" });
    const info = await Promise.race([conn.getAccountInfo(new PublicKey(programId), "confirmed"), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), PROBE_MS).unref())]);
    if (!info || !info.executable) throw new Error("program not found");
    step = "reader";
    return { programId, cluster, fetchZkAccount: zkChainReader({ rpcUrl, programId, idl, connection: conn }), fetchZkMarket: zkMarketReader({ rpcUrl, programId, idl, connection: conn }), markets };
  } catch {
    warn(`[social] zk disabled: could not start the ZK routes (${step}); the rest of the service is unaffected`);
    return null;
  }
}
