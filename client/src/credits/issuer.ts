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
import { join } from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { address, createSolanaRpc, type Address } from "@solana/kit";
import { devnetGate } from "../devnet-gate.js";
import { FileAttempts, FilePending, MemoryAttempts, RedisAttempts, MemoryPending, RedisPending, RespClient, lockStateFile, type AttemptSlot, type AttemptStore, type PendingStore } from "../budget.js";
import { DEVNET_USDC, X402_NETWORKS, storeChoiceProblem, type PaymentPayload, type PaymentRequirements, type SettleResponse, type VerifyResponse } from "../facilitator.js";
import { clientIp } from "../txpolicy.js";
import { installLogRedaction } from "../logredact.js";
import { blindSign, publicNumbers } from "./blindrsa.js";
import { KeyStore, keyIdOf, monthOf, type CreditCluster } from "./keys.js";

export const KEY_LIST_PATH = "/.well-known/ringside-credit-keys.json";
export const BUY_PATH = "/credits/buy";

/** What the issuer needs from the facilitator: an in-process Facilitator or HttpSettler. */
export interface Settler {
  settle(payload: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse>;
  /** Checks a payment without sending it (the facilitator's /verify). A seller that keeps state per payment asks this first. */
  verify?(payload: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse>;
}

/** Calls the facilitator's /settle over HTTP with its bearer token. */
export class HttpSettler implements Settler {
  constructor(private url: string, private token: string, private fetchImpl: typeof fetch = fetch) {}
  async settle(payload: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    return this.post("/settle", payload, req, 60_000) as Promise<SettleResponse>;
  }
  async verify(payload: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse> {
    return this.post("/verify", payload, req, 15_000) as Promise<VerifyResponse>;
  }
  private async post(path: string, payload: PaymentPayload, req: PaymentRequirements, timeoutMs: number): Promise<unknown> {
    const r = await this.fetchImpl(new URL(path, this.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: req }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error(`facilitator answered ${r.status}`);
    return r.json();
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
/** A prefix bucket (used only while the table is full) allows this many times one address's cap: it serves a whole /48 or /24. */
const OVERFLOW_PREFIX_FACTOR = 5;
/** A /32 (IPv6) or /16 (IPv4) bucket, which bounds how much of the prefix table one big allocation can use. */
const OVERFLOW_WIDE_FACTOR = 25;
/** The last-resort bucket, used only when both prefix tables are full. */
const OVERFLOW_LAST_RESORT_FACTOR = 250;

/** How long a claim and its result are kept: past the facilitator's 7-day record, so a paid purchase can always be collected. */
const CLAIM_TTL_SECONDS = 8 * 86_400;

type Claim = {
  batch: string;
  pay: string;
  bundle: number;
  month: string;
  keyId: string;
  /** The price quoted, in USDC base units, so a later price change cannot strand a paid retry. */
  price: string;
  settled?: SettleResponse;
  result?: { body: { month: string; keyId: string; blindSignatures: string[] }; paymentResponse: SettleResponse };
};

/** The rate-limit bucket for an address: IPv6 by its /64 (one subscriber holds the whole range), IPv4 as is. */
export function ipBucket(ip: string): string {
  if (!ip.includes(":")) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail = ""] = ip.split("::");
  const a = head ? head.split(":") : [];
  const b = tail ? tail.split(":") : [];
  const groups = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b].map((g) => g.toLowerCase().padStart(4, "0"));
  return groups.slice(0, 4).join(":") + "::/64";
}

/**
 * The overflow bucket for an address: the IPv6 /48 or the IPv4 /24 around it. When the table of tracked addresses is
 * full, a new address is counted under this bucket, so a flood from one prefix fills only its own bucket (P-M1).
 */
export function ipOverflowBucket(ip: string): string {
  const b = ipBucket(ip);
  if (b.endsWith("::/64")) return b.split(":").slice(0, 3).join(":") + "::/48";
  const v4 = /^(\d+\.\d+\.\d+)\.\d+$/.exec(b);
  return v4 ? v4[1] + ".0/24" : b;
}

/** The wider bucket above ipOverflowBucket: the IPv6 /32 or the IPv4 /16. */
export function ipWideBucket(ip: string): string {
  const b = ipBucket(ip);
  if (b.endsWith("::/64")) return b.split(":").slice(0, 2).join(":") + "::/32";
  const v4 = /^(\d+\.\d+)\.\d+\.\d+$/.exec(b);
  return v4 ? v4[1] + ".0.0/16" : b;
}

export interface BuyContext {
  /** The caller's address, for the unpaid-attempt cap. */
  ip?: string;
}

export class Issuer {
  private network: string;
  /**
   * Quote nonce -> the batch and payment it was claimed for, the settle result, and the final result, in the
   * shared store (survives a restart). A retry gets the same signatures; any other batch or payment is refused.
   */
  private store: PendingStore;
  /**
   * Unpaid attempts per address bucket, in the attempt store: in memory by default, or the file or Redis store
   * main() gives it, so the cap holds across a restart and across instances that share Redis. Keys are keyed
   * hashes of the bucket, never the address.
   */
  private unpaid: AttemptStore;

  constructor(
    readonly config: IssuerConfig,
    private keys: KeyStore,
    private settler: Settler,
    private opts: { now?: () => number; log?: (line: string) => void; sign?: typeof blindSign; unpaid?: { max: number; windowMs: number }; store?: PendingStore; claimTtlSeconds?: number; attempts?: AttemptStore; maxTracked?: number } = {},
  ) {
    if (Buffer.byteLength(config.quoteSecret) < 32) throw new Error("The quote secret must be at least 32 bytes.");
    this.network = X402_NETWORKS[config.cluster];
    this.store = opts.store ?? new MemoryPending();
    this.unpaid = opts.attempts ?? new MemoryAttempts();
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
    const m = this.nonceMac(nonce, bundle);
    return m !== null && m.exp * 1000 >= this.now();
  }

  /** The nonce's expiry if the issuer made it for this bundle at today's price (expired or not), else null. */
  private nonceMac(nonce: unknown, bundle: number): { exp: number } | null {
    if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return null;
    const raw = Buffer.from(nonce, "base64url");
    if (raw.length !== 32) return null;
    const rand = raw.subarray(0, 12);
    const exp = raw.readUInt32BE(12);
    return timingSafeEqual(raw.subarray(16), this.mac(rand, exp, bundle, this.config.bundles[bundle])) ? { exp } : null;
  }

  requirements(bundle: number, nonce = this.quoteNonce(bundle), price = this.config.bundles[bundle]): PaymentRequirements {
    const c = this.config;
    return {
      scheme: "exact",
      network: this.network,
      amount: price.toString(),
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
    let ip = "";
    // The slot is taken in one atomic step of the store, so concurrent attempts cannot all pass the check.
    let slot: AttemptSlot | null;
    let counted = true;
    try {
      const salt = await this.salt();
      const key = (bucket: string) => createHmac("sha256", salt).update("ringside-credit-unpaid-v2").update(bucket).digest("hex").slice(0, 32);
      ip = key(ipBucket(ctx.ip ?? "unknown"));
      slot = await this.reserveUnpaid(ip, key("prefix:" + ipOverflowBucket(ctx.ip ?? "unknown")), key("wide:" + ipWideBucket(ctx.ip ?? "unknown")), key("last-resort"));
    } catch {
      // The counter store cannot be read: the attempt is refused unless it is a rightful retry of a claimed payment.
      slot = null;
      counted = false;
    }
    if (!slot) {
      // A rightful retry of a claimed payment is never throttled by other attempts from a shared address.
      if (await this.matchesClaim(body, payment)) {
        slot = { id: "", t: this.now() };
        counted = false;
      } else return { status: 429, body: { error: "too_many_unpaid", message: "Too many unpaid attempts from this address. Try again later." } };
    }
    const meta = { retry: false };
    let out: BuyResult;
    try {
      out = await this.buyInner(body, payment, meta);
    } catch (e) {
      if (counted) await this.releaseUnpaid(ip, slot);
      throw e;
    }
    // A paid buy, or a retry of a quote that already has a claim, is not an unpaid attempt.
    if (counted && (out.status === 200 || meta.retry)) await this.releaseUnpaid(ip, slot);
    return out;
  }

  private async readResult(nonce: string): Promise<{ pay: string; body: { month: string; keyId: string; blindSignatures: string[] }; paymentResponse: SettleResponse } | null> {
    const raw = await this.store.get("credit-result:" + nonce);
    return raw ? JSON.parse(raw) : null;
  }

  private async readClaim(key: string): Promise<Claim | null> {
    const raw = await this.store.get(key);
    return raw ? (JSON.parse(raw) as Claim) : null;
  }

  /** True if this request is a retry of a payment that already has a claim or a saved result (same batch and payment). */
  private async matchesClaim(body: unknown, payment: PaymentPayload | undefined): Promise<boolean> {
    const nonce = payment?.accepted?.extra?.nonce;
    if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return false;
    const pay = createHash("sha256").update(String(payment?.payload?.transaction ?? "")).digest("hex");
    if ((await this.readResult(nonce))?.pay === pay) return true;
    const c = await this.readClaim("credit-claim:" + nonce);
    const b = body as { keyId?: unknown; blinded?: unknown };
    if (!c || c.pay !== pay || typeof b?.keyId !== "string" || !Array.isArray(b.blinded) || b.blinded.length !== c.bundle) return false;
    if (!b.blinded.every((x) => typeof x === "string" && x.length <= 400)) return false;
    return createHash("sha256").update(b.keyId).update(Buffer.concat((b.blinded as string[]).map((x) => Buffer.from(x, "base64")))).digest("hex") === c.batch;
  }

  private ownSalt?: { day: number; salt: Uint8Array };
  /**
   * Today's salt for the counter keys, which are keyed hashes so no stored counter names an address. It comes from the attempt store
   * (shared by everything that shares the counters) and is gone with the day, unlike any configured secret.
   */
  private async salt(): Promise<Uint8Array> {
    const day = Math.floor(this.now() / 86_400_000);
    if (this.unpaid.daySalt) return this.unpaid.daySalt(day);
    if (this.ownSalt?.day !== day) this.ownSalt = { day, salt: randomBytes(32) };
    return this.ownSalt.salt;
  }

  private reserveUnpaid(ip: string, prefix: string, wide: string, lastResort: string): Promise<AttemptSlot | null> {
    const max = this.opts.unpaid?.max ?? UNPAID_MAX;
    const maxKeys = this.opts.maxTracked ?? MAX_TRACKED;
    // A full table counts a new address under its /48 (IPv6) or /24 (IPv4) and under the /32 or /16 around that, each with its own
    // cap and its own bounded table, so a flood from one prefix, or from one big allocation, fills only its own buckets. Only when
    // both tables are full does the last-resort bucket count, with a large cap. The address's own cap applies throughout.
    return this.unpaid.reserve(ip, max, this.opts.unpaid?.windowMs ?? UNPAID_WINDOW_MS, this.now(), {
      maxKeys,
      tiers: [
        { key: prefix, max: max * OVERFLOW_PREFIX_FACTOR, maxKeys: maxKeys * 4 },
        { key: wide, max: max * OVERFLOW_WIDE_FACTOR, maxKeys: maxKeys * 4 },
        { key: lastResort, max: max * OVERFLOW_LAST_RESORT_FACTOR, lastResort: true },
      ],
    });
  }

  private async releaseUnpaid(ip: string, slot: AttemptSlot) {
    await this.unpaid.release(ip, slot).catch(() => {});
  }

  private async buyInner(body: unknown, payment: PaymentPayload | undefined, meta: { retry: boolean }): Promise<BuyResult> {
    const b = body as { bundle?: unknown; keyId?: unknown; blinded?: unknown };

    // A payment whose nonce already has a claim is served from the claim, before any key, quote or price check:
    // once a payment may have landed, the buyer can always collect, whatever the month, quote age or price now.
    const claimedNonce = payment?.accepted?.extra?.nonce;
    if (payment && typeof claimedNonce === "string" && /^[A-Za-z0-9_-]{43}$/.test(claimedNonce)) {
      // One payment buys one batch, ever: if its result is saved, any request for the same payment (whatever
      // its batch or quote, even after the claim was lost) gets that result and nothing new is signed.
      const saved = await this.readResult(claimedNonce);
      if (saved && saved.pay === createHash("sha256").update(String(payment.payload?.transaction ?? "")).digest("hex")) {
        meta.retry = true;
        return { status: 200, body: saved.body, paymentResponse: saved.paymentResponse };
      }
      const existing = await this.readClaim("credit-claim:" + claimedNonce);
      if (existing) {
        const blinded = Array.isArray(b?.blinded) && b.blinded.length === existing.bundle && b.blinded.every((x) => typeof x === "string" && x.length <= 400) ? (b.blinded as string[]).map((x) => Buffer.from(x, "base64")) : null;
        const batch = blinded && typeof b.keyId === "string" ? createHash("sha256").update(b.keyId).update(Buffer.concat(blinded)).digest("hex") : "";
        const pay = createHash("sha256").update(String(payment.payload?.transaction ?? "")).digest("hex");
        if (!blinded || existing.batch !== batch || existing.pay !== pay) {
          return { status: 409, body: { error: "nonce_bound", message: "This quote is tied to another payment. Ask for a new quote." } };
        }
        meta.retry = true;
        return this.finish("credit-claim:" + claimedNonce, existing, payment, claimedNonce, blinded, false);
      }
    }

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
    const nonce = payment?.accepted?.extra?.nonce as string;
    if (!this.checkNonce(nonce, bundle)) {
      return { status: 402, body: { error: "quote_invalid", message: "The quote expired or was not for this bundle. Pay the new quote." }, paymentRequired: this.paymentRequired(bundle, "quote_invalid") };
    }

    // A nonce is claimed by the first batch and payment it is used with, in the shared store.
    const batch = createHash("sha256").update(keyId).update(Buffer.concat(blinded)).digest("hex");
    const pay = createHash("sha256").update(String(payment.payload?.transaction ?? "")).digest("hex");
    const ckey = "credit-claim:" + nonce;
    const fresh: Claim = { batch, pay, bundle, month: key.month, keyId, price: this.config.bundles[bundle].toString() };
    const created = await this.store.add(ckey, JSON.stringify(fresh), this.opts.claimTtlSeconds ?? CLAIM_TTL_SECONDS);
    const claim = created ? fresh : await this.readClaim(ckey);
    if (!claim || claim.batch !== batch || claim.pay !== pay) {
      return { status: 409, body: { error: "nonce_bound", message: "This quote is tied to another payment. Ask for a new quote." } };
    }
    meta.retry = !created;
    return this.finish(ckey, claim, payment, nonce, blinded, created);
  }

  /** Settles (if not yet settled), signs with the claim's month key, and stores the result. Idempotent per claim. */
  private async finish(ckey: string, claim: Claim, payment: PaymentPayload, nonce: string, blinded: Buffer[], created: boolean): Promise<BuyResult> {
    const ttl = this.opts.claimTtlSeconds ?? CLAIM_TTL_SECONDS;
    if (claim.result) return { status: 200, body: claim.result.body, paymentResponse: claim.result.paymentResponse };

    // Settle first: no RSA private operation happens for a payment that did not settle.
    let settled = claim.settled;
    if (!settled) {
      try {
        settled = await this.settler.settle(payment, this.requirements(claim.bundle, nonce, BigInt(claim.price)));
      } catch (e) {
        console.error(`[issuer] facilitator: ${(e as Error)?.message ?? e}`);
        return { status: 503, body: { error: "facilitator_unavailable", message: "Payments are unavailable. Retry shortly." } };
      }
      if (!settled.success) {
        // nonce_spent is held too: it can mean a twin of this very payment is still in flight.
        const hold = ["unconfirmed", "send_failed", "spent_store_unavailable", "budget_unavailable", "daily_budget", "nonce_spent"];
        const proven = ["transaction_dropped", "transaction_failed"].includes(settled.errorReason);
        // A proven failure frees the quote for a new payment; other refusals of a fresh claim free it too.
        if (proven || (created && !hold.includes(settled.errorReason))) await this.store.del(ckey).catch(() => {});
        // Unconfirmed: the payment may still land. Offer no new quote; the buyer retries the same payment.
        if (settled.errorReason === "unconfirmed") return { status: 402, body: { error: "unconfirmed", message: "The payment is not confirmed yet. Retry the same request with the same payment." } };
        return { status: 402, body: { error: settled.errorReason, message: settled.errorMessage }, paymentRequired: this.paymentRequired(claim.bundle, settled.errorReason) };
      }
      // Kept before signing, so a failure below loses nothing.
      claim = { ...claim, settled };
      await this.store.put(ckey, JSON.stringify(claim), ttl);
    }
    // Issued once per payment, whatever happens to the claim: the mark is set atomically before signing.
    const nonceId = ckey.slice("credit-claim:".length);
    if (!(await this.store.add("credit-issued:" + nonceId, claim.batch, ttl))) {
      const first = await this.store.get("credit-issued:" + nonceId);
      if (first !== claim.batch) {
        const saved = await this.readResult(nonceId);
        if (saved && saved.pay === claim.pay) return { status: 200, body: saved.body, paymentResponse: saved.paymentResponse };
        return { status: 409, body: { error: "issuance_in_progress", message: "This payment is already being issued. Retry shortly with the same request." } };
      }
    }
    const priv = this.keys.get(claim.month);
    if (!priv) return { status: 500, body: { error: "key_missing", message: `The key for ${claim.month} is not available. Retry later; the payment is kept.` } };
    let sigs: Buffer[];
    try {
      const sign = this.opts.sign ?? blindSign;
      sigs = blinded.map((m) => sign(priv, m));
    } catch {
      return { status: 500, body: { error: "sign_failed", message: "Signing failed. Retry with the same quote." } };
    }
    // Spec section 9: payment signature, bundle size, key month.
    (this.opts.log ?? console.log)(`[issuer] sold ${JSON.stringify({ signature: settled.transaction, bundle: claim.bundle, month: claim.month })}`);
    const ok = { status: 200 as const, body: { month: claim.month, keyId: claim.keyId, blindSignatures: sigs.map((s) => s.toString("base64")) }, paymentResponse: settled };
    await this.store.put("credit-result:" + nonceId, JSON.stringify({ pay: claim.pay, body: ok.body, paymentResponse: settled }), ttl);
    await this.store.put(ckey, JSON.stringify({ ...claim, result: { body: ok.body, paymentResponse: settled } }), ttl);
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

/** The default port: 8790 is the facilitator's, 8791 the social service's, 8792 the faucet's, 8793 copy trading's. */
export const DEFAULT_ISSUER_PORT = 8794;

export function createIssuerServer(issuer: Issuer, opts: { trustProxy?: boolean; enabled?: () => boolean } = {}) {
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
        if (opts.enabled && !opts.enabled()) return send(res, 503, { error: "unavailable", message: "Sales are off for now. A saved purchase can be retried later." });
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
Optional: ISSUER_REDIS_URL (shared claims and unpaid-attempt counts; needed for more than one instance) or ISSUER_SINGLE_INSTANCE=1 (files beside the keys, for exactly one process), ISSUER_PORT (default 8794), ISSUER_TRUST_PROXY=1 (one trusted proxy, for the per-IP cap), ISSUER_USDC_MINT (default Circle devnet USDC). Devnet only until the outside audit.`;

async function main() {
  installLogRedaction();
  const env = process.env;
  const need = ["RPC_URL", "ISSUER_KEY_DIR", "ISSUER_QUOTE_SECRET", "ISSUER_TREASURY", "ISSUER_FACILITATOR_URL", "ISSUER_FACILITATOR_TOKEN", "ISSUER_FEE_PAYER", "ISSUER_PUBLIC_URL"];
  if (need.some((k) => !env[k])) {
    console.error(USAGE);
    process.exit(1);
  }
  const gate = await devnetGate(() => createSolanaRpc(env.RPC_URL!).getGenesisHash().send());
  if (!gate.ok()) {
    console.error(`[issuer] This RPC is ${gate.first}. The credit issuer runs on devnet only until the legal view and the outside audit.`);
    process.exit(1);
  }
  const storeProblem = storeChoiceProblem("ISSUER", env.ISSUER_REDIS_URL, env.ISSUER_SINGLE_INSTANCE);
  if (storeProblem) {
    console.error(`[issuer] ${storeProblem}`);
    process.exit(1);
  }
  // Claims and results live in the shared store, so a restart or a second instance keeps them.
  let store: PendingStore;
  let attempts: AttemptStore;
  if (env.ISSUER_REDIS_URL) {
    const redis = new RespClient(env.ISSUER_REDIS_URL);
    store = new RedisPending(redis, "ringside:issuer:");
    attempts = new RedisAttempts(redis, "ringside:issuer-unpaid:");
  } else {
    const claims = join(env.ISSUER_KEY_DIR!, "claims.json");
    const lock = lockStateFile(claims);
    store = new FilePending(claims, lock);
    attempts = new FileAttempts(join(env.ISSUER_KEY_DIR!, "unpaid.json"), { lock });
    console.warn("[issuer] ISSUER_SINGLE_INSTANCE=1 and no ISSUER_REDIS_URL: claims, issued results and unpaid-attempt counts are kept in files beside the keys (they survive a restart). The lock on claims.json refuses a second process on the same key directory. Use ISSUER_REDIS_URL to run more than one instance.");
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
    { store, attempts },
  );
  const port = Number(env.ISSUER_PORT ?? DEFAULT_ISSUER_PORT);
  createIssuerServer(issuer, { trustProxy: /^(1|true)$/i.test(env.ISSUER_TRUST_PROXY ?? ""), enabled: () => gate.ok() }).listen(port, () => console.log(`[issuer] devnet, ${Object.keys(DEFAULT_BUNDLES).join("/")}-credit bundles, listening on :${port}`));
}

if (process.argv[1]?.endsWith("issuer.js") || process.argv[1]?.endsWith("issuer.ts")) void main();
