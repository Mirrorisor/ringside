/**
 * Same-origin Hermes proxy (compose service `zk-hermes-proxy`, Caddy `handle /hermes/*`), so the /private page can fetch the Pyth update that
 * fills a request. Hermes needs PYTH_API_KEY, which stays here: it goes upstream in the Authorization header and is never returned, logged or
 * put in a URL.
 *
 *   GET /hermes/v2/updates/price/{publish_time}?ids[]=<feed>&encoding=base64&parsed=true
 *   GET /hermes/v2/updates/price/latest?ids[]=<feed>&encoding=base64&parsed=true
 *
 * Nothing else is forwarded, only for the configured feed ids, and nothing of the client's request beyond the validated values. Replies are
 * bounded in size and time, must be JSON, and are sent with this server's own headers.
 */
import http from "node:http";
import { isIP } from "node:net";
import { ipKey } from "./faucet.js";
import { parseSources } from "./sources.js";

export const DEFAULT_HERMES = "https://hermes.pyth.network";
const MAX_BYTES = 128 * 1024;
const TIMEOUT_MS = 5_000;
const CACHE_MS = 30_000;
const CACHE_ENTRIES = 256;
/** A timestamp at least this far in the past has its update already: the reply will not change. */
const SETTLED_SECS = 5;
const MAX_AHEAD_SECS = 60;
const MAX_IDS = 8;
const MAX_CLIENTS = 10_000;
const MAX_IN_FLIGHT = 16;
const FEED = /^(0x)?[0-9a-fA-F]{64}$/;
const PATH = /^\/hermes\/v2\/updates\/price\/(latest|\d{1,10})$/;

const bare = (id: string): string => id.toLowerCase().replace(/^0x/, "");

/**
 * The feed ids (bare hex) the proxy serves: ZK_HERMES_FEEDS (comma separated) when set, otherwise every `pyth:` feed (price or check source)
 * in the keeper's ZK_MARKET_SOURCES.
 */
export function allowedFeeds(env: { ZK_HERMES_FEEDS?: string; ZK_MARKET_SOURCES?: string }): Set<string> {
  const own = env.ZK_HERMES_FEEDS?.trim();
  if (own) {
    const ids = own.split(",").map((x) => x.trim()).filter(Boolean);
    if (!ids.every((id) => FEED.test(id))) throw new Error("ZK_HERMES_FEEDS must be a comma separated list of Pyth feed ids (64 hex digits)");
    return new Set(ids.map(bare));
  }
  const out = new Set<string>();
  if (!env.ZK_MARKET_SOURCES?.trim()) return out;
  for (const s of parseSources(env.ZK_MARKET_SOURCES).values()) {
    if (s.kind === "pyth") out.add(bare(s.feedId));
    else if ((s.kind === "hl" || s.kind === "paper") && s.check?.kind === "pyth") out.add(bare(s.check.feedId));
  }
  return out;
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
  /** Requests per window: per client (an IPv6 /64 is one client) and for everyone together (the key's quota). */
  limits?: { perIp: number; global: number; windowMs: number };
  maxBytes?: number;
  timeoutMs?: number;
  cacheMs?: number;
}

class Upstream extends Error { constructor(readonly status: number, readonly why: string) { super(why); } }

export function createHermesProxy(o: HermesProxyOpts): http.Server {
  const fetchFn = o.fetch ?? fetch, now = o.now ?? Date.now, log = o.log ?? (() => {});
  const trust = o.trustProxy ?? (() => false);
  const upstream = o.upstream ?? DEFAULT_HERMES;
  const limits = o.limits ?? { perIp: 60, global: 600, windowMs: 60_000 };
  const maxBytes = o.maxBytes ?? MAX_BYTES, timeoutMs = o.timeoutMs ?? TIMEOUT_MS, cacheMs = o.cacheMs ?? CACHE_MS;
  const cache = new Map<string, { until: number; body: Buffer }>();
  const seen = new Map<string, number>(); // client -> requests in this window
  let windowStart = now(), total = 0, inFlight = 0;

  const send = (res: http.ServerResponse, code: number, body: Buffer | object) => {
    const b = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "content-length": b.length, "x-content-type-options": "nosniff" });
    res.end(b);
  };
  const client = (req: http.IncomingMessage): string => {
    const remote = req.socket.remoteAddress ?? "unknown";
    if (trust(remote)) {
      const xff = req.headers["x-forwarded-for"];
      const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
      if (first && isIP(first)) return ipKey(first);
    }
    return ipKey(remote);
  };
  const limited = (req: http.IncomingMessage): boolean => {
    if (now() - windowStart >= limits.windowMs) { windowStart = now(); total = 0; seen.clear(); }
    const key = client(req);
    const n = seen.get(key) ?? 0;
    if (n >= limits.perIp || total >= limits.global || (n === 0 && seen.size >= MAX_CLIENTS)) return true;
    seen.set(key, n + 1);
    total++;
    return false;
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
      try { JSON.parse(body.toString("utf8")); } catch { throw new Upstream(502, "Hermes reply is not JSON"); }
      return body;
    } catch (e) {
      if (e instanceof Upstream) throw e;
      throw signal.aborted ? new Upstream(504, "Hermes timed out") : new Upstream(502, "Hermes request failed");
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const [path, ...rest] = (req.url ?? "").split("?");
    if (path === "/health") return send(res, 200, { ok: true });
    if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" });
    if (limited(req)) return send(res, 429, { error: "rate_limited" });
    const at = PATH.exec(path)?.[1];
    if (at === undefined) return send(res, 404, { error: "not_found" });
    const q = new URLSearchParams(rest.join("?"));
    const ids = q.getAll("ids[]"), encoding = q.getAll("encoding"), parsed = q.getAll("parsed");
    if ([...q.keys()].some((k) => k !== "ids[]" && k !== "encoding" && k !== "parsed") || ids.length < 1 || ids.length > MAX_IDS
      || encoding.length > 1 || (encoding[0] ?? "base64") !== "base64" || parsed.length > 1 || !["true", "false"].includes(parsed[0] ?? "true"))
      return send(res, 400, { error: "bad_request" });
    if (!ids.every((id) => FEED.test(id) && o.feeds.has(bare(id)))) return send(res, 403, { error: "feed_not_allowed" });
    const secs = Math.floor(now() / 1000);
    if (at !== "latest" && Number(at) > secs + MAX_AHEAD_SECS) return send(res, 400, { error: "bad_request" });
    if (!o.apiKey) return send(res, 503, { error: "unavailable" });

    const out = new URLSearchParams();
    for (const id of ids) out.append("ids[]", bare(id));
    out.append("encoding", "base64");
    out.append("parsed", parsed[0] ?? "true");
    const url = `${upstream}/v2/updates/price/${at === "latest" ? at : Number(at)}?${out}`;
    const settled = at !== "latest" && Number(at) <= secs - SETTLED_SECS;
    const hit = cache.get(url);
    if (hit && hit.until > now()) return send(res, 200, hit.body);
    if (inFlight >= MAX_IN_FLIGHT) return send(res, 503, { error: "busy" });
    inFlight++;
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
    } finally { inFlight--; }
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
