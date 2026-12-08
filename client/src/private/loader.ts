/**
 * Adapter loader: the ONLY place that names an adapter that pulls in a third-party cipher library, and only inside a dynamic import, so
 * bundlers split it into its own chunk that the private page fetches on demand, never as part of an entry bundle.
 * Devnet/localnet only: refuses any other cluster.
 */
import type { PrivateCipher } from "./cipher.js";
import { MockCipher } from "./adapters/mock.js";

export type Cluster = "localnet" | "devnet";
export type CipherKind = "arcium" | "mock" | "ringside";
export function assertDevnetOnly(cluster: string): asserts cluster is Cluster {
  if (cluster !== "localnet" && cluster !== "devnet") throw new Error(`The private market is devnet/localnet only (got "${cluster}").`);
}

let dev: Promise<PrivateCipher> | null = null;
export async function loadCipher(kind: CipherKind, cluster: string): Promise<PrivateCipher> {
  assertDevnetOnly(cluster);
  if (kind === "mock") return new MockCipher();
  if (kind === "ringside") throw new Error("The permissively licensed Ringside crypto client is not integrated yet (waiting for its API on grok/crypto-client).");
  dev ??= import("./adapters/arcium-dev.js").then((m) => new m.ArciumDevCipher()).catch((e) => { dev = null; throw e; });
  return dev;
}
