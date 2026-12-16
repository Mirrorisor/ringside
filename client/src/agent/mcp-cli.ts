/**
 * Starts the kit's MCP server on stdio:
 *   RINGSIDE_AGENT_SECRETS=/path/outside/workdir/secrets.json node dist/agent/mcp-cli.js
 * The secrets file holds the cluster, RPC, program id, keypair, market ids, the circuit files folder, the IDL
 * path, guard limits and confirmEachTrade. Logs go to stderr only.
 */
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { AgentKit } from "./kit.js";
import { anchorChain, kitKeys, loadSecrets, nodeProgram, nodeProver } from "./node.js";
import { serveStdio } from "./mcp.js";

async function main() {
  const path = process.env.RINGSIDE_AGENT_SECRETS;
  if (!path) throw new Error("Set RINGSIDE_AGENT_SECRETS to the kit's secrets file.");
  const s = loadSecrets(path) as ReturnType<typeof loadSecrets> & {
    markets: number[]; zkDir: string; idlPath: string; confirmEachTrade?: boolean;
    guard: { maxCollateralPerOpen: string; maxOpensPerDay: number; maxOpenCollateral: string };
  };
  const kp = Keypair.fromSecretKey(Uint8Array.from(s.keypair));
  const programId = new PublicKey(s.programId);
  const connection = new Connection(s.rpc, "confirmed");
  const program = nodeProgram(connection, programId, JSON.parse(readFileSync(s.idlPath, "utf8")), kp);
  const kit = new AgentKit({
    cluster: s.cluster, program, chain: anchorChain(connection, program, kp), prover: nodeProver(s.zkDir),
    owner: kp.publicKey, keys: await kitKeys(kp, programId, s.cluster), keyKind: "wallet",
    guard: { maxCollateralPerOpen: BigInt(s.guard.maxCollateralPerOpen), maxOpensPerDay: s.guard.maxOpensPerDay, maxOpenCollateral: BigInt(s.guard.maxOpenCollateral) },
  });
  serveStdio({ kit, marketIds: s.markets, confirmEachTrade: s.confirmEachTrade ?? true });
}

main().catch((e) => { process.stderr.write(`ringside-agent: ${e instanceof Error ? e.message : String(e)}\n`); process.exit(1); });
