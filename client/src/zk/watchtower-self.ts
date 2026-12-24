/**
 * Self-hosted watchtower (docs/watchtower.md section 15, W PR9): the same runner on the trader's own machine, holding the opening of
 * each position instead of an uploaded ladder, so it proves on demand with no band or depth limit. Ringside's watchtower never takes an
 * opening; only this mode does, and only on the trader's machine.
 *
 * The openings sit in one file sealed with a passphrase (scrypt, then AES-256-GCM). They are opened into memory at start and never
 * logged: log lines carry short account ids only. Like the hosted watchtower it sends only `refresh_delegated`, signed by the key the
 * owner named with `set_refresher`, which can move a range and nothing else.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { refreshWitness, type Witness } from "./inputs.js";
import { ladderRanges, maxStepBps } from "./ladder.js";
import { refreshProvable } from "./ladder-cover.js";
import { rangeOnGrid } from "./math.js";
import type { ProofBytes } from "./program.js";
import { proofOutdated, type ProofId } from "./proofid.js";
import { needsRefresh } from "./refresh.js";
import { projectedIndex, refreshFmax, type RefreshAction, type RefreshBackoff } from "./watchtower.js";
import type { WatchedState } from "./watchtower-chain.js";

/** What only the owner knows about one position. Collateral, entry and funding snapshot are read from the chain each pass. */
export interface Opening {
  account: PublicKey;
  market: PublicKey;
  posSecret: bigint;
  salt: bigint;
  /** 0 long, 1 short. */
  side: 0 | 1;
  N: bigint;
}

const MAGIC = "RSWO1";
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;

export class OpeningsError extends Error {
  constructor(readonly code: "format" | "passphrase", message: string) { super(message); }
}

/** Seals openings with a passphrase. The file holds a random salt and nonce, so sealing the same openings twice gives different bytes. */
export function sealOpenings(openings: readonly Opening[], passphrase: string): Uint8Array {
  if (passphrase.length < 12) throw new OpeningsError("passphrase", "use a passphrase of at least 12 characters");
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, SCRYPT);
  const plain = Buffer.from(JSON.stringify(openings.map((o) => ({
    account: o.account.toBase58(), market: o.market.toBase58(), posSecret: o.posSecret.toString(), salt: o.salt.toString(), side: o.side, N: o.N.toString(),
  }))));
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(MAGIC));
  const body = Buffer.concat([c.update(plain), c.final()]);
  key.fill(0);
  plain.fill(0);
  return Buffer.concat([Buffer.from(MAGIC), salt, iv, c.getAuthTag(), body]);
}

/** Opens a sealed file. A wrong passphrase or a changed byte throws `OpeningsError("passphrase")`; nothing is half-read. */
export function openOpenings(bytes: Uint8Array, passphrase: string): Opening[] {
  const b = Buffer.from(bytes);
  if (b.length < 5 + 16 + 12 + 16 || b.subarray(0, 5).toString() !== MAGIC) throw new OpeningsError("format", "not a sealed openings file");
  const salt = b.subarray(5, 21), iv = b.subarray(21, 33), tag = b.subarray(33, 49), body = b.subarray(49);
  const key = scryptSync(passphrase, salt, 32, SCRYPT);
  let plain: Buffer;
  try {
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAAD(Buffer.from(MAGIC));
    d.setAuthTag(tag);
    plain = Buffer.concat([d.update(body), d.final()]);
  } catch {
    throw new OpeningsError("passphrase", "wrong passphrase, or the file was changed");
  } finally {
    key.fill(0);
  }
  try {
    const raw = JSON.parse(plain.toString()) as { account: string; market: string; posSecret: string; salt: string; side: number; N: string }[];
    return raw.map((o) => {
      if (o.side !== 0 && o.side !== 1) throw new Error("side");
      return { account: new PublicKey(o.account), market: new PublicKey(o.market), posSecret: BigInt(o.posSecret), salt: BigInt(o.salt), side: o.side, N: BigInt(o.N) };
    });
  } catch {
    throw new OpeningsError("format", "the openings inside the file are malformed");
  } finally {
    plain.fill(0);
  }
}

export type SelfSkip = "notDue" | "pendingClose" | "noMark" | "market" | "backoff";
export type SelfAlert = "gone" | "closed" | "outdated" | "wrongMarket" | "notDelegated" | "unprovable";

export type SelfPlan =
  | { kind: "refresh"; account: PublicKey; refresher: PublicKey; seq: bigint; lo: bigint; hi: bigint; iProof: bigint; fmax: bigint; urgency: number }
  | { kind: "skip"; account: PublicKey; reason: SelfSkip }
  | { kind: "alert"; account: PublicKey; reason: SelfAlert };

/**
 * The range to move to: the grid range of the account's current width centred nearest the mark. Returns undefined when the position
 * could not be proved healthy across it (too close to liquidation: only the owner can add collateral or close).
 */
export function selfRange(
  o: Opening,
  a: NonNullable<WatchedState["account"]>,
  m: NonNullable<WatchedState["market"]>,
  now: number,
): { lo: bigint; hi: bigint; iProof: bigint; fmax: bigint } | undefined {
  const mark = m.mark!;
  const iProof = projectedIndex(m, now);
  const fmax = refreshFmax(m, a);
  const dI = iProof - a.fundingSnapshot;
  // Every listed width, current one first, narrowest after: a narrower range is provable closer to liquidation.
  const est = a.hi + a.lo === 0n ? 0 : Number(((a.hi - a.lo) * 10_000n) / (a.hi + a.lo));
  const widths = [...a.rangeWidthsBps].sort((x, y) => Math.abs(x - est) - Math.abs(y - est) || x - y);
  for (const w of [widths[0], ...[...a.rangeWidthsBps].sort((x, y) => x - y)]) {
    const step = maxStepBps(w);
    let best: { lo: bigint; hi: bigint } | undefined;
    let off = 0n;
    for (const r of ladderRanges(mark, w, step, 1000)) {
      if (!rangeOnGrid([w], r.lo, r.hi, mark)) continue;
      const t = r.lo + r.hi - 2n * mark;
      const d = t < 0n ? -t : t;
      if (!best || d < off) { best = r; off = d; }
    }
    if (!best) continue;
    const ok = refreshProvable({ side: BigInt(o.side), N: o.N, C: a.collateral, E: a.entryQ64, lo: best.lo, hi: best.hi, dI, Fmax: fmax, maintBps: BigInt(a.maintBps) });
    if (ok) return { ...best, iProof, fmax };
  }
  return undefined;
}

/** One opening's decision for this pass. Pure. */
export function planSelf(o: Opening, s: WatchedState | undefined, keys: readonly PublicKey[], now: number, blocked?: (a: PublicKey, now: number) => boolean, proof?: ProofId): SelfPlan {
  const base = { account: o.account };
  const a = s?.account;
  if (!a) return { kind: "alert", ...base, reason: "gone" };
  // The program refuses every refresh of it; only a refund (the pilot page) helps.
  if ((a.status === "Open" || a.status === "PendingClose") && proofOutdated(a, proof)) return { kind: "alert", ...base, reason: "outdated" };
  if (a.status === "PendingClose") return { kind: "skip", ...base, reason: "pendingClose" };
  if (a.status !== "Open") return { kind: "alert", ...base, reason: "closed" };
  if (!a.market.equals(o.market)) return { kind: "alert", ...base, reason: "wrongMarket" };
  const e = s!.entry;
  const same = (x: Uint8Array, y: Uint8Array) => x.length === y.length && x.every((v, i) => v === y[i]);
  if (!e || !keys.some((k) => k.equals(e.refresher)) || !same(e.commitment, a.commitment) || e.accountCreatedSlot !== a.createdSlot) return { kind: "alert", ...base, reason: "notDelegated" };
  const m = s!.market;
  if (!m) return { kind: "skip", ...base, reason: "market" };
  if (m.mark === undefined || m.mark <= 0n) return { kind: "skip", ...base, reason: "noMark" };
  if (!needsRefresh({ mark: m.mark, lo: a.lo, hi: a.hi, rangeExpiry: a.rangeExpiry, now, outOfRangeSince: BigInt(a.outOfRangeSince) })) {
    return { kind: "skip", ...base, reason: "notDue" };
  }
  if (blocked?.(o.account, now)) return { kind: "skip", ...base, reason: "backoff" };
  const r = selfRange(o, a, m, now);
  if (!r) return { kind: "alert", ...base, reason: "unprovable" };
  return { kind: "refresh", ...base, refresher: e.refresher, seq: a.seq, ...r, urgency: a.outOfRangeSince !== 0 ? 0 : Math.max(0, a.rangeExpiry - now) };
}

/** The refresh witness for a plan: the opening plus the chain's public values. */
export async function selfWitness(o: Opening, a: NonNullable<WatchedState["account"]>, p: Extract<SelfPlan, { kind: "refresh" }>): Promise<Witness> {
  return refreshWitness({
    posSecret: o.posSecret, salt: o.salt, side: o.side, N: o.N, C: a.collateral, account: a.address, owner: a.owner,
    seq: p.seq, paramsVersion: BigInt(a.paramsVersion), E: a.entryQ64, Isnap: a.fundingSnapshot, Inow: p.iProof, Fmax: p.fmax,
    lo: p.lo, hi: p.hi, maintBps: BigInt(a.maintBps),
  });
}

export interface SelfDeps {
  openings: readonly Opening[];
  /** The keys this runner signs with (the ones named by `set_refresher`). */
  keys: readonly PublicKey[];
  /** The proof version and key fingerprint the program accepts (`proofOfIdl`). */
  proof: ProofId | undefined;
  backoff: RefreshBackoff;
  read: (wanted: { account: PublicKey; market: PublicKey }[]) => Promise<{ now: number; states: Map<string, WatchedState> }>;
  prove: (w: Witness) => Promise<ProofBytes>;
  send: (a: RefreshAction, s: WatchedState) => Promise<string | void>;
  alert?: (account: PublicKey, reason: SelfAlert) => void | Promise<void>;
  log?: (m: string) => void;
}

export interface SelfResult { now: number; refreshed: number; failed: number; alerts: number }

const short = (k: PublicKey) => k.toBase58().slice(0, 6);

/** One pass over the openings: prove and send each refresh that is due, most urgent first. Alerts go out once per account and reason. */
export async function runSelfPass(d: SelfDeps, told: Set<string>): Promise<SelfResult> {
  const log = d.log ?? (() => {});
  const res: SelfResult = { now: 0, refreshed: 0, failed: 0, alerts: 0 };
  if (!d.openings.length) return res;
  const { now, states } = await d.read(d.openings.map((o) => ({ account: o.account, market: o.market })));
  res.now = now;
  const plans = d.openings.map((o) => {
    const s = states.get(o.account.toBase58());
    return { o, s, p: planSelf(o, s, d.keys, now, d.backoff.blocked, d.proof) };
  });
  plans.sort((x, y) => (x.p.kind === "refresh" && y.p.kind === "refresh" ? x.p.urgency - y.p.urgency : x.p.kind === "refresh" ? -1 : y.p.kind === "refresh" ? 1 : 0));
  for (const { o, s, p } of plans) {
    const key = `${o.account.toBase58()}:${p.kind === "skip" ? "" : p.kind === "alert" ? p.reason : ""}`;
    if (p.kind === "alert") {
      if (!told.has(key)) {
        told.add(key);
        res.alerts++;
        log(`alert ${short(o.account)}: ${p.reason}`);
        try { await d.alert?.(o.account, p.reason); } catch { /* an alert never stops the pass */ }
      }
      continue;
    }
    for (const k of told) if (k.startsWith(`${o.account.toBase58()}:`)) told.delete(k);
    if (p.kind !== "refresh") continue;
    try {
      const proof = await d.prove(await selfWitness(o, s!.account!, p));
      const action: RefreshAction = {
        kind: "refresh", account: o.account, hash: "self", refresher: p.refresher, market: s!.account!.market, seq: p.seq, range: 0,
        lo: p.lo, hi: p.hi, iProof: p.iProof, proof: { a: proof.a, b: proof.b, c: proof.c }, remaining: s!.market!.priceAccounts, urgency: p.urgency,
      };
      await d.send(action, s!);
      d.backoff.succeeded(o.account);
      res.refreshed++;
      log(`refreshed ${short(o.account)} seq ${p.seq}`);
    } catch (e) {
      d.backoff.failed(o.account, now);
      res.failed++;
      log(`refresh failed ${short(o.account)} (${d.backoff.failures(o.account)} in a row): ${e instanceof Error ? e.message.split("\n")[0] : "error"}`);
    }
  }
  return res;
}
