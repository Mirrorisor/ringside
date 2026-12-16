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
import { randomBytes, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getAddressEncoder,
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
import { MEMO_PROGRAM, type PaymentPayload, type PaymentRequirements } from "../facilitator.js";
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
 */
export async function buildExactPayment(
  req: PaymentRequirements,
  wallet: KeyPairSigner,
  lifetime: { blockhash: string; lastValidBlockHeight: bigint },
  opts: { decimals?: number; microLamportsPerCu?: bigint } = {},
): Promise<PaymentPayload> {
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
  const signed = await partiallySignTransaction([wallet.keyPair], compileTransaction(msg));
  return { x402Version: 2, accepted: req, payload: { transaction: getBase64EncodedWireTransaction(signed) } };
}

type Stored = { credit: string; month: string; boughtAt: number };
type WalletFile = { version: 1; cluster: CreditCluster; pins: Record<string, string>; credits: Stored[] };

export interface BuyOptions {
  issuerUrl: string;
  bundle: number;
  /** Refuse a quote above this many USDC base units. */
  maxPrice: bigint;
  /** Signs the x402 payment for the quote (usually buildExactPayment with the spend wallet). */
  pay: (req: PaymentRequirements) => Promise<PaymentPayload>;
  fetchImpl?: typeof fetch;
}

export interface WalletOptions {
  now?: () => number;
  minAgeMs?: number;
  /** The release's pinned keys. Defaults to client/credits/pinned-keys.json. */
  pinned?: PinnedKeys;
  /** Other origins serving the same key list. Every one must agree with the issuer's, key for key. */
  mirrors?: string[];
}

export class CreditWallet {
  private data: WalletFile;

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
  async buy(o: BuyOptions): Promise<number> {
    const f = o.fetchImpl ?? fetch;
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
    const paid = await f(url, {
      method: "POST",
      headers: { "content-type": "application/json", "payment-signature": Buffer.from(JSON.stringify(payment)).toString("base64") },
      body,
      signal: AbortSignal.timeout(90_000),
    });
    const out = (await paid.json()) as { month?: string; keyId?: string; blindSignatures?: string[]; error?: string; message?: string };
    if (paid.status !== 200) throw new Error(`buy refused: ${out.error ?? paid.status} ${out.message ?? ""}`.trim());
    if (out.month !== key.month || out.keyId !== key.keyId.toString("base64url") || out.blindSignatures?.length !== o.bundle) throw new Error("the issuer's answer does not match the bundle");

    // Every signature must check against the pinned key, or none are kept.
    const sigs = out.blindSignatures.map((s, i) => finalize(key.pub, msgs[i], Buffer.from(s, "base64"), blinded[i].inv));
    const boughtAt = this.now();
    for (const [i, sig] of sigs.entries()) {
      this.data.credits.push({ credit: encodeCredit(key.keyId, nonces[i], sig).toString("base64"), month: key.month, boughtAt });
    }
    this.save();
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
