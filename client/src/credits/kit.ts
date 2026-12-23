/**
 * The kit's side of credits (agents spec, section 6): check the issuer's key
 * list, blind a bundle, pay for it with x402, unblind and check every
 * signature, store the credits, and hand out one per request.
 *
 * Key pinning: the release carries the monthly keys (pinned.ts). The wallet
 * refuses any key the release did not pin, and optionally checks the list
 * against mirrors at other origins. So the issuer can't hand one buyer a key
 * of their own to tell their credits apart from everyone else's. The wallet
 * also records what it has seen and refuses a key that changes afterwards.
 *
 * The wallet file holds credits, which are bearer tokens: it is written mode
 * 600 and belongs outside the model's working folder, like the kit's other
 * secrets. It holds no key and no payment secret.
 */
import { createHash, createPublicKey, randomBytes, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  address,
  type Address,
  type Blockhash,
  type KeyPairSigner,
} from "@solana/kit";
import { DEVNET_USDC, MEMO_PROGRAM, X402_NETWORKS, type PaymentPayload, type PaymentRequirements } from "../facilitator.js";
import type { SpendLimit } from "../agent/limit.js";
import { blind, finalize } from "./blindrsa.js";
import { creditMessage, encodeCredit, monthOf, readPublishedKey, validUntil, type CreditCluster, type PublishedKeyList } from "./keys.js";
import { PinnedKeys } from "./pinned.js";
import { BUY_PATH, KEY_LIST_PATH, type PaymentRequiredBody } from "./issuer.js";

const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const COMPUTE_BUDGET = address("ComputeBudget111111111111111111111111111111");

/** The associated token account of `owner` for `mint` (classic SPL Token). */
export async function associatedTokenAddress(owner: Address, mint: Address): Promise<Address> {
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({ programAddress: ATA_PROGRAM, seeds: [enc.encode(owner), enc.encode(TOKEN_PROGRAM), enc.encode(mint)] });
  return pda;
}

/**
 * Builds an x402 `exact` payment for a quote, signed by the spend wallet:
 * a compute limit and price, one USDC TransferChecked from the wallet's
 * token account to the treasury's, and a memo with the quote's nonce. The
 * facilitator named in the quote is the fee payer and signs at settle.
 *
 * Every payment the kit signs comes through here, so this is where the spending
 * limit is taken: the amount is reserved on `limit` before signing. Only devnet,
 * and only the USDC mint, so the limit is counted in one unit.
 */
export async function buildExactPayment(
  req: PaymentRequirements,
  wallet: KeyPairSigner,
  lifetime: { blockhash: string; lastValidBlockHeight: bigint },
  opts: { limit: SpendLimit; usdcMint?: string; decimals?: number; microLamportsPerCu?: bigint },
): Promise<PaymentPayload> {
  if (!opts?.limit) throw new Error("a payment needs the spending limit it is counted against (the kit's guard)");
  if (req.network !== X402_NETWORKS.devnet) throw new Error("the kit pays on devnet only until the outside audit");
  if (req.asset !== (opts.usdcMint ?? DEVNET_USDC)) throw new Error("the kit pays in its USDC mint only");
  if (!/^[0-9]{1,19}$/.test(req.amount)) throw new Error("the quoted amount is not a whole number");
  const feePayer = req.extra?.feePayer;
  const nonce = req.extra?.nonce;
  if (req.scheme !== "exact" || typeof feePayer !== "string" || typeof nonce !== "string") throw new Error("not an exact quote with a fee payer and nonce");
  const mint = address(req.asset);
  const source = await associatedTokenAddress(wallet.address, mint);
  const dest = await associatedTokenAddress(address(req.payTo), mint);
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(BigInt(req.amount));
  const limit = Buffer.alloc(5);
  limit[0] = 2;
  limit.writeUInt32LE(50_000, 1);
  const price = Buffer.alloc(9);
  price[0] = 3;
  price.writeBigUInt64LE(opts.microLamportsPerCu ?? 1_000n, 1);
  const instructions = [
    { programAddress: COMPUTE_BUDGET, accounts: [], data: new Uint8Array(limit) },
    { programAddress: COMPUTE_BUDGET, accounts: [], data: new Uint8Array(price) },
    {
      programAddress: TOKEN_PROGRAM,
      accounts: [
        { address: source, role: AccountRole.WRITABLE },
        { address: mint, role: AccountRole.READONLY },
        { address: dest, role: AccountRole.WRITABLE },
        { address: wallet.address, role: AccountRole.READONLY_SIGNER },
      ],
      data: new Uint8Array([12, ...amount, opts.decimals ?? 6]),
    },
    { programAddress: MEMO_PROGRAM, accounts: [], data: new Uint8Array(Buffer.from(nonce, "utf8")) },
  ];
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: lifetime.blockhash as Blockhash, lastValidBlockHeight: lifetime.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const release = opts.limit.reserve(BigInt(req.amount));
  let signed;
  try {
    signed = await partiallySignTransaction([wallet.keyPair], compileTransaction(msg));
  } catch (e) {
    release();
    throw e;
  }
  return { x402Version: 2, accepted: req, payload: { transaction: getBase64EncodedWireTransaction(signed) } };
}

/** `pay`: the id of the payment that bought it (payIdOf), so one purchase's credits are stored once. */
type Stored = { credit: string; month: string; boughtAt: number; pay?: string };

/** A payment's identity: the hash of the payer-signed transaction it sent (one per payment, whatever retries it). */
const payIdOf = (payment: PaymentPayload) => createHash("sha256").update(String((payment?.payload as { transaction?: string } | undefined)?.transaction ?? "")).digest("hex");
/** A purchase that has been paid for but not delivered: everything needed to finish it later (mode 600 file). */
type PendingBuy = {
  issuerUrl: string;
  bundle: number;
  month: string;
  keyId: string;
  /** base64 SPKI of the key the batch was blinded against. */
  spki: string;
  body: string;
  payment: PaymentPayload;
  nonces: string[];
  invs: string[];
  startedAt: number;
};
type WalletFile = { version: 1; cluster: CreditCluster; pins: Record<string, string>; credits: Stored[]; pendingBuys?: PendingBuy[] };

export interface BuyOptions {
  issuerUrl: string;
  bundle: number;
  /** Refuse a quote above this many USDC base units. */
  maxPrice: bigint;
  /** Signs the x402 payment for the quote (usually buildExactPayment with the spend wallet). */
  pay: (req: PaymentRequirements) => Promise<PaymentPayload>;
  fetchImpl?: typeof fetch;
  /**
   * The buyer's own look at the chain for a saved payment (rpcPaymentOutcome). A saved purchase is dropped only when this answers
   * "never": whatever the issuer says, it holds the signed payment. Without it, a refused purchase stays saved.
   */
  paymentOutcome?: (payment: PaymentPayload, startedAt: number) => Promise<PaymentOutcome>;
}

export type PaymentOutcome = "never" | "landed" | "unknown";

/** A payment younger than this may still land. */
const SETTLE_AFTER_MS = 5 * 60_000;
const SIGNATURE_PAGE = 1_000;
const HISTORY_MARGIN_MS = 60_000;

/** What the chain says about a saved payment: "never" only if it is old, its blockhash has expired and no successful transaction carries its nonce. */
export function rpcPaymentOutcome(rpc: unknown, opts: { now?: () => number } = {}): (payment: PaymentPayload, startedAt: number) => Promise<PaymentOutcome> {
  const r = rpc as {
    isBlockhashValid(h: string, c: unknown): { send(): Promise<{ value: boolean }> };
    getSignaturesForAddress(a: Address, c: unknown): { send(): Promise<ReadonlyArray<{ err: unknown; memo: string | null; blockTime: bigint | number | null }>> };
  };
  return async (payment, startedAt) => {
    try {
      if ((opts.now ?? Date.now)() - startedAt < SETTLE_AFTER_MS) return "unknown";
      const nonce = payment.accepted?.extra?.nonce;
      const tx = getTransactionDecoder().decode(Buffer.from(String(payment.payload?.transaction ?? ""), "base64"));
      const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as {
        lifetimeToken: string; staticAccounts: Address[]; instructions: { programAddressIndex: number; accountIndices?: number[] }[];
      };
      const source = msg.instructions.filter((i) => msg.staticAccounts[i.programAddressIndex] === TOKEN_PROGRAM).map((i) => msg.staticAccounts[i.accountIndices![0]])[0];
      if (typeof nonce !== "string" || !source) return "unknown";
      if ((await r.isBlockhashValid(msg.lifetimeToken, { commitment: "finalized" }).send()).value !== false) return "unknown";
      const list = await r.getSignaturesForAddress(source, { commitment: "finalized", limit: SIGNATURE_PAGE }).send();
      if (list.some((e) => e.err === null && e.memo?.includes(nonce))) return "landed";
      // An absence means something only where the history read reaches back before the purchase: a node that keeps none, or a page
      // too short to get there, may simply not show the payment. The token account was funded before it paid, so a full history does.
      const oldest = list[list.length - 1]?.blockTime;
      if (oldest == null || Number(oldest) * 1000 > startedAt - HISTORY_MARGIN_MS) return "unknown";
      return "never";
    } catch {
      return "unknown";
    }
  };
}

/** A saved purchase older than this that is still unresolved no longer blocks a new purchase from its issuer. */
const CARRY_AFTER_MS = 10 * 60_000;
/** Unresolved purchases per issuer carried alongside a new one; at this many, buy() pays nothing new. */
const MAX_CARRIED = 1;

export interface WalletOptions {
  now?: () => number;
  minAgeMs?: number;
  /** The release's pinned keys. Defaults to client/credits/pinned-keys.json. */
  pinned?: PinnedKeys;
  /**
   * Other origins serving the same key list (https only). Every one must agree with the issuer's, key for
   * key. A mirror only helps if it is operated independently of the issuer (another party or host), since
   * the issuer could otherwise serve the same per-buyer key at both.
   */
  mirrors?: string[];
  /** Tests only: allow http mirrors. */
  allowInsecureMirrors?: boolean;
}

export class CreditWallet {
  private data: WalletFile;
  /** buy() calls on this wallet run one at a time, so the carry cap and the saved-purchase retry are per wallet, not per call. */
  private buying: Promise<unknown> = Promise.resolve();

  /**
   * `minAgeMs`: a credit is not spent until this long after its bundle was
   * bought, so a buy and the first spend are not side by side in time (spec
   * open question 2; 0 until decided).
   */
  constructor(
    private path: string,
    private cluster: CreditCluster,
    private opts: WalletOptions = {},
  ) {
    this.data = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as WalletFile) : { version: 1, cluster, pins: {}, credits: [] };
    if (this.data.version !== 1 || this.data.cluster !== cluster) throw new Error(`${path} is not a ${cluster} credit wallet`);
  }

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  private save() {
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(tmp, this.path);
    chmodSync(this.path, 0o600);
  }

  /**
   * Checks an issuer key list against the pins and returns this month's key.
   * Refuses a list for another cluster, a key that changed for a month already
   * seen, or a list without this month's key.
   */
  acceptKeyList(list: PublishedKeyList): { month: string; keyId: Buffer; pub: KeyObject } {
    if (list?.version !== 1 || list.cluster !== this.cluster) throw new Error(`the issuer's key list is not for ${this.cluster}`);
    // The release decides which keys exist: an unlisted key is refused before it is pinned or used.
    (this.opts.pinned ?? PinnedKeys.bundled(this.cluster)).checkList(list);
    const read = list.keys.map(readPublishedKey);
    for (const k of read) {
      const pinned = this.data.pins[k.month];
      if (pinned && pinned !== k.keyId.toString("base64url")) throw new Error(`the issuer's key for ${k.month} changed; not buying`);
    }
    for (const k of read) this.data.pins[k.month] = k.keyId.toString("base64url");
    this.save();
    const month = monthOf(this.now());
    const current = read.find((k) => k.month === month);
    if (!current) throw new Error(`the issuer published no key for ${month}`);
    return current;
  }

  /** Second-origin check: each mirror must publish the same key (id and hash) for every month the issuer lists. */
  private async checkMirrors(list: PublishedKeyList, f: typeof fetch) {
    for (const m of this.opts.mirrors ?? []) {
      // A mirror is only a check if the issuer cannot rewrite it on the wire: https, and run by someone else.
      const u = new URL(m);
      if (u.protocol !== "https:" && !(this.opts.allowInsecureMirrors && u.protocol === "http:")) throw new Error(`key list mirror ${m} must be https`);
      const r = await f(new URL(KEY_LIST_PATH, m), { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) throw new Error(`key list mirror ${m}: ${r.status}`);
      const other = (await r.json()) as PublishedKeyList;
      if (other?.version !== 1 || other.cluster !== this.cluster) throw new Error(`the key list at ${m} is not for ${this.cluster}`);
      for (const k of list.keys) {
        const o = other.keys.find((x) => x.month === k.month);
        if (!o || o.keyId !== k.keyId || o.spki !== k.spki) throw new Error(`the key list at ${m} disagrees about ${k.month}; not buying`);
      }
    }
  }

  /** Buys one bundle. Returns how many credits were stored. */
  buy(o: BuyOptions): Promise<number> {
    const run = this.buying.then(() => this.buyOne(o));
    this.buying = run.catch(() => {});
    return run;
  }

  private async buyOne(o: BuyOptions): Promise<number> {
    const f = o.fetchImpl ?? fetch;
    // Purchases already paid for come first: finish them rather than pay twice.
    const mine = () => (this.data.pendingBuys ?? []).filter((p) => p.issuerUrl === o.issuerUrl);
    const waiting = mine();
    if (waiting.length) {
      let got = 0;
      let firstError: unknown;
      for (const p of waiting) {
        try {
          got += await this.complete(p, o, f);
        } catch (e) {
          firstError ??= e;
        }
      }
      if (got > 0) return got;
      // Still unresolved (each stays saved and is retried on every buy). One that has been stuck a while is carried
      // and a new purchase goes ahead on a new quote with a new nonce, so the same quote is never paid twice. A young
      // one may still land in a moment, and past MAX_CARRIED nothing new is paid.
      const stuck = mine();
      const carry = stuck.length > 0 && stuck.length <= MAX_CARRIED && stuck.every((p) => this.now() - p.startedAt >= CARRY_AFTER_MS);
      if (!carry) throw firstError ?? new Error("a saved purchase is still unresolved");
    }
    const listRes = await f(new URL(KEY_LIST_PATH, o.issuerUrl), { signal: AbortSignal.timeout(10_000) });
    if (!listRes.ok) throw new Error(`key list: ${listRes.status}`);
    const list = (await listRes.json()) as PublishedKeyList;
    await this.checkMirrors(list, f);
    const key = this.acceptKeyList(list);

    const nonces = Array.from({ length: o.bundle }, () => randomBytes(32));
    const msgs = nonces.map((n) => creditMessage(this.cluster, key.keyId, n));
    const blinded = msgs.map((m) => blind(key.pub, m));
    const body = JSON.stringify({ bundle: o.bundle, keyId: key.keyId.toString("base64url"), blinded: blinded.map((b) => b.blinded.toString("base64")) });
    const url = new URL(BUY_PATH, o.issuerUrl);

    const quoteRes = await f(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(30_000) });
    if (quoteRes.status !== 402) throw new Error(`expected a quote, got ${quoteRes.status}`);
    const header = quoteRes.headers.get("payment-required");
    if (!header) throw new Error("the issuer sent no PAYMENT-REQUIRED header");
    const required = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as PaymentRequiredBody;
    const req = required.accepts?.[0];
    if (!req || req.scheme !== "exact" || !/^[0-9]+$/.test(req.amount)) throw new Error("the issuer's quote is not an exact payment");
    if (BigInt(req.amount) > o.maxPrice) throw new Error(`the quote (${req.amount}) is over your limit (${o.maxPrice})`);

    const payment = await o.pay(req);
    // Saved before the payment is sent: from here on, whatever happens, the purchase can be finished.
    const rec: PendingBuy = {
      issuerUrl: o.issuerUrl,
      bundle: o.bundle,
      month: key.month,
      keyId: key.keyId.toString("base64url"),
      spki: (key.pub.export({ format: "der", type: "spki" }) as Buffer).toString("base64"),
      body,
      payment,
      nonces: nonces.map((n) => n.toString("hex")),
      invs: blinded.map((x) => x.inv.toString(16)),
      startedAt: this.now(),
    };
    (this.data.pendingBuys ??= []).push(rec);
    this.save();
    return this.complete(rec, o, f);
  }

  /**
   * Drops saved purchases for one issuer, or for all with `{ all: true }` (never by default).
   *
   * Normally not needed: an unresolved purchase is retried on every buy, and once it has waited 10 minutes a new
   * purchase from the same issuer goes ahead alongside it (one carried purchase per issuer). Call this only to
   * clear purchases that will never resolve, after 8 days: past the facilitator's 7-day record and the issuer's
   * 8-day claim nothing can be collected. A younger purchase may still be collectable, so it is refused unless
   * `force` is set, which is for an operator who has checked the payment on chain (never for an agent's own
   * judgement). Returns the payment prefixes dropped, so they can be checked or logged.
   */
  abandonPurchases(which: { issuerUrl: string } | { all: true }, opts: { force?: boolean } = {}): { dropped: string[]; kept: number } {
    const all_ = !!which && "all" in which && (which as { all: unknown }).all === true;
    if (!all_ && typeof (which as { issuerUrl?: unknown } | undefined)?.issuerUrl !== "string") throw new Error("abandonPurchases needs { issuerUrl } or { all: true }");
    const sel = (p: PendingBuy) => (all_ ? true : p.issuerUrl === (which as { issuerUrl: string }).issuerUrl);
    const old = (p: PendingBuy) => this.now() - p.startedAt >= 8 * 86_400_000;
    const all = this.data.pendingBuys ?? [];
    const drop = all.filter((p) => sel(p) && (opts.force || old(p)));
    this.data.pendingBuys = all.filter((p) => !drop.includes(p));
    this.save();
    const sigOf = (p: PendingBuy) => String((p.payment?.payload as { transaction?: string } | undefined)?.transaction ?? "").slice(0, 16);
    return { dropped: drop.map(sigOf), kept: all.filter((p) => sel(p) && !drop.includes(p)).length };
  }

  /** Purchases paid for but not yet delivered (an "unconfirmed" payment, a lost response, a crash). */
  pendingPurchases(): number {
    return this.data.pendingBuys?.length ?? 0;
  }

  /**
   * Finishes a pending purchase by sending its stored payment again. The issuer answers with the same
   * signatures once the payment lands. The purchase is dropped only when the issuer refuses it for good and the
   * buyer's own check of the chain says the payment can never land; anything else leaves it for the next call.
   */
  private async complete(rec: PendingBuy, o: BuyOptions, f: typeof fetch): Promise<number> {
    const id = payIdOf(rec.payment);
    const done = () => {
      this.data.pendingBuys = (this.data.pendingBuys ?? []).filter((p) => payIdOf(p.payment) !== id);
      this.save();
    };
    let paid: Response;
    try {
      paid = await f(new URL(BUY_PATH, rec.issuerUrl), {
        method: "POST",
        headers: { "content-type": "application/json", "payment-signature": Buffer.from(JSON.stringify(rec.payment)).toString("base64") },
        body: rec.body,
        signal: AbortSignal.timeout(90_000),
      });
    } catch (e) {
      throw new Error(`the purchase is saved and will be retried: ${(e as Error)?.message ?? e}`);
    }
    const out = (await paid.json().catch(() => ({}))) as { month?: string; keyId?: string; blindSignatures?: string[]; error?: string; message?: string };
    if (paid.status !== 200) {
      // Forget a purchase only when the refusal is final and the chain, read by this side, shows the payment can never land:
      // the issuer holds the signed payment, so its word alone could make the buyer give up credits it then collects for.
      // quote_invalid, key_rotated and the like say nothing about whether a payment landed: the purchase stays.
      const refused = ["transaction_failed", "transaction_dropped", "bad_blinded", "bad_bundle"].includes(out.error ?? "");
      const definite = refused && (await o.paymentOutcome?.(rec.payment, rec.startedAt).catch(() => "unknown" as const)) === "never";
      if (definite) done();
      const age = Math.round((this.now() - rec.startedAt) / 60_000);
      throw new Error(`buy refused: ${out.error ?? paid.status} ${out.message ?? ""}${definite ? "" : ` (a purchase started ${age} min ago is saved and will be retried on every buy; after 10 min a new purchase from this issuer can go ahead alongside it; abandonPurchases({ issuerUrl }) clears it only once it is 8 days old)`}`.trim());
    }
    const pub = createPublicKey({ key: Buffer.from(rec.spki, "base64"), format: "der", type: "spki" });
    if (out.month !== rec.month || out.keyId !== rec.keyId || out.blindSignatures?.length !== rec.bundle) throw new Error("the issuer's answer does not match the bundle");

    // Every signature must check against the pinned key, or none are kept (the purchase stays saved).
    const keyId = Buffer.from(rec.keyId, "base64url");
    const nonces = rec.nonces.map((n) => Buffer.from(n, "hex"));
    const sigs = out.blindSignatures.map((s, i) => finalize(pub, creditMessage(this.cluster, keyId, nonces[i]), Buffer.from(s, "base64"), BigInt("0x" + rec.invs[i])));
    // Idempotent per payment: if another call already finished this purchase, its credits are not stored again.
    const stillSaved = (this.data.pendingBuys ?? []).some((p) => payIdOf(p.payment) === id);
    if (stillSaved && !this.data.credits.some((c) => c.pay === id)) {
      for (const [i, sig] of sigs.entries()) {
        this.data.credits.push({ credit: encodeCredit(keyId, nonces[i], sig).toString("base64"), month: rec.month, boughtAt: this.now(), pay: id });
      }
    }
    done();
    return sigs.length;
  }

  /** Unspent credits that have not expired. */
  count(): number {
    const t = this.now();
    return this.data.credits.filter((c) => t < validUntil(c.month)).length;
  }

  /** Takes the oldest usable credit for one request (the Ringside-Credit header value), or null. */
  take(): string | null {
    const t = this.now();
    this.data.credits = this.data.credits.filter((c) => t < validUntil(c.month));
    const i = this.data.credits.findIndex((c) => t - c.boughtAt >= (this.opts.minAgeMs ?? 0));
    if (i < 0) {
      this.save();
      return null;
    }
    const [c] = this.data.credits.splice(i, 1);
    this.save();
    return c.credit;
  }
}
