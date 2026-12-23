/**
 * For a service that runs on devnet only: keeps asking the RPC which cluster it serves, since the node behind a URL can change after
 * start. Closed until a read says devnet; another cluster closes it at once; `maxFailures` failed reads in a row close it too.
 */
import { clusterOf } from "./cluster.js";

export interface DevnetGate {
  /** Whether devnet-only work may go on now. */
  ok(): boolean;
  /** What the read at start said. */
  first: "devnet" | "mainnet" | "unknown" | "unreadable";
  check(): Promise<void>;
  stop(): void;
}

export interface DevnetGateOptions {
  /** How often to ask again. RINGSIDE_GENESIS_RECHECK_MS, default one minute. */
  everyMs?: number;
  timeoutMs?: number;
  maxFailures?: number;
  log?: (line: string) => void;
}

export async function devnetGate(getGenesisHash: () => Promise<string>, opts: DevnetGateOptions = {}): Promise<DevnetGate> {
  const env = Number(process.env.RINGSIDE_GENESIS_RECHECK_MS);
  const everyMs = opts.everyMs ?? (Number.isInteger(env) && env > 0 ? env : 60_000);
  const log = opts.log ?? ((line: string) => console.error(line));
  let open = false, failures = 0;

  const read = async (): Promise<DevnetGate["first"]> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), opts.timeoutMs ?? 10_000); });
      return clusterOf(await Promise.race([getGenesisHash(), late]));
    } catch {
      return "unreadable";
    } finally {
      clearTimeout(timer);
    }
  };
  const apply = (seen: DevnetGate["first"]) => {
    const was = open;
    if (seen === "unreadable") {
      if (++failures >= (opts.maxFailures ?? 3)) open = false;
    } else {
      failures = 0;
      open = seen === "devnet";
    }
    if (was !== open) log(open ? "[devnet-gate] the RPC serves devnet: on." : `[devnet-gate] the RPC's cluster is ${seen}: off until it serves devnet again.`);
  };

  const first = await read();
  apply(first);
  const check = async () => apply(await read());
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void check().finally(() => { running = false; });
  }, everyMs);
  timer.unref();
  return { ok: () => open, first, check, stop: () => clearInterval(timer) };
}
