/**
 * Production chain reader for the social server's /zk routes: `ZkAccount` and its market's mark from a Solana RPC.
 * Public fields only. The account must be owned by the ZK program (a lookalike account owned by anything else is "no such position") and decode
 * as a `ZkAccount`; the market is the account's own `market` field.
 */
import { readFileSync } from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { anchor, type Idl } from "../perps/anchor.js";
import { withProgramAddress } from "../programids.js";
import type { FetchZkAccount, ZkStatus } from "./zk.js";

export interface ZkChainOptions { rpcUrl: string; programId: string; idl: Idl | object; coin?: string; connection?: Connection }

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
  const coin = (o.coin ?? "SOL").toUpperCase();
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
      owner: (field(a, "owner") as PublicKey).toBase58(), market: market.toBase58(), coin,
      commitment: Uint8Array.from(field(a, "commitment") as number[]),
      entryQ64: big(field(a, "entryQ64")), collateral: big(field(a, "collateral")), tierIndex: field(a, "tierIndex") as number,
      status: lowerFirst(Object.keys(field(a, "status") as object)[0]) as ZkStatus, closeMarkQ64: big(field(a, "closeMarkQ64")), markQ64: big(field(m, "markQ64")),
    };
  };
}

/** From env: ZK_RPC_URL, ZK_PROGRAM_ID (both required together), ZK_IDL_PATH (default ../target/idl/ringside_zk_perps.json), ZK_COIN (default SOL). Null when unset. */
export function zkChainFromEnv(env: NodeJS.ProcessEnv): FetchZkAccount | null {
  const rpcUrl = (env.ZK_RPC_URL ?? "").trim(), programId = (env.ZK_PROGRAM_ID ?? "").trim();
  if (!rpcUrl && !programId) return null;
  if (!rpcUrl || !programId) throw new Error("ZK_RPC_URL and ZK_PROGRAM_ID must both be set");
  const idl = JSON.parse(readFileSync(env.ZK_IDL_PATH || "../target/idl/ringside_zk_perps.json", "utf8")) as object;
  return zkChainReader({ rpcUrl, programId, idl, coin: env.ZK_COIN || "SOL" });
}
