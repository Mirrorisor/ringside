/**
 * Paid agent reads (agent access plan PR 5; docs/agents.md, sections 8 to 10).
 *
 * The agent read API is free within the indexer's per-IP limit. Above it, an agent can pay for each call
 * with x402 v2 `exact` in USDC instead of waiting: the indexer answers 402 with a quote in the
 * `PAYMENT-REQUIRED` header, the agent retries with `PAYMENT-SIGNATURE`, the indexer settles it through
 * the Ringside facilitator and answers the call with `PAYMENT-RESPONSE`. One payment buys one call.
 *
 * Quotes are stateless, as in the credit issuer: the nonce carries its expiry and an HMAC over the
 * network and the price, so the indexer only settles quotes it made, and the facilitator burns each
 * nonce once. A payment sent while the caller is still under the free limit is not taken.
 *
 * Logs (spec section 9): nothing beyond the indexer's usual lines. The facilitator logs the payment;
 * the indexer never logs it next to the path, so no single log joins a payment to what it bought.
 *
 * A payment is checked (the facilitator's /verify) before anything is stored for it, and unpaid attempts are capped per address.
 *
 * Devnet only until the legal view and the outside audit (decision 9).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { MemoryAttempts, MemoryPending, type AttemptSlot, type AttemptStore, type PendingStore } from "../budget.js";
import type { IncomingMessage } from "node:http";
import { X402_NETWORKS, type PaymentPayload, type PaymentRequirements, type SettleResponse } from "../facilitator.js";
import { ipBucket, ipOverflowBucket, ipWideBucket, type PaymentRequiredBody, type Settler } from "../credits/issuer.js";

export interface PaidReadsConfig {
  cluster: keyof typeof X402_NETWORKS;
  /** Price of one call in USDC base units. Devnet: 0.001 USDC (spec section 10). */
  price: bigint;
  usdcMint: string;
  treasury: string;
  /** The facilitator's fee payer, named in every quote. */
  feePayer: string;
  /** Secret for quote nonces (32 bytes or more). */
  quoteSecret: string;
  quoteTtlSeconds: number;
  /** Public base URL, for the x402 `resource` field. */
  publicUrl: string;
}

export const DEVNET_READ_PRICE = 1_000n;

export type PaidResult =
  | { ok: true; paymentResponse: SettleResponse }
  | { ok: false; status: 402; body: { error: string; message: string }; paymentRequired?: PaymentRequiredBody }
  | { ok: false; status: 400 | 429 | 503; body: { error: string; message: string } };

/** Payments per client address and window that were offered and not served, and how many addresses are tracked. */
const UNPAID_MAX = 20;
const UNPAID_WINDOW_MS = 10 * 60_000;
const MAX_TRACKED = 10_000;

export const b64json = (v: unknown) => Buffer.from(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x))).toString("base64");

/** Reads `PAYMENT-SIGNATURE`: undefined when absent, null when it is not base64 JSON. */
export function readPaymentHeader(req: IncomingMessage): PaymentPayload | undefined | null {
  const h = req.headers["payment-signature"];
  const v = Array.isArray(h) ? h[0] : h;
  if (!v) return undefined;
  if (v.length > 16_384) return null;
  try {
    const p = JSON.parse(Buffer.from(v, "base64").toString("utf8"));
    return p && typeof p === "object" ? (p as PaymentPayload) : null;
  } catch {
    return null;
  }
}

/** A quote nonce's claim, in the shared store: the path and payment it was first used with, and whether it was served. */
type ReadClaim = { path: string; pay: string; price: string };

/** Longer than the facilitator's 7-day record. */
const CLAIM_TTL_SECONDS = 8 * 86_400;

export class PaidReads {
  private network: string;
  private store: PendingStore;
  private unpaid: AttemptStore = new MemoryAttempts();

  constructor(readonly config: PaidReadsConfig, private settler: Settler, private opts: { now?: () => number; store?: PendingStore; claimTtlSeconds?: number; unpaid?: { max: number; windowMs: number } } = {}) {
    if (Buffer.byteLength(config.quoteSecret) < 32) throw new Error("The quote secret must be at least 32 bytes.");
    if (config.price <= 0n) throw new Error("The read price must be positive.");
    this.network = X402_NETWORKS[config.cluster];
    this.store = opts.store ?? new MemoryPending();
  }

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  private mac(rand: Buffer, exp: number) {
    const tail = Buffer.alloc(12);
    tail.writeUInt32BE(exp, 0);
    tail.writeBigUInt64BE(this.config.price, 4);
    return createHmac("sha256", this.config.quoteSecret).update("ringside-read-quote-v1").update(this.network).update(rand).update(tail).digest().subarray(0, 16);
  }

  /** A fresh quote nonce: 12 random bytes, expiry (u32 seconds), 16-byte MAC, base64url. */
  quoteNonce(): string {
    const rand = randomBytes(12);
    const exp = Math.floor(this.now() / 1000) + this.config.quoteTtlSeconds;
    const e = Buffer.alloc(4);
    e.writeUInt32BE(exp);
    return Buffer.concat([rand, e, this.mac(rand, exp)]).toString("base64url");
  }

  /** True if this indexer made the nonce at today's price and it has not expired. */
  checkNonce(nonce: unknown): boolean {
    const m = this.nonceMac(nonce);
    return m !== null && m.exp * 1000 >= this.now();
  }

  /** The nonce's expiry if this indexer made it at today's price (expired or not), else null. */
  private nonceMac(nonce: unknown): { exp: number } | null {
    if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return null;
    const raw = Buffer.from(nonce, "base64url");
    if (raw.length !== 32) return null;
    const exp = raw.readUInt32BE(12);
    return timingSafeEqual(raw.subarray(16), this.mac(raw.subarray(0, 12), exp)) ? { exp } : null;
  }

  requirements(nonce = this.quoteNonce(), price = this.config.price): PaymentRequirements {
    const c = this.config;
    return {
      scheme: "exact", network: this.network, amount: price.toString(), asset: c.usdcMint, payTo: c.treasury,
      maxTimeoutSeconds: c.quoteTtlSeconds, extra: { feePayer: c.feePayer, nonce },
    };
  }

  paymentRequired(path: string, error?: string): PaymentRequiredBody {
    return {
      x402Version: 2,
      ...(error ? { error } : {}),
      resource: { url: this.config.publicUrl.replace(/\/$/, "") + path, description: "One Ringside agent read call", mimeType: "application/json" },
      accepts: [this.requirements()],
    };
  }

  /** Counts an attempt to pay against its address, or null when the address has used its share. In memory: never an address on disk. */
  private reserveAttempt(ip: string): Promise<AttemptSlot | null> {
    const max = this.opts.unpaid?.max ?? UNPAID_MAX;
    return this.unpaid.reserve(ipBucket(ip), max, this.opts.unpaid?.windowMs ?? UNPAID_WINDOW_MS, this.now(), {
      maxKeys: MAX_TRACKED,
      tiers: [
        { key: "prefix:" + ipOverflowBucket(ip), max: max * 5, maxKeys: MAX_TRACKED * 4 },
        { key: "wide:" + ipWideBucket(ip), max: max * 25, maxKeys: MAX_TRACKED * 4 },
        { key: "last-resort", max: max * 250, lastResort: true },
      ],
    });
  }

  /** Why a payment that has no claim yet cannot start one, or null. Nothing is stored for a payment refused here. */
  private async precheck(path: string, payment: PaymentPayload, req: PaymentRequirements): Promise<PaidResult | null> {
    if (!this.settler.verify) return null;
    const refused = (error: string, message: string): PaidResult => ({ ok: false, status: 402, body: { error, message }, paymentRequired: this.paymentRequired(path, error) });
    const tx: unknown = payment.payload?.transaction;
    if (typeof tx !== "string" || tx.length === 0 || tx.length > 8_192) return refused("invalid_payload", "Send the signed transaction as payload.transaction (base64).");
    try {
      const v = await this.settler.verify(payment, req);
      return v.isValid ? null : refused(v.invalidReason, v.invalidMessage);
    } catch (e) {
      console.error(`[agent-paid] facilitator: ${(e as Error)?.message ?? e}`);
      return { ok: false, status: 503, body: { error: "facilitator_unavailable", message: "Payments are unavailable. Retry after the limit resets." } };
    }
  }

  /** Takes payment for one call over the free limit. `payment` is the decoded PAYMENT-SIGNATURE header. */
  async charge(path: string, payment: PaymentPayload | undefined, ip = "unknown"): Promise<PaidResult> {
    if (!payment) {
      return { ok: false, status: 402, body: { error: "payment_required", message: "Over the free limit. Pay with x402 or retry after the limit resets." }, paymentRequired: this.paymentRequired(path) };
    }
    const nonce = payment.accepted?.extra?.nonce as string;
    const invalid = (): PaidResult => ({ ok: false, status: 402, body: { error: "quote_invalid", message: "The quote expired or was not made here. Pay the new quote." }, paymentRequired: this.paymentRequired(path, "quote_invalid") });
    if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return invalid();
    // The nonce is claimed by the first path and payment it is used with (kept across restarts, for longer
    // than the facilitator's 7-day record). A claimed payment continues from its claim whatever the quote's
    // age or the price now; another path or payment is refused; a delivered payment is never served twice.
    const pay = createHash("sha256").update(String(payment.payload?.transaction ?? "")).digest("hex");
    const ckey = "read-claim:" + nonce;
    const ttl = this.opts.claimTtlSeconds ?? CLAIM_TTL_SECONDS;
    const read = async () => { const r = await this.store.get(ckey); return r ? (JSON.parse(r) as ReadClaim) : null; };
    let claim = await read();
    let created = false;
    let slot: AttemptSlot | null = null;
    if (!claim) {
      const quoted = this.nonceMac(nonce);
      if (!quoted || quoted.exp * 1000 < this.now()) return invalid();
      slot = await this.reserveAttempt(ip);
      if (!slot) return { ok: false, status: 429, body: { error: "too_many_unpaid", message: "Too many unpaid attempts from this address. Try again later." } };
      const bad = await this.precheck(path, payment, this.requirements(nonce));
      if (bad) return bad;
      const fresh: ReadClaim = { path, pay, price: this.config.price.toString() };
      created = await this.store.add(ckey, JSON.stringify(fresh), ttl);
      claim = created ? fresh : await read();
    }
    if (!claim || claim.path !== path || claim.pay !== pay) {
      return { ok: false, status: 402, body: { error: "nonce_bound", message: "This quote is tied to another request. Pay a new quote." } };
    }
    if (await this.store.get("read-served:" + nonce)) return { ok: false, status: 402, body: { error: "nonce_spent", message: "This payment was already used." } };
    let settled: SettleResponse;
    try {
      settled = await this.settler.settle(payment, this.requirements(nonce, BigInt(claim.price)));
    } catch (e) {
      console.error(`[agent-paid] facilitator: ${(e as Error)?.message ?? e}`);
      return { ok: false, status: 503, body: { error: "facilitator_unavailable", message: "Payments are unavailable. Retry after the limit resets." } };
    }
    if (!settled.success) {
      // Reasons under which the payment may have been sent, so the claim must stay. With no budget nothing was: a claim made by this
      // request goes, an older one (its payment may be in flight) stays.
      const hold = ["unconfirmed", "send_failed", "spent_store_unavailable", "nonce_spent"];
      if (!created) hold.push("budget_unavailable", "daily_budget");
      const proven = ["transaction_dropped", "transaction_failed"].includes(settled.errorReason);
      if (proven || (created && !hold.includes(settled.errorReason))) await this.store.del(ckey).catch(() => {});
      // Unconfirmed: the payment may still land. Offer no new quote; the agent retries the same payment.
      if (settled.errorReason === "unconfirmed") return { ok: false, status: 402, body: { error: "unconfirmed", message: "The payment is not confirmed yet. Retry the same request with the same payment." } };
      return { ok: false, status: 402, body: { error: settled.errorReason, message: settled.errorMessage }, paymentRequired: this.paymentRequired(path, settled.errorReason) };
    }
    // Served once: the facilitator repeats a confirmed result, so this atomic mark is what stops a replay.
    // (A response lost after this point is not served again: 0.001 USDC, and re-serving would let a chain
    // observer who rebuilds the payment take the read.)
    if (!(await this.store.add("read-served:" + nonce, "1", ttl))) return { ok: false, status: 402, body: { error: "nonce_spent", message: "This payment was already used." } };
    if (slot) await this.unpaid.release(ipBucket(ip), slot).catch(() => {});
    return { ok: true, paymentResponse: settled };
  }
}
