/**
 * Ringside credit issuer (agents spec, section 6; A PR6).
 *
 * Sells bundles of blind-signed credits for x402 payments. The kit blinds a
 * bundle of credit messages and posts them to /credits/buy. Without a payment
 * the issuer answers 402 with a quote (x402 v2 `PAYMENT-REQUIRED` header);
 * with one (`PAYMENT-SIGNATURE`), it settles through the facilitator, signs
 * each blinded message with this month's key and returns the blind
 * signatures. It learns the paying wallet and the bundle size, never the
 * credits themselves.
 *
 * Quotes are stateless: the nonce carries its own expiry and an HMAC over the
 * bundle size and price, so the issuer only settles quotes it made, and the
 * facilitator burns each nonce once.
 *
 * Keys: one per UTC month (keys.ts), published at
 * /.well-known/ringside-credit-keys.json.
 *
 * Logs (spec section 9): payment signature, bundle size, key month. Never the
 * blinded messages or any credit.
 *
 * Devnet only until the legal view and the outside audit (decision 9).
 */
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { address, createSolanaRpc, type Address } from "@solana/kit";
import { detectCluster } from "../cluster.js";
import { DEVNET_USDC, X402_NETWORKS, type PaymentPayload, type PaymentRequirements, type SettleResponse } from "../facilitator.js";
import { clientIp } from "../txpolicy.js";
import { installLogRedaction } from "../logredact.js";
import { blindSign, publicNumbers } from "./blindrsa.js";
import { KeyStore, keyIdOf, monthOf, type CreditCluster } from "./keys.js";

export const KEY_LIST_PATH = "/.well-known/ringside-credit-keys.json";
export const BUY_PATH = "/credits/buy";

/** What the issuer needs from the facilitator: an in-process Facilitator or HttpSettler. */
export interface Settler {
  settle(payload: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse>;
}

/** Calls the facilitator's /settle over HTTP with its bearer token. */
export class HttpSettler implements Settler {
  constructor(private url: string, private token: string, private fetchImpl: typeof fetch = fetch) {}
  async settle(payload: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    const r = await this.fetchImpl(new URL("/settle", this.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: req }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!r.ok) throw new Error(`facilitator answered ${r.status}`);
    return (await r.json()) as SettleResponse;
  }
}

export interface IssuerConfig {
  cluster: CreditCluster;
  /** Bundle sizes on sale and their prices in USDC base units. Devnet: 100 credits for 1 USDC (spec section 10). */
  bundles: Record<number, bigint>;
  usdcMint: Address;
  treasury: Address;
  /** The facilitator's fee payer, named in every quote. */
  feePayer: Address;
  /** Secret for quote nonces (32 bytes or more). */
  quoteSecret: string;
  quoteTtlSeconds: number;
  /** Public URL of the buy path, for the x402 `resource` field. */
  resourceUrl: string;
}

export const DEFAULT_BUNDLES: Record<number, bigint> = { 100: 1_000_000n };

export type BuyResult =
  | { status: 200; body: { month: string; keyId: string; blindSignatures: string[] }; paymentResponse: SettleResponse }
  | { status: 402; body: { error: string; message: string }; paymentRequired: PaymentRequiredBody }
  | { status: number; body: { error: string; message: string } };

export interface PaymentRequiredBody {
  x402Version: 2;
  error?: string;
  resource: { url: string; description: string; mimeType: string };
  accepts: PaymentRequirements[];
}

const b64json = (v: unknown) => Buffer.from(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x))).toString("base64");

/** Unpaid quote and buy attempts allowed per client IP per window (OC-11). */
const UNPAID_MAX = 20;
const UNPAID_WINDOW_MS = 10 * 60_000;
const MAX_TRACKED = 10_000;

export interface BuyContext {
  /** The caller's address, for the unpaid-attempt cap. */
  ip?: string;
}

export class Issuer {
  private network: string;
  /** Quote nonce -> the batch it was claimed for, and the result once paid, so a retry after an unconfirmed settle gets the same signatures and no other batch. */
  private claims = new Map<string, { batch: string; exp: number; done?: BuyResult & { status: 200 } }>();
  private unpaid = new Map<string, number[]>();

  constructor(
    readonly config: IssuerConfig,
    private keys: KeyStore,
    private settler: Settler,
    private opts: { now?: () => number; log?: (line: string) => void; sign?: typeof blindSign; unpaid?: { max: number; windowMs: number } } = {},
  ) {
    if (Buffer.byteLength(config.quoteSecret) < 32) throw new Error("The quote secret must be at least 32 bytes.");
    this.network = X402_NETWORKS[config.cluster];
    for (const [n, price] of Object.entries(config.bundles)) {
      if (!(Number(n) >= 1 && Number(n) <= 1_000 && Number.isInteger(Number(n))) || price <= 0n) throw new Error("bundles are 1 to 1,000 credits at a positive price");
    }
  }

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  /** The current month's key, made on first use. */
  sellingKey() {
    const month = monthOf(this.now());
    const priv = this.keys.getOrCreate(month);
    return { month, priv, pub: createPublicKey(priv) };
  }

  keyList() {
    this.sellingKey(); // so this month's key exists before anyone blinds against the list
    return this.keys.published(this.config.cluster, this.now());
  }

  private mac(rand: Buffer, exp: number, bundle: number, price: bigint) {
    const h = createHmac("sha256", this.config.quoteSecret).update("ringside-credit-quote-v1").update(this.network).update(rand);
    const tail = Buffer.alloc(14);
    tail.writeUInt32BE(exp, 0);
    tail.writeUInt16BE(bundle, 4);
    tail.writeBigUInt64BE(price, 6);
    return h.update(tail).digest().subarray(0, 16);
  }

  /** A fresh quote nonce: 12 random bytes, expiry (u32 seconds), 16-byte MAC, base64url. */
  quoteNonce(bundle: number): string {
    const rand = randomBytes(12);
    const exp = Math.floor(this.now() / 1000) + this.config.quoteTtlSeconds;
    const e = Buffer.alloc(4);
    e.writeUInt32BE(exp);
    return Buffer.concat([rand, e, this.mac(rand, exp, bundle, this.config.bundles[bundle])]).toString("base64url");
  }

  /** True if the issuer made this nonce for this bundle at today's price, and it hasn't expired. */
  checkNonce(nonce: unknown, bundle: number): boolean {
    if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return false;
    const raw = Buffer.from(nonce, "base64url");
    if (raw.length !== 32) return false;
    const rand = raw.subarray(0, 12);
    const exp = raw.readUInt32BE(12);
    if (exp * 1000 < this.now()) return false;
    return timingSafeEqual(raw.subarray(16), this.mac(rand, exp, bundle, this.config.bundles[bundle]));
  }

  requirements(bundle: number, nonce = this.quoteNonce(bundle)): PaymentRequirements {
    const c = this.config;
    return {
      scheme: "exact",
      network: this.network,
      amount: c.bundles[bundle].toString(),
      asset: c.usdcMint,
      payTo: c.treasury,
      maxTimeoutSeconds: c.quoteTtlSeconds,
      extra: { feePayer: c.feePayer, nonce },
    };
  }

  paymentRequired(bundle: number, error?: string): PaymentRequiredBody {
    return {
      x402Version: 2,
      ...(error ? { error } : {}),
      resource: { url: this.config.resourceUrl, description: `${bundle} Ringside credits`, mimeType: "application/json" },
      accepts: [this.requirements(bundle)],
    };
  }

  /** POST /credits/buy, transport-free. `payment` is the decoded PAYMENT-SIGNATURE header, if any. */
  async buy(body: unknown, payment: PaymentPayload | undefined, ctx: BuyContext = {}): Promise<BuyResult> {
    const ip = ctx.ip ?? "unknown";
    if (this.unpaidCount(ip) >= (this.opts.unpaid?.max ?? UNPAID_MAX)) {
      return { status: 429, body: { error: "too_many_unpaid", message: "Too many unpaid attempts from this address. Try again later." } };
    }
    const out = await this.buyInner(body, payment);
    if (out.status !== 200) this.noteUnpaid(ip);
    return out;
  }

  private unpaidCount(ip: string) {
    const cut = this.now() - (this.opts.unpaid?.windowMs ?? UNPAID_WINDOW_MS);
    const xs = (this.unpaid.get(ip) ?? []).filter((t) => t > cut);
    if (xs.length) this.unpaid.set(ip, xs);
    else this.unpaid.delete(ip);
    return xs.length;
  }

  private noteUnpaid(ip: string) {
    if (!this.unpaid.has(ip) && this.unpaid.size >= MAX_TRACKED) this.unpaid.delete(this.unpaid.keys().next().value as string);
    this.unpaid.set(ip, [...(this.unpaid.get(ip) ?? []), this.now()]);
  }

  private async buyInner(body: unknown, payment: PaymentPayload | undefined): Promise<BuyResult> {
    const b = body as { bundle?: unknown; keyId?: unknown; blinded?: unknown };
    const bundle = Number(b?.bundle);
    if (!Number.isInteger(bundle) || this.config.bundles[bundle] === undefined) {
      return { status: 400, body: { error: "bad_bundle", message: `Bundles on sale: ${Object.keys(this.config.bundles).join(", ")} credits.` } };
    }
    const key = this.sellingKey();
    const keyId = keyIdOf(key.pub).toString("base64url");
    if (b.keyId !== keyId) return { status: 409, body: { error: "key_rotated", message: "Blind against this month's key from the key list, then retry." } };
    if (!Array.isArray(b.blinded) || b.blinded.length !== bundle || !b.blinded.every((x) => typeof x === "string" && x.length <= 400)) {
      return { status: 400, body: { error: "bad_blinded", message: `Send exactly ${bundle} blinded messages (base64).` } };
    }
    const blinded = (b.blinded as string[]).map((x) => Buffer.from(x, "base64"));
    if (blinded.some((x) => x.length !== 256)) return { status: 400, body: { error: "bad_blinded", message: "Each blinded message is 256 bytes." } };
    if (new Set(b.blinded as string[]).size !== bundle) return { status: 400, body: { error: "bad_blinded", message: "Blinded messages must differ." } };
    // Cheap range check before quoting; the signing itself waits for a quote this issuer made.
    const { n } = publicNumbers(key.pub);
    if (blinded.some((x) => { const v = BigInt("0x" + x.toString("hex")); return v === 0n || v >= n; })) {
      return { status: 400, body: { error: "bad_blinded", message: "A blinded message is not valid for this key." } };
    }

    if (!payment) return { status: 402, body: { error: "payment_required", message: "Pay with x402." }, paymentRequired: this.paymentRequired(bundle) };
    const nonce = payment?.accepted?.extra?.nonce;
    if (!this.checkNonce(nonce, bundle)) {
      return { status: 402, body: { error: "quote_invalid", message: "The quote expired or was not for this bundle. Pay the new quote." }, paymentRequired: this.paymentRequired(bundle, "quote_invalid") };
    }

    // A nonce is bound to the first batch it is used with: a retry with the same batch (after an
    // unconfirmed settle) gets the same result, and any other batch is refused.
    const batch = createHash("sha256").update(keyId).update(Buffer.concat(blinded)).digest("hex");
    const nowMs = this.now();
    for (const [k, v] of this.claims) if (v.exp < nowMs) this.claims.delete(k);
    const claim = this.claims.get(nonce as string);
    if (claim && claim.batch !== batch) {
      return { status: 409, body: { error: "nonce_bound", message: "This quote is tied to another batch. Ask for a new quote." } };
    }
    if (claim?.done) return claim.done;
    if (!claim) this.claims.set(nonce as string, { batch, exp: Number(Buffer.from(nonce as string, "base64url").readUInt32BE(12)) * 1000 });

    // Settle first: no RSA private operation happens for a payment that did not settle.
    let settled: SettleResponse;
    try {
      settled = await this.settler.settle(payment, this.requirements(bundle, nonce as string));
    } catch (e) {
      console.error(`[issuer] facilitator: ${(e as Error)?.message ?? e}`);
      return { status: 503, body: { error: "facilitator_unavailable", message: "Payments are unavailable. Retry shortly." } };
    }
    if (!settled.success) {
      // Unconfirmed: the payment may still land. Offer no new quote; the buyer retries the same payment.
      if (settled.errorReason === "unconfirmed") return { status: 402, body: { error: "unconfirmed", message: "The payment is not confirmed yet. Retry the same request with the same payment." } };
      return { status: 402, body: { error: settled.errorReason, message: settled.errorMessage }, paymentRequired: this.paymentRequired(bundle, settled.errorReason) };
    }
    let sigs: Buffer[];
    try {
      const sign = this.opts.sign ?? blindSign;
      sigs = blinded.map((m) => sign(key.priv, m));
    } catch {
      // The range check above makes this unreachable; the payment is settled, so a retry with the same quote returns it.
      return { status: 500, body: { error: "sign_failed", message: "Signing failed. Retry with the same quote." } };
    }
    // Spec section 9: payment signature, bundle size, key month.
    (this.opts.log ?? console.log)(`[issuer] sold ${JSON.stringify({ signature: settled.transaction, bundle, month: key.month })}`);
    const ok = { status: 200 as const, body: { month: key.month, keyId, blindSignatures: sigs.map((s) => s.toString("base64")) }, paymentResponse: settled };
    const c = this.claims.get(nonce as string);
    if (c) c.done = ok;
    return ok;
  }
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const MAX_BODY = 512 * 1024;

function readPaymentHeader(req: IncomingMessage): PaymentPayload | undefined | null {
  const h = req.headers["payment-signature"];
  const v = Array.isArray(h) ? h[0] : h;
  if (!v) return undefined;
  if (v.length > 16_384) return null;
  try {
    return JSON.parse(Buffer.from(v, "base64").toString("utf8")) as PaymentPayload;
  } catch {
    return null;
  }
}

export function createIssuerServer(issuer: Issuer, opts: { trustProxy?: boolean } = {}) {
  const hops = opts.trustProxy ? 1 : 0;
  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  };
  return createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === KEY_LIST_PATH) {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
        return res.end(JSON.stringify(issuer.keyList()));
      }
      if (req.method === "POST" && req.url === BUY_PATH) {
        const payment = readPaymentHeader(req);
        if (payment === null) return send(res, 400, { error: "bad_payment_header", message: "PAYMENT-SIGNATURE must be base64 JSON." });
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const c of req) {
          size += (c as Buffer).length;
          if (size > MAX_BODY) return send(res, 413, { error: "body_too_large", message: "Request body is too large." });
          chunks.push(c as Buffer);
        }
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return send(res, 400, { error: "bad_json", message: "Body must be JSON." });
        }
        const out = await issuer.buy(body, payment, { ip: clientIp(req, hops) });
        const headers: Record<string, string> = {};
        if ("paymentRequired" in out) headers["payment-required"] = b64json(out.paymentRequired);
        if ("paymentResponse" in out) headers["payment-response"] = b64json(out.paymentResponse);
        return send(res, out.status, out.body, headers);
      }
      return send(res, 404, { error: "not_found", message: "Not found." });
    } catch (e) {
      console.error(`[issuer] error: ${(e as Error).message}`);
      return send(res, 500, { error: "internal", message: "Internal error." });
    }
  });
}

const USAGE = `Set RPC_URL (devnet), ISSUER_KEY_DIR (private, mode 700), ISSUER_QUOTE_SECRET (>= 32 bytes), ISSUER_TREASURY,
ISSUER_FACILITATOR_URL, ISSUER_FACILITATOR_TOKEN, ISSUER_FEE_PAYER (the facilitator's), ISSUER_PUBLIC_URL.
Optional: ISSUER_PORT (default 8791), ISSUER_TRUST_PROXY=1 (one trusted proxy, for the per-IP cap), ISSUER_USDC_MINT (default Circle devnet USDC). Devnet only until the outside audit.`;

async function main() {
  installLogRedaction();
  const env = process.env;
  const need = ["RPC_URL", "ISSUER_KEY_DIR", "ISSUER_QUOTE_SECRET", "ISSUER_TREASURY", "ISSUER_FACILITATOR_URL", "ISSUER_FACILITATOR_TOKEN", "ISSUER_FEE_PAYER", "ISSUER_PUBLIC_URL"];
  if (need.some((k) => !env[k])) {
    console.error(USAGE);
    process.exit(1);
  }
  const cluster = await detectCluster(() => createSolanaRpc(env.RPC_URL!).getGenesisHash().send());
  if (cluster !== "devnet") {
    console.error(`[issuer] This RPC is ${cluster}. The credit issuer runs on devnet only until the legal view and the outside audit.`);
    process.exit(1);
  }
  const issuer = new Issuer(
    {
      cluster: "devnet",
      bundles: DEFAULT_BUNDLES,
      usdcMint: address(env.ISSUER_USDC_MINT ?? DEVNET_USDC),
      treasury: address(env.ISSUER_TREASURY!),
      feePayer: address(env.ISSUER_FEE_PAYER!),
      quoteSecret: env.ISSUER_QUOTE_SECRET!,
      quoteTtlSeconds: 120,
      resourceUrl: new URL(BUY_PATH, env.ISSUER_PUBLIC_URL!).toString(),
    },
    new KeyStore(env.ISSUER_KEY_DIR!),
    new HttpSettler(env.ISSUER_FACILITATOR_URL!, env.ISSUER_FACILITATOR_TOKEN!),
  );
  const port = Number(env.ISSUER_PORT ?? 8791);
  createIssuerServer(issuer, { trustProxy: /^(1|true)$/i.test(env.ISSUER_TRUST_PROXY ?? "") }).listen(port, () => console.log(`[issuer] devnet, ${Object.keys(DEFAULT_BUNDLES).join("/")}-credit bundles, listening on :${port}`));
}

if (process.argv[1]?.endsWith("issuer.js") || process.argv[1]?.endsWith("issuer.ts")) void main();
