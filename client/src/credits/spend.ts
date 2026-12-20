/**
 * Taking credits (agents spec, sections 6 and 7). A service takes one credit
 * per request in the `Ringside-Credit` header (base64), checks the signature
 * against a live key and burns SHA-256(key_id ‖ nonce) in the shared spent
 * store. A second spend is refused. A failed request does not refund it.
 *
 * The verifier needs only public keys, so a service can load the issuer's
 * published list and never hold a private key. The watchtower and the relayer
 * wire this in A PR7.
 */
import type { KeyObject } from "node:crypto";
import type { SpentStore } from "../budget.js";
import { verifySignature } from "./blindrsa.js";
import { PinnedKeys } from "./pinned.js";
import { burnKey, publishKey, creditMessage, decodeCredit, monthStart, readPublishedKey, validUntil, type CreditCluster, type PublishedKeyList } from "./keys.js";

export const CREDIT_HEADER = "ringside-credit";

export type SpendResult = { ok: true; month: string } | { ok: false; status: number; code: string; message: string };

type LiveKey = { month: string; pub: KeyObject };

export class CreditVerifier {
  private keys = new Map<string, LiveKey>();

  private pinned: PinnedKeys;

  /** `pinned`: the release's pinned keys (default: the committed list). Any key not in it is refused. */
  constructor(private cluster: CreditCluster, private spent: SpentStore, private now: () => number = Date.now, pinned?: PinnedKeys) {
    this.pinned = pinned ?? PinnedKeys.bundled(cluster);
  }

  /** Replaces the known keys with a published list (checked key by key). */
  load(list: PublishedKeyList) {
    if (list?.version !== 1 || list.cluster !== this.cluster) throw new Error(`expected a version 1 key list for ${this.cluster}`);
    this.pinned.checkList(list);
    const next = new Map<string, LiveKey>();
    for (const k of list.keys) {
      const r = readPublishedKey(k);
      next.set(r.keyId.toString("hex"), { month: r.month, pub: r.pub });
    }
    this.keys = next;
  }

  /** Adds one key directly (tests, or a service that shares the issuer's store). */
  add(month: string, keyId: Uint8Array, pub: KeyObject) {
    this.pinned.check(publishKey(month, pub));
    this.keys.set(Buffer.from(keyId).toString("hex"), { month, pub });
  }

  /** Checks a credit without spending it. */
  check(headerValue: string | undefined): SpendResult & { burn?: string; ttl?: number } {
    if (!headerValue) return { ok: false, status: 402, code: "credit_required", message: "Send one credit in the Ringside-Credit header." };
    if (!/^[A-Za-z0-9+/=_-]{400,450}$/.test(headerValue)) return { ok: false, status: 400, code: "credit_malformed", message: "The credit is not a base64 credit." };
    const raw = Buffer.from(headerValue, /[-_]/.test(headerValue) ? "base64url" : "base64");
    const c = decodeCredit(raw);
    if (!c) return { ok: false, status: 400, code: "credit_malformed", message: "A credit is 320 bytes." };
    const key = this.keys.get(c.keyId.toString("hex"));
    if (!key) return { ok: false, status: 403, code: "credit_unknown_key", message: "The credit's key is not a live Ringside key." };
    const t = this.now();
    if (t < monthStart(key.month) || t >= validUntil(key.month)) return { ok: false, status: 403, code: "credit_expired", message: "The credit has expired." };
    if (!verifySignature(key.pub, creditMessage(this.cluster, c.keyId, c.nonce), c.sig)) {
      return { ok: false, status: 403, code: "credit_invalid", message: "The credit's signature does not check." };
    }
    return { ok: true, month: key.month, burn: burnKey(c.keyId, c.nonce), ttl: Math.ceil((validUntil(key.month) - t) / 1000) + 3_600 };
  }

  /** Checks and burns one credit. A store error counts as spent. */
  async spend(headerValue: string | undefined): Promise<SpendResult> {
    const r = this.check(headerValue);
    if (!r.ok) return r;
    let first: boolean;
    try {
      first = await this.spent.burn(r.burn!, r.ttl!);
    } catch {
      return { ok: false, status: 503, code: "credit_store_unavailable", message: "Could not record the credit. Retry shortly with a new credit." };
    }
    if (!first) return { ok: false, status: 409, code: "credit_spent", message: "This credit was already spent." };
    return { ok: true, month: r.month };
  }
}
