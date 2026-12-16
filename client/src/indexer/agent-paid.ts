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
 * Devnet only until the legal view and the outside audit (decision 9).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { X402_NETWORKS, type PaymentPayload, type PaymentRequirements, type SettleResponse } from "../facilitator.js";
import type { PaymentRequiredBody, Settler } from "../credits/issuer.js";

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
  | { ok: false; status: 400 | 503; body: { error: string; message: string } };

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

export class PaidReads {
  private network: string;

  constructor(readonly config: PaidReadsConfig, private settler: Settler, private opts: { now?: () => number } = {}) {
    if (Buffer.byteLength(config.quoteSecret) < 32) throw new Error("The quote secret must be at least 32 bytes.");
    if (config.price <= 0n) throw new Error("The read price must be positive.");
    this.network = X402_NETWORKS[config.cluster];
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
    if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return false;
    const raw = Buffer.from(nonce, "base64url");
    if (raw.length !== 32) return false;
    const exp = raw.readUInt32BE(12);
    if (exp * 1000 < this.now()) return false;
    return timingSafeEqual(raw.subarray(16), this.mac(raw.subarray(0, 12), exp));
  }

  requirements(nonce = this.quoteNonce()): PaymentRequirements {
    const c = this.config;
    return {
      scheme: "exact", network: this.network, amount: c.price.toString(), asset: c.usdcMint, payTo: c.treasury,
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

  /** Takes payment for one call over the free limit. `payment` is the decoded PAYMENT-SIGNATURE header. */
  async charge(path: string, payment: PaymentPayload | undefined): Promise<PaidResult> {
    if (!payment) {
      return { ok: false, status: 402, body: { error: "payment_required", message: "Over the free limit. Pay with x402 or retry after the limit resets." }, paymentRequired: this.paymentRequired(path) };
    }
    const nonce = payment.accepted?.extra?.nonce;
    if (!this.checkNonce(nonce)) {
      return { ok: false, status: 402, body: { error: "quote_invalid", message: "The quote expired or was not made here. Pay the new quote." }, paymentRequired: this.paymentRequired(path, "quote_invalid") };
    }
    let settled: SettleResponse;
    try {
      settled = await this.settler.settle(payment, this.requirements(nonce as string));
    } catch (e) {
      console.error(`[agent-paid] facilitator: ${(e as Error)?.message ?? e}`);
      return { ok: false, status: 503, body: { error: "facilitator_unavailable", message: "Payments are unavailable. Retry after the limit resets." } };
    }
    if (!settled.success) {
      // Unconfirmed: the payment may still land. Offer no new quote; the agent retries the same payment.
      if (settled.errorReason === "unconfirmed") return { ok: false, status: 402, body: { error: "unconfirmed", message: "The payment is not confirmed yet. Retry the same request with the same payment." } };
      return { ok: false, status: 402, body: { error: settled.errorReason, message: settled.errorMessage }, paymentRequired: this.paymentRequired(path, settled.errorReason) };
    }
    return { ok: true, paymentResponse: settled };
  }
}
