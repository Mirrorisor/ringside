/**
 * Starts the kit's MCP server on stdio:
 *   RINGSIDE_AGENT_SECRETS=/path/outside/workdir/secrets.json node dist/agent/mcp-cli.js
 * The secrets file holds the cluster, RPC, program id, keypair, market ids, the circuit files folder, the IDL
 * path, guard limits, confirmEachTrade, and optionally the market authority and the data folder (default: the
 * secrets file's own folder). Devnet only. Logs go to stderr only.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { AgentKit } from "./kit.js";
import { anchorChain, assertKitCluster, kitKeys, loadSecrets, nodeProgram, nodeProver, parseGuard } from "./node.js";
import { serveStdio } from "./mcp.js";

async function main() {
  const path = process.env.RINGSIDE_AGENT_SECRETS;
  if (!path) throw new Error("Set RINGSIDE_AGENT_SECRETS to the kit's secrets file.");
  const s = loadSecrets(path) as ReturnType<typeof loadSecrets> & {
    markets: number[]; zkDir: string; idlPath: string; confirmEachTrade?: boolean; authority?: string; dataDir?: string;
    guard: unknown;
  };
  const guard = parseGuard(s.guard);
  if (!Array.isArray(s.markets) || s.markets.length === 0 || !s.markets.every((m) => Number.isSafeInteger(m) && m >= 0))
    throw new Error("List the market ids this kit may trade on in the secrets file's markets.");
  if (!s.authority) process.stderr.write("ringside-agent: no authority is set in the secrets file, so a market run by any key is accepted.\n");
  const kp = Keypair.fromSecretKey(Uint8Array.from(s.keypair));
  const programId = new PublicKey(s.programId);
  const connection = new Connection(s.rpc, "confirmed");
  await assertKitCluster(s.cluster, () => connection.getGenesisHash());
  const dataDir = resolve(s.dataDir ?? dirname(path));
  const program = nodeProgram(connection, programId, JSON.parse(readFileSync(s.idlPath, "utf8")), kp);
  const kit = new AgentKit({
    cluster: s.cluster, program, chain: anchorChain(connection, program, kp, s.cluster), prover: nodeProver(s.zkDir),
    owner: kp.publicKey, keys: await kitKeys(kp, programId, s.cluster), keyKind: "wallet",
    guard,
    marketIds: s.markets,
    ledgerFile: join(dataDir, "spend-guard.json"),
    expectedAuthority: s.authority,
  });
  serveStdio({ kit, marketIds: s.markets, confirmEachTrade: s.confirmEachTrade ?? true, dataDir });
}

main().catch((e) => { process.stderr.write(`ringside-agent: ${e instanceof Error ? e.message : String(e)}\n`); process.exit(1); });
