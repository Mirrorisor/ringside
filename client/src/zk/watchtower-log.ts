/**
 * The watchtower's public refresh log (attack review, 13 Dec 2026: "a public refresh log of requests and posts").
 *
 * A trader who hands the watchtower a ladder has to trust that it posts the refreshes it holds. The log lets anyone check that: every
 * accepted or deleted ladder and every refresh sent, failed or dropped gets one line, and GET /v1/log serves them to the operator (bearer token) and, for one position, to its owner (signed request); the public gets only hourly counts. Each sent
 * refresh carries its transaction signature, so the line can be matched against the chain, and a refresh that was due but missing shows
 * as a gap between "upload" and "drop: closed".
 *
 * A line holds only what the chain already shows for a covered position (its account, the signing key, seq and range) plus times. It
 * holds no owner wallet, no IP address, no proof and no ladder hash. Lines are kept in memory, newest last, up to `max`; the file copy is
 * appended for the operator and is not served.
 */
import { appendFileSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import type { PublicKey } from "@solana/web3.js";

export type LogKind = "upload" | "replace" | "delete" | "refresh" | "refresh-failed" | "drop" | "restore";

export interface LogLine {
  /** Sequence number of the line, from 1, so a reader can page with `since`. */
  n: number;
  /** Unix seconds. */
  at: number;
  kind: LogKind;
  account: string;
  key: string;
  seq?: string;
  range?: number;
  signature?: string;
  reason?: string;
}

export const DEFAULT_LOG_LINES = 5000;
/** The file copy is rotated at this size or age, keeping one earlier file. */
export const DEFAULT_LOG_FILE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_LOG_FILE_SECS = 30 * 86_400;
export const MAX_LOG_PAGE = 500;

export class RefreshLog {
  private lines: LogLine[] = [];
  private next = 1;
  /** Who owns an account and which key covers it, for as long as one of its lines is kept. Never served in a line. */
  private holders = new Map<string, { owner: string; key: string }>();
  /** The size of the file copy and the time of its first line. */
  private written = 0;
  private since: number | undefined;
  constructor(private readonly o: { max?: number; file?: string; now?: () => number; maxFileBytes?: number; maxFileSecs?: number } = {}) {
    if (!o.file) return;
    try {
      this.written = statSync(o.file).size;
      const first = JSON.parse(readFileSync(o.file, "utf8").split("\n", 1)[0]) as { at?: unknown };
      if (typeof first.at === "number") this.since = first.at;
    } catch { /* no file yet, or one that does not read: it rotates by size */ }
  }

  private append(line: LogLine): void {
    const file = this.o.file!;
    const text = JSON.stringify(line) + "\n";
    const period = this.o.maxFileSecs ?? DEFAULT_LOG_FILE_SECS;
    const old = this.since !== undefined && line.at - this.since >= period;
    if (this.written > 0 && (old || this.written + text.length > (this.o.maxFileBytes ?? DEFAULT_LOG_FILE_BYTES))) {
      // A file that began two periods ago or more is not worth keeping as the earlier one.
      if (this.since !== undefined && line.at - this.since >= 2 * period) { unlinkSync(file); try { unlinkSync(`${file}.1`); } catch { /* none */ } }
      else renameSync(file, `${file}.1`);
      this.written = 0;
      this.since = undefined;
    }
    appendFileSync(file, text, { mode: 0o600 });
    this.written += text.length;
    this.since ??= line.at;
  }

  add(kind: LogKind, account: PublicKey, key: PublicKey, extra: { seq?: bigint; range?: number; signature?: string; reason?: string; owner?: PublicKey } = {}): LogLine {
    const line: LogLine = {
      n: this.next++, at: (this.o.now ?? (() => Math.floor(Date.now() / 1000)))(), kind, account: account.toBase58(), key: key.toBase58(),
      ...(extra.seq !== undefined ? { seq: extra.seq.toString() } : {}),
      ...(extra.range !== undefined ? { range: extra.range } : {}),
      ...(extra.signature ? { signature: extra.signature } : {}),
      ...(extra.reason ? { reason: extra.reason } : {}),
    };
    this.lines.push(line);
    if (extra.owner) this.holders.set(line.account, { owner: extra.owner.toBase58(), key: line.key });
    const max = this.o.max ?? DEFAULT_LOG_LINES;
    if (this.lines.length > max) {
      const gone = this.lines.splice(0, this.lines.length - max);
      const left = new Set(this.lines.map((l) => l.account));
      for (const g of gone) if (!left.has(g.account)) this.holders.delete(g.account);
    }
    if (this.o.file) { try { this.append(line); } catch { /* the file copy never stops a pass */ } }
    return line;
  }

    /** The owner and key of an account that still has lines in the log, so its owner can read them after the ladder is gone. */
  holder(account: string): { owner: string; key: string } | undefined {
    return this.holders.get(account);
  }

  /** Public view: counts per kind per whole hour for the last `hours` hours before `now`, newest last. No account, key, signature or exact time. */
  aggregate(now: number, hours = 168): { buckets: Array<{ at: number } & Partial<Record<LogKind, number>>> } {
    const by = new Map<number, { at: number } & Partial<Record<LogKind, number>>>();
    for (const l of this.lines) {
      if (l.at < now - hours * 3600) continue;
      const at = Math.floor(l.at / 3600) * 3600;
      const b = by.get(at) ?? { at };
      b[l.kind] = (b[l.kind] ?? 0) + 1;
      by.set(at, b);
    }
    return { buckets: [...by.values()].sort((a, b) => a.at - b.at).slice(-Math.max(1, hours)) };
  }

  /** Lines after `since` (oldest first), at most `limit`; optionally only one account's. */
  page(since = 0, limit = MAX_LOG_PAGE, account?: string): { lines: LogLine[]; next: number } {
    const out = this.lines.filter((l) => l.n > since && (!account || l.account === account)).slice(0, Math.min(Math.max(1, limit), MAX_LOG_PAGE));
    return { lines: out, next: out.length ? out[out.length - 1].n : since };
  }
}
