/**
 * Several Solana RPC providers behind one PaperRpc (PAPER_RPC_URLS, one account per provider): reads are spread round-robin, a failing
 * provider is parked in an exponential cooldown, getProgramAccounts skips providers that refuse it. Hostnames are the only thing
 * ever logged or served about a provider: URLs carry API keys.
 */
import { detectCluster, resolveNetwork, type Cluster } from "../cluster.js";
import { redact, secretValues } from "../logredact.js";
import { RateLimiter, type PaperRpc } from "./prices.js";

// ---- configuration ---------------------------------------------------------------------------------------------------
export interface RpcEntry { url: string; maxRps: number }
export const MAX_RPC_PROVIDERS = 10;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** The hostname of an RPC URL, for logs and status. Never the path or query. */
export function hostOf(url: string): string { try { return new URL(url).hostname; } catch { return "invalid-url"; } }

/** PAPER_RPC_URLS (comma list) then PAPER_RPC_URL, merged and deduplicated. Every entry must be https:// (http only for a loopback host). Errors never echo a URL. */
export function parseRpcUrls(env: Record<string, string | undefined>): string[] {
  const raw = [...(env.PAPER_RPC_URLS ?? "").split(/[,\s]+/), ...(env.PAPER_RPC_URL ?? "").split(/[,\s]+/)].filter((s) => s !== "");
  const out: string[] = [], seen = new Set<string>();
  raw.forEach((s, i) => {
    let u: URL;
    try { u = new URL(s); } catch { throw new Error(`PAPER_RPC_URLS entry #${i + 1} is not a valid URL (expected https://...)`); }
    if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.has(u.hostname))) throw new Error(`PAPER_RPC_URLS entry #${i + 1} must be an https:// URL`);
    const norm = u.href;
    if (seen.has(norm)) return;
    seen.add(norm); out.push(s);
  });
  if (out.length > MAX_RPC_PROVIDERS) throw new Error(`at most ${MAX_RPC_PROVIDERS} RPC providers are supported`);
  return out;
}

/** PAPER_RPC_MAX_RPS: one number for every provider, or a comma list with exactly one number per URL. Default 8 each. */
export function parseRpcMaxRps(env: Record<string, string | undefined>, count: number, def = 8): number[] {
  const v = (env.PAPER_RPC_MAX_RPS ?? "").trim();
  if (v === "") return Array(count).fill(def);
  const parts = v.split(",").map((s) => s.trim());
  for (const p of parts) if (!/^\d{1,4}(\.\d{1,3})?$/.test(p) || Number(p) <= 0) throw new Error("PAPER_RPC_MAX_RPS must be a positive number, or a comma list of them");
  if (parts.length === 1) return Array(count).fill(Number(parts[0]));
  if (parts.length !== count) throw new Error(`PAPER_RPC_MAX_RPS has ${parts.length} values but there are ${count} RPC URLs`);
  return parts.map(Number);
}

export function rpcEntriesFromEnv(env: Record<string, string | undefined>, defaultUrl: string): RpcEntry[] {
  const urls = parseRpcUrls(env);
  const list = urls.length ? urls : [defaultUrl];
  const rps = parseRpcMaxRps(env, list.length);
  return list.map((url, i) => ({ url, maxRps: rps[i] }));
}

// ---- startup cluster vetting -----------------------------------------------------------------------------------------
export interface VetResult { kept: RpcEntry[]; detected: Cluster }

/**
 * Genesis-hash check on every provider. With NETWORK=mainnet only a proven mainnet provider stays; with NETWORK=devnet only devnet
 * (an unidentifiable one is kept only when none is proven, as before); with NETWORK unset the first proven cluster is the reference.
 * Providers that fail are dropped with a log line. Throws when none remain.
 */
export async function vetProviders(entries: RpcEntry[], declared: string | undefined, genesisOf: (e: RpcEntry, i: number) => Promise<string>, log: (m: string) => void): Promise<VetResult> {
  const d = declared?.trim().toLowerCase() || undefined;
  if (d !== undefined && d !== "mainnet" && d !== "devnet") throw new Error(`paper: NETWORK must be "mainnet" or "devnet", not "${declared}"`);
  const found: Cluster[] = [];
  for (let i = 0; i < entries.length; i++) {
    let c = await detectCluster(() => genesisOf(entries[i], i));
    if (c === "unknown") c = await detectCluster(() => genesisOf(entries[i], i)); // one retry: a transient failure must not drop a provider
    found.push(c);
  }
  const proven = found.filter((c) => c !== "unknown");
  const count = (c: Cluster) => proven.filter((x) => x === c).length;
  const ref: Cluster = d ?? (proven.length ? (count("devnet") > count("mainnet") ? "devnet" : "mainnet") : "unknown");
  const kept: RpcEntry[] = [], reasons: string[] = [];
  entries.forEach((e, i) => {
    const c = found[i];
    let why: string | null = null;
    if (c !== "unknown" && c !== ref && ref !== "unknown") why = `serves ${c}${d ? ` but NETWORK=${d}` : ", the others do not"}`;
    else if (c === "unknown" && (ref === "mainnet" || proven.length > 0)) why = "cluster not proven (genesis hash lookup failed or unrecognised)";
    else if (c === "unknown" && ref === "devnet" && d === undefined) why = "cluster not proven";
    if (why) { const m = `provider #${i + 1} (${hostOf(e.url)}) dropped: ${why}`; log(`[paper] ${m}`); reasons.push(m); } else kept.push(e);
  });
  if (!kept.length) throw new Error(`paper: no RPC provider passed the cluster check${d ? ` for NETWORK=${d}` : ""}: ${reasons.join("; ")}`);
  const detected: Cluster = found[entries.indexOf(kept[0])];
  return { kept, detected };
}

// ---- the multiplexer -------------------------------------------------------------------------------------------------
/** A limiter that does not wait: used as the shared limiter when MultiRpc applies each provider's own limit. */
export class PassThroughLimiter extends RateLimiter {
  constructor() { super(() => 1); }
  override run<T>(fn: () => Promise<T>): Promise<T> { return fn(); }
}

type GpaState = "ok" | "unsupported" | "unknown";
interface Provider {
  idx: number; label: string; rpc: PaperRpc; limiter: RateLimiter; secrets: string[];
  fails: number; cooldownUntil: number; calls: number; errors: number; gpa: GpaState; callsAtReport: number; errorsAtReport: number;
}
export interface MultiRpcOptions { nowMs?: () => number; log?: (m: string) => void; timeoutMs?: number }

const statusOf = (e: unknown): number | undefined => {
  const x = e as { context?: { statusCode?: number }; statusCode?: number; status?: number };
  return x?.context?.statusCode ?? x?.statusCode ?? x?.status;
};
const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const isRateLimit = (e: unknown): boolean => statusOf(e) === 429 || /\b429\b|too many requests|rate.?limit|exceeded.*(limit|quota)/i.test(msgOf(e));
/** Free tiers refuse getProgramAccounts in several ways; none of these should count against the provider's health. */
export const isGpaUnsupported = (e: unknown): boolean => {
  if (isRateLimit(e)) return false;
  const s = statusOf(e);
  if (s === 403 || s === 405 || s === 401) return true;
  const code = (e as { context?: { __code?: number; code?: number } })?.context?.code ?? (e as { code?: number })?.code;
  if (code === -32601 || code === -32010 || code === -32602 && /program accounts/i.test(msgOf(e))) return true;
  return /method not (found|supported|available|allowed)|not (supported|available|allowed|enabled)|unsupported|forbidden|disabled|not authori[sz]ed|upgrade (your )?plan|paid plan|excluded from account secondary indexes|too many accounts|response is too big|scan aborted/i.test(msgOf(e));
};

const COOLDOWN_BASE = [10, 30, 60];
/** 10 s, 30 s, 60 s, then doubling, never above 5 minutes. */
export const cooldownSec = (fails: number): number => Math.min(300, fails <= 3 ? COOLDOWN_BASE[Math.max(0, fails - 1)] : 60 * 2 ** (fails - 3));

export class MultiRpc implements PaperRpc {
  private ps: Provider[];
  private rr = 0;
  private nowMs: () => number; private log: (m: string) => void; private timeoutMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(providers: { url: string; rpc: PaperRpc; maxRps: number }[], o: MultiRpcOptions = {}) {
    this.nowMs = o.nowMs ?? Date.now; this.log = o.log ?? (() => {}); this.timeoutMs = o.timeoutMs ?? 20_000;
    this.ps = providers.map((p, idx) => ({
      idx, label: `#${idx + 1} ${hostOf(p.url)}`, rpc: p.rpc, limiter: new RateLimiter(() => p.maxRps, this.nowMs), secrets: secretValues({ RPC_URL: p.url }),
      fails: 0, cooldownUntil: 0, calls: 0, errors: 0, gpa: "unknown", callsAtReport: 0, errorsAtReport: 0,
    }));
  }
  get size(): number { return this.ps.length; }
  private healthy(p: Provider): boolean { return this.ps.length === 1 || p.cooldownUntil <= this.nowMs(); }

  /** Providers eligible now, in round-robin order starting after the last one used. */
  private order(eligible: (p: Provider) => boolean): Provider[] {
    const n = this.ps.length, out: Provider[] = [];
    for (let k = 0; k < n; k++) { const p = this.ps[(this.rr + k) % n]; if (eligible(p) && this.healthy(p)) out.push(p); }
    return out;
  }
  private scrub(p: Provider, e: unknown): Error {
    const m = redact(msgOf(e), p.secrets);
    const err = new Error(`${p.label}: ${m}`);
    const s = statusOf(e); if (s !== undefined) (err as unknown as { statusCode: number }).statusCode = s;
    return err;
  }
  private fail(p: Provider, e: unknown): Error {
    p.errors++; p.fails++;
    const sec = cooldownSec(p.fails);
    if (this.ps.length > 1) { p.cooldownUntil = this.nowMs() + sec * 1000; this.log(`[paper] rpc provider ${p.label} failed (${isRateLimit(e) ? "rate limited" : "error"}), cooling down ${sec}s`); }
    return this.scrub(p, e);
  }
  private async attempt<T>(p: Provider, fn: (r: PaperRpc) => Promise<T>): Promise<T> {
    p.calls++;
    return p.limiter.run(async () => {
      let t: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([fn(p.rpc), new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error("timeout")), this.timeoutMs); })]);
      } finally { if (t) clearTimeout(t); }
    });
  }
  private ok(p: Provider): void { p.fails = 0; p.cooldownUntil = 0; }

  /** One call, spread round-robin; on failure it is retried once on the next provider. */
  private async call<T>(fn: (r: PaperRpc) => Promise<T>, eligible: (p: Provider) => boolean = () => true): Promise<T> {
    const cands = this.order(eligible);
    if (!cands.length) throw this.lastError ?? new Error("no RPC provider is available (all cooling down)");
    this.rr = (cands[0].idx + 1) % this.ps.length;
    let last: Error | undefined;
    for (const p of cands.slice(0, 2)) {
      try { const v = await this.attempt(p, fn); this.ok(p); return v; } catch (e) { last = this.fail(p, e); this.lastError = last; }
    }
    throw last!;
  }
  private lastError: Error | undefined;

  getSlot(): Promise<bigint> { return this.call((r) => r.getSlot()); }
  getMultiple(keys: string[]): Promise<(Uint8Array | null)[]> { return this.call((r) => r.getMultiple(keys)); }
  getMultipleInfo(keys: string[]): Promise<({ data: Uint8Array; owner: string } | null)[]> {
    return this.call((r) => { if (!r.getMultipleInfo) throw new Error("getMultipleInfo is not available"); return r.getMultipleInfo(keys); }, (p) => !!p.rpc.getMultipleInfo);
  }
  accountExists(key: string): Promise<boolean> {
    return this.call((r) => { if (!r.accountExists) throw new Error("accountExists is not available"); return r.accountExists(key); }, (p) => !!p.rpc.accountExists);
  }

  /** getProgramAccounts: providers in order (starting round-robin), each at most once, skipping any that refused it before. */
  async getCurves(): Promise<{ key: string; data: Uint8Array }[]> {
    const cands = this.order((p) => p.gpa !== "unsupported");
    if (!cands.length) {
      if (this.ps.every((p) => p.gpa === "unsupported")) throw new Error("no RPC provider supports getProgramAccounts");
      throw this.lastError ?? new Error("no RPC provider is available for getProgramAccounts (all cooling down)");
    }
    this.rr = (cands[0].idx + 1) % this.ps.length;
    let last: Error | undefined;
    for (const p of cands) {
      try { const v = await this.attempt(p, (r) => r.getCurves()); this.ok(p); p.gpa = "ok"; return v; } catch (e) {
        if (isGpaUnsupported(e)) { p.gpa = "unsupported"; last = this.scrub(p, e); this.log(`[paper] rpc provider ${p.label} does not allow getProgramAccounts: not used for it again`); continue; }
        last = this.fail(p, e); this.lastError = last;
      }
    }
    throw last ?? new Error("getProgramAccounts failed on every provider");
  }

  /** JSON-safe per-provider health for /paper/status: hostnames only. */
  status(): { provider: string; healthy: boolean; cooldownSec: number; calls: number; errors: number; gpa: GpaState }[] {
    const now = this.nowMs();
    return this.ps.map((p) => ({ provider: p.label, healthy: this.healthy(p), cooldownSec: this.ps.length === 1 ? 0 : Math.max(0, Math.ceil((p.cooldownUntil - now) / 1000)), calls: p.calls, errors: p.errors, gpa: p.gpa }));
  }

  /** One line of per-provider call counts (since the last report, and in total). */
  reportLine(): string {
    const parts = this.ps.map((p) => {
      const s = `${p.label}: ${p.calls - p.callsAtReport} calls, ${p.errors - p.errorsAtReport} errors (total ${p.calls})`;
      p.callsAtReport = p.calls; p.errorsAtReport = p.errors;
      return s;
    });
    return `[paper] rpc usage since last report: ${parts.join("; ")}`;
  }
  /** Logs reportLine() every `ms` (default 10 minutes); returns the stop function. */
  startReporting(ms = 600_000): () => void {
    this.timer = setInterval(() => this.log(this.reportLine()), ms);
    this.timer.unref?.();
    return () => { if (this.timer) clearInterval(this.timer); };
  }
}
