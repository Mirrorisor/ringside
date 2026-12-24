/**
 * Same-origin Hermes proxy (compose service `zk-hermes-proxy`, Caddy `handle /hermes/*`), so the /private page can fetch the Pyth update that
 * fills a request. Hermes needs PYTH_API_KEY, which stays here: it goes upstream in the Authorization header and is never returned, logged or
 * put in a URL.
 *
 *   GET /hermes/v2/updates/price/{publish_time}?ids[]=<feed>&encoding=base64&parsed=true
 *
 * Nothing else is forwarded, only for a publish_time of the last 30 days, only for the configured feed ids, and nothing of the client's request
 * beyond the validated values. Replies are bounded in size and time and are rebuilt from the signed update alone, with this server's own headers.
 */
import http from "node:http";
import { isIP } from "node:net";
import { ipKey } from "./faucet.js";

export const DEFAULT_HERMES = "https://hermes.pyth.network";
const MAX_BYTES = 128 * 1024;
/** A slot is held no longer than this; Hermes normally answers well inside it. */
const TIMEOUT_MS = 3_000;
const CACHE_MS = 30_000;
const CACHE_ENTRIES = 256;
/** A timestamp at least this far in the past has its update already: the reply will not change. */
const SETTLED_SECS = 5;
const MAX_AHEAD_SECS = 60;
/**
 * Older history is not served. The program accepts a pending close's price at any age, so this reaches well past an outage; the page offers no
 * fill beyond it (page/state.ts PYTH_HISTORY_MAX_SECS).
 */
export const MAX_AGE_SECS = 30 * 86_400;
/** Once half the global budget is used, a wide network (IPv6 /32, IPv4 /24) that already had this many upstream requests waits. */
const RESERVE_SHARE = 3;
/** Served when ZK_HERMES_FEEDS is unset: the pilot's SOL, BTC and ETH feeds (docs/zk-devnet.md). */
const DEFAULT_FEEDS = [
  "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
];
const MAX_IDS = 8;
const MAX_CLIENTS = 10_000;
const MAX_IN_FLIGHT = 16;
const SLOTS_PER_CLIENT = 2;
const SLOTS_PER_NET = 4;
/** The last slots go only to wide networks that hold none. */
const SLOTS_KEPT = 4;
const FEED = /^(0x)?[0-9a-fA-F]{64}$/;
const PATH = /^\/hermes\/v2\/updates\/price\/(\d{1,10})$/;

const bare = (id: string): string => id.toLowerCase().replace(/^0x/, "");

/** The feed ids (bare hex) the proxy serves: ZK_HERMES_FEEDS (comma separated) when set, otherwise the pilot's three majors. */
export function allowedFeeds(env: { ZK_HERMES_FEEDS?: string }): Set<string> {
  const own = env.ZK_HERMES_FEEDS?.trim();
  if (!own) return new Set(DEFAULT_FEEDS);
  const ids = own.split(",").map((x) => x.trim()).filter(Boolean);
  if (!ids.every((id) => FEED.test(id))) throw new Error("ZK_HERMES_FEEDS must be a comma separated list of Pyth feed ids (64 hex digits)");
  return new Set(ids.map(bare));
}

/** HERMES_URL, https only and without credentials, query or fragment, so the key only ever travels over TLS to that base. */
export function hermesUpstream(url: string | undefined): string {
  const raw = url?.trim() || DEFAULT_HERMES;
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error("HERMES_URL is not a valid URL"); }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) throw new Error("HERMES_URL must be a plain https URL");
  return (u.origin + u.pathname).replace(/\/+$/, "");
}

export interface HermesProxyOpts {
  apiKey?: string;
  /** Bare hex feed ids (allowedFeeds). */
  feeds: Set<string>;
  upstream?: string;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (m: string) => void;
  /** Which socket peer may name the client in X-Forwarded-For (faucet-server.ts `trustedProxyFromEnv`). Default: nobody. */
  trustProxy?: (remote: string | undefined) => boolean;
  /** Refuse (503) a peer that is not the trusted proxy, or that names no client, rather than count everyone as that one address. */
  requireProxy?: boolean;
  /**
   * Per window. `perIp`: valid requests of one client (an IPv6 /64 is one client). `perNet`: requests to Hermes from one IPv6 /48 or IPv4 /24.
   * `global`: requests to Hermes from everyone (the key's quota), half of it kept for wide networks that have asked little. Refused and cached
   * requests cost no quota and are not counted to the last two.
   */
  limits?: { perIp: number; perNet: number; global: number; windowMs: number };
  maxBytes?: number;
  timeoutMs?: number;
  cacheMs?: number;
}

/** The /48 of an IPv6 client key (ipKey gives its /64) or the /24 of an IPv4 one. */
function netKey(client: string): string {
  if (client.endsWith("::/64")) return client.split(":").slice(0, 3).join(":");
  return isIP(client) === 4 ? client.split(".").slice(0, 3).join(".") : client;
}

/** The wider group of a client: the /32 of an IPv6 client key, or the /24 of an IPv4 one. */
function wideKey(client: string): string {
  return client.endsWith("::/64") ? client.split(":").slice(0, 2).join(":") : netKey(client);
}

/** The signed update is all the page reads, so it is all that is passed on. Null when the reply has none that can be. */
function signedOnly(body: Buffer, apiKey: string): Buffer | null {
  const data = (JSON.parse(body.toString("utf8")) as { binary?: { data?: unknown } } | null)?.binary?.data;
  if (!Array.isArray(data) || !data.length || !data.every((d) => typeof d === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(d) && !Buffer.from(d, "base64").includes(apiKey))) return null;
  return Buffer.from(JSON.stringify({ binary: { encoding: "base64", data } }));
}

class Upstream extends Error { constructor(readonly status: number, readonly why: string) { super(why); } }

export function createHermesProxy(o: HermesProxyOpts): http.Server {
  const fetchFn = o.fetch ?? fetch, now = o.now ?? Date.now, log = o.log ?? (() => {});
  const trust = o.trustProxy ?? (() => false);
  const upstream = o.upstream ?? DEFAULT_HERMES;
  const limits = o.limits ?? { perIp: 12, perNet: 60, global: 600, windowMs: 60_000 };
  const maxBytes = o.maxBytes ?? MAX_BYTES, timeoutMs = o.timeoutMs ?? TIMEOUT_MS, cacheMs = o.cacheMs ?? CACHE_MS;
  const cache = new Map<string, { until: number; body: Buffer }>();
  // This window's counts: every valid request by client; the ones that went to Hermes by network, by wide network and in total.
  const seen = new Map<string, number>(), nets = new Map<string, number>(), wides = new Map<string, number>();
  // Requests to Hermes not yet answered, by client, network and wide network.
  const holding = new Map<string, number>();
  let windowStart = now(), total = 0, inFlight = 0;

  const send = (res: http.ServerResponse, code: number, body: Buffer | object) => {
    const b = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "content-length": b.length, "x-content-type-options": "nosniff" });
    res.end(b);
  };
  /** The client's key, or null when a proxy is required and this request did not come through it. */
  const client = (req: http.IncomingMessage): string | null => {
    const remote = req.socket.remoteAddress ?? "unknown";
    if (trust(remote)) {
      const xff = req.headers["x-forwarded-for"];
      const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
      if (first && isIP(first)) return ipKey(first);
    }
    return o.requireProxy ? null : ipKey(remote);
  };
  const roll = () => {
    if (now() - windowStart < limits.windowMs) return;
    windowStart = now(); total = 0; seen.clear(); nets.clear(); wides.clear();
  };
  /** Counts a valid request of `key`; false when the client is over its limit. A full table forgets its oldest entry, it never locks new clients out. */
  const admit = (key: string): boolean => {
    const n = seen.get(key) ?? 0;
    if (n >= limits.perIp) return false;
    if (n === 0 && seen.size >= MAX_CLIENTS) seen.delete(seen.keys().next().value!);
    seen.set(key, n + 1);
    return true;
  };
  /** Counts a request about to go to Hermes; false when the network's share or the global budget does not allow it. */
  const spend = (key: string): boolean => {
    const net = netKey(key), wide = wideKey(key), theirs = nets.get(net) ?? 0, around = wides.get(wide) ?? 0;
    if (total >= limits.global || theirs >= limits.perNet || (total >= limits.global / 2 && around >= RESERVE_SHARE)) return false;
    nets.set(net, theirs + 1);
    wides.set(wide, around + 1);
    total++;
    return true;
  };
  const held = (key: string) => [`c ${key}`, `n ${netKey(key)}`, `w ${wideKey(key)}`];
  /** Whether a slot to Hermes is free for this client. */
  const free = (key: string): boolean => {
    const [mine, net, wide] = held(key).map((k) => holding.get(k) ?? 0);
    return inFlight < MAX_IN_FLIGHT && mine < SLOTS_PER_CLIENT && net < SLOTS_PER_NET && (inFlight < MAX_IN_FLIGHT - SLOTS_KEPT || wide === 0);
  };
  const hold = (key: string, n: 1 | -1) => {
    inFlight += n;
    for (const k of held(key)) { const v = (holding.get(k) ?? 0) + n; if (v) holding.set(k, v); else holding.delete(k); }
  };

  /** One Hermes request. Errors carry a fixed reason only: never the upstream body or an exception text (either could quote the key). */
  async function ask(url: string): Promise<Buffer> {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const r = await fetchFn(url, { headers: { authorization: `Bearer ${o.apiKey}`, accept: "application/json" }, redirect: "error", signal });
      if (!r.ok) {
        await r.body?.cancel().catch(() => {});
        throw new Upstream(r.status === 404 ? 404 : 502, `Hermes answered ${r.status}`);
      }
      const parts: Uint8Array[] = [];
      let size = 0;
      const reader = r.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) { await reader.cancel().catch(() => {}); throw new Upstream(502, "Hermes reply too large"); }
        parts.push(value);
      }
      const body = Buffer.concat(parts);
      if (body.includes(o.apiKey!)) throw new Upstream(502, "Hermes reply refused");
      let signed: Buffer | null;
      try { signed = signedOnly(body, o.apiKey!); } catch { throw new Upstream(502, "Hermes reply is not JSON"); }
      if (!signed) throw new Upstream(502, "Hermes reply without a signed update");
      return signed;
    } catch (e) {
      if (e instanceof Upstream) throw e;
      throw signal.aborted ? new Upstream(504, "Hermes timed out") : new Upstream(502, "Hermes request failed");
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const [path, ...rest] = (req.url ?? "").split("?");
    if (path === "/health") return send(res, 200, { ok: true });
    if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" });
    const at = PATH.exec(path)?.[1];
    if (at === undefined) return send(res, 404, { error: "not_found" });
    const q = new URLSearchParams(rest.join("?"));
    const ids = q.getAll("ids[]"), encoding = q.getAll("encoding"), parsed = q.getAll("parsed");
    if ([...q.keys()].some((k) => k !== "ids[]" && k !== "encoding" && k !== "parsed") || ids.length < 1 || ids.length > MAX_IDS
      || encoding.length > 1 || (encoding[0] ?? "base64") !== "base64" || parsed.length > 1 || !["true", "false"].includes(parsed[0] ?? "true"))
      return send(res, 400, { error: "bad_request" });
    if (!ids.every((id) => FEED.test(id) && o.feeds.has(bare(id)))) return send(res, 403, { error: "feed_not_allowed" });
    const secs = Math.floor(now() / 1000), ts = Number(at);
    if (ts > secs + MAX_AHEAD_SECS || ts < secs - MAX_AGE_SECS) return send(res, 400, { error: "bad_request" });
    if (!o.apiKey) return send(res, 503, { error: "unavailable" });

    const out = new URLSearchParams();
    for (const id of ids) out.append("ids[]", bare(id));
    out.append("encoding", "base64");
    out.append("parsed", parsed[0] ?? "true");
    const url = `${upstream}/v2/updates/price/${ts}?${out}`;
    const settled = ts <= secs - SETTLED_SECS;
    roll();
    const key = client(req);
    if (key === null) return send(res, 503, { error: "unavailable" });
    if (!admit(key)) return send(res, 429, { error: "rate_limited" });
    const hit = cache.get(url);
    if (hit && hit.until > now()) return send(res, 200, hit.body);
    if (!free(key)) return send(res, 503, { error: "busy" });
    if (!spend(key)) return send(res, 429, { error: "rate_limited" });
    hold(key, 1);
    try {
      const body = await ask(url);
      if (settled) {
        cache.delete(url);
        cache.set(url, { until: now() + cacheMs, body });
        if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
      }
      return send(res, 200, body);
    } catch (e) {
      const u = e instanceof Upstream ? e : new Upstream(502, "Hermes request failed");
      log(`hermes proxy: ${u.why}`);
      return send(res, u.status, { error: u.status === 404 ? "not_found" : "upstream" });
    } finally { hold(key, -1); }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      log("hermes proxy: unexpected server error");
      if (!res.headersSent) send(res, 500, { error: "internal" });
    });
  });
  server.requestTimeout = 10_000; server.headersTimeout = 10_000;
  return server;
}
