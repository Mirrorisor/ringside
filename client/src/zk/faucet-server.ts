/**
 * Faucet HTTP server + the real chain adapter (used by faucet-cli, its own process: compose service `zk-faucet`, ZK_FAUCET=1).
 *
 *   POST /zk-faucet/claim  {wallet, day, signature}  signature = base64 of the 64-byte ed25519 signature over the claim message
 *   GET  /zk-faucet/status                            {remainingToday, faucetUsdc, faucetSol}
 *
 * Listens on the compose network only (never published); Caddy proxies /zk-faucet/* here and sets X-Forwarded-For to the real client
 * address (Caddy replaces any value the client sent, it does not append). The FIRST hop is used, and only when the TCP peer is the configured trusted proxy (FAUCET_TRUSTED_PROXY, see trustedProxyFromEnv);
 * with none configured the socket address is used and X-Forwarded-For is ignored.
 * Request bodies are capped at 2 KB and must be JSON. Errors are `{error: code}` and never carry exception text.
 * The faucet keypair is read once; neither its path nor its bytes are ever logged or returned.
 */
import http from "node:http";
import { statSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { CLAIM_SOL, CLAIM_USDC, Faucet, FaucetError } from "./faucet.js";
import type { ChainStatus, FaucetChain, PreparedPayout } from "./faucet.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Base58 (Solana signature text) without a new dependency. */
export function base58(bytes: Uint8Array): string {
  let n = 0n; for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = ""; while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = "1" + out; else break; }
  return out;
}

export const MAX_BODY = 2048;
const USDC_DECIMALS = 6;

/** Reads the faucet keypair. Error messages never contain the path or any file content. */
export function loadFaucetKeypair(path: string): Keypair {
  let st;
  try { st = statSync(path); } catch { throw new Error("faucet keypair file is missing (create it on the host before starting the service)"); }
  if (st.isDirectory()) throw new Error("faucet keypair path is a directory: Docker creates one when the host file is missing; remove it and copy the keypair file in");
  try {
    const arr = JSON.parse(readFileSync(path, "utf8"));
    return Keypair.fromSecretKey(Uint8Array.from(arr));
  } catch { throw new Error("faucet keypair file is not a valid Solana keypair (JSON array of 64 bytes)"); }
}

/**
 * The mint the faucet pays out, after refusing a faucet key that is any listed market's authority: the authority prices and pays out a market,
 * so it must never sit behind the public faucet endpoint. `envMint` (ZK_FAUCET_MINT) wins; otherwise the first listed market's mint.
 * Errors never quote a key.
 */
export function faucetMint(faucet: PublicKey, markets: Iterable<{ id: number; authority?: PublicKey; usdcMint: PublicKey }>, envMint?: string): PublicKey {
  const list = [...markets];
  const owned = list.find((m) => m.authority?.equals(faucet));
  if (owned) throw new Error(`the faucet key is market ${owned.id}'s authority; give the faucet its own funded key`);
  if (envMint?.trim()) {
    try { return new PublicKey(envMint.trim()); } catch { throw new Error("ZK_FAUCET_MINT is not a valid address"); }
  }
  const first = list[0]?.usdcMint;
  if (!first) throw new Error("no USDC mint: set ZK_FAUCET_MINT or wait until a market exists");
  return first;
}

/** The ONE payout transaction: idempotent recipient ATA (faucet pays rent), 1,000 USDC checked transfer, 0.05 SOL. */
export function buildPayoutTx(a: { faucet: PublicKey; mint: PublicKey; wallet: PublicKey; blockhash: string; lastValidBlockHeight: number }): Transaction {
  const from = getAssociatedTokenAddressSync(a.mint, a.faucet), to = getAssociatedTokenAddressSync(a.mint, a.wallet);
  const tx = new Transaction({ feePayer: a.faucet, blockhash: a.blockhash, lastValidBlockHeight: a.lastValidBlockHeight });
  tx.add(
    createAssociatedTokenAccountIdempotentInstruction(a.faucet, to, a.wallet, a.mint),
    createTransferCheckedInstruction(from, a.mint, to, a.faucet, BigInt(CLAIM_USDC) * 10n ** BigInt(USDC_DECIMALS), USDC_DECIMALS),
    SystemProgram.transfer({ fromPubkey: a.faucet, toPubkey: a.wallet, lamports: Math.round(CLAIM_SOL * 1e9) }),
  );
  return tx;
}

export function solanaFaucetChain(conn: Connection, kp: Keypair, mint: PublicKey): FaucetChain {
  const ata = getAssociatedTokenAddressSync(mint, kp.publicKey);
  return {
    async balances() {
      const lamports = await conn.getBalance(kp.publicKey, "confirmed");
      let usdc = 0;
      try { usdc = Number((await conn.getTokenAccountBalance(ata, "confirmed")).value.uiAmountString ?? 0); } catch { /* no token account yet: 0 */ }
      return { usdc, sol: lamports / 1e9 };
    },
    async prepare(wallet): Promise<PreparedPayout> {
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
      const tx = buildPayoutTx({ faucet: kp.publicKey, mint, wallet: new PublicKey(wallet), blockhash, lastValidBlockHeight });
      tx.sign(kp);
      return { signature: base58(tx.signature!), raw: tx.serialize().toString("base64"), lastValidBlockHeight };
    },
    async broadcast(raw) { await conn.sendRawTransaction(Buffer.from(raw, "base64"), { maxRetries: 3 }); },
    async status(signature, lastValid): Promise<ChainStatus> {
      const { value } = await conn.getSignatureStatuses([signature], { searchTransactionHistory: true });
      const s = value[0];
      if (s) {
        if (s.err) return "failed";
        if (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized") return "confirmed";
        return "pending";
      }
      return (await conn.getBlockHeight("confirmed")) > lastValid ? "expired" : "pending";
    },
  };
}

const unmap = (a: string) => (a.startsWith("::ffff:") ? a.slice(7) : a).toLowerCase();

/**
 * The one peer allowed to set X-Forwarded-For: Caddy, named by FAUCET_TRUSTED_PROXY (comma-separated IPs and/or hostnames, e.g. the compose service
 * name `caddy`). Hostnames are resolved now and again every `refreshMs` (a restarted Caddy gets a new address); a name that does not resolve trusts
 * nothing until it does. Unset or empty: nothing is trusted and the socket address is used. Call `stop()` to end the refresh timer.
 */
export async function trustedProxyFromEnv(spec: string | undefined, refreshMs = 60_000, log: (m: string) => void = () => {}): Promise<{ trust: (remote: string | undefined) => boolean; stop: () => void }> {
  const entries = (spec ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const literal = new Set<string>(), names: string[] = [];
  for (const e of entries) { if (isIP(e)) literal.add(unmap(e)); else names.push(e); }
  let resolved = new Set<string>();
  const refresh = async () => {
    const next = new Set<string>();
    for (const n of names) {
      try { for (const r of await lookup(n, { all: true })) next.add(unmap(r.address)); } catch { log("faucet: could not resolve a trusted proxy name; trusting nothing for it until it resolves"); }
    }
    resolved = next;
  };
  await refresh();
  const timer = names.length ? setInterval(() => { refresh().catch(() => {}); }, refreshMs) : null;
  timer?.unref();
  return {
    trust: (remote) => !!remote && (literal.has(unmap(remote)) || resolved.has(unmap(remote))),
    stop: () => { if (timer) clearInterval(timer); },
  };
}

export interface ServerOpts { faucet: Faucet; log?: (m: string) => void; trustProxy?: (remote: string | undefined) => boolean }

export function createFaucetServer(o: ServerOpts): http.Server {
  const log = o.log ?? (() => {});
  const trust = o.trustProxy ?? (() => false); // no trusted proxy configured: the socket address only
  const send = (res: http.ServerResponse, code: number, body: unknown) => {
    const s = JSON.stringify(body);
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(s), "x-content-type-options": "nosniff" });
    res.end(s);
  };
  const clientIp = (req: http.IncomingMessage): string => {
    const remote = req.socket.remoteAddress ?? "unknown";
    if (trust(remote)) {
      const xff = req.headers["x-forwarded-for"];
      const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
      if (first && isIP(first)) return first;
    }
    return remote;
  };
  const readBody = (req: http.IncomingMessage) => new Promise<string>((resolve, reject) => {
    let n = 0, over = false; const parts: Buffer[] = [];
    // Past the cap: keep only counting (the rest is discarded as it arrives, bounded by the request timeout), answer 413 once.
    req.on("data", (c: Buffer) => { n += c.length; if (n > MAX_BODY) { if (!over) { over = true; parts.length = 0; reject(new FaucetErrorHttp(413)); } } else if (!over) parts.push(c); });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", () => reject(new FaucetErrorHttp(400)));
  });

  const server = http.createServer(async (req, res) => {
    try {
      const path = (req.url ?? "").split("?")[0];
      if (path === "/zk-faucet/status") {
        if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" });
        return send(res, 200, await o.faucet.status());
      }
      if (path === "/zk-faucet/claim") {
        if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
        const declared = Number(req.headers["content-length"]);
        if (declared > MAX_BODY) { req.resume(); return send(res, 413, { error: "too_large" }); }
        if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return send(res, 415, { error: "unsupported_media_type" });
        let body: any;
        try { body = JSON.parse(await readBody(req)); } catch (e) {
          if (e instanceof FaucetErrorHttp) { return send(res, e.status, { error: e.status === 413 ? "too_large" : "bad_request" }); }
          return send(res, 400, { error: "bad_request" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 400, { error: "bad_request" });
        try {
          return send(res, 200, await o.faucet.claim({ wallet: body.wallet, day: body.day, signature: body.signature, ip: clientIp(req) }));
        } catch (e) {
          if (e instanceof FaucetError) return send(res, e.http, { error: e.code });
          log("faucet: unexpected error handling a claim");
          return send(res, 500, { error: "internal" });
        }
      }
      return send(res, 404, { error: "not_found" });
    } catch {
      log("faucet: unexpected server error");
      if (!res.headersSent) send(res, 500, { error: "internal" });
    }
  });
  server.requestTimeout = 10_000; server.headersTimeout = 10_000; // slow or endless uploads are cut off
  return server;
}
class FaucetErrorHttp extends Error { constructor(readonly status: number) { super("http"); } }
