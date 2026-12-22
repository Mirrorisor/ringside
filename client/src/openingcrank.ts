/**
 * The keeper's opening crank: crosses every batch whose window is over and pays every claim. It runs
 * in its own loop, apart from fills, liquidations and price updates, and everything it does in one
 * pass is bounded: one pass at a time, a few sends in flight, a cap on sends, exponential backoff per
 * deposit after a failure, and a capped spend on recreating token accounts.
 *
 * Claims go a few to a transaction. When such a group fails, each of its claims is sent alone, then
 * and from then on, so one bad claim is never grouped with others again.
 */
import type { Address, Instruction } from "@solana/kit";
import { ata } from "./graduation.js";
import { batches, claimOpenDevIx, claimOpenIx, createAtaIdempotentIx, crossOpenIx, openingWork, type OpeningDeposit, type OpeningState, type OpeningWork } from "./opening.js";

export interface OpeningIO {
  scan(): Promise<{ curves: OpeningState[]; deposits: OpeningDeposit[]; slot: bigint }>;
  recipients(): Promise<{ fee: Address; insurance: Address }>;
  /** Which of these accounts do not exist. */
  missingAccounts(accounts: Address[]): Promise<Set<Address>>;
  send(ixs: Instruction[], computeUnits?: number): Promise<void>;
  /** What this pass found to do. */
  planned?(work: OpeningWork): void;
  /** Outcome of a cross or a creator's claim, for the alerts. */
  result?(key: string, ok: boolean, message?: string): void;
}

export interface OpeningCrankOptions {
  /** Transactions sent in one pass, at most. */
  maxSends?: number;
  /** Transactions in flight at once, at most. */
  concurrency?: number;
  /** Token accounts recreated in one pass and in one hour, at most: the caller pays their rent. */
  maxCreates?: number;
  maxCreatesPerHour?: number;
  /** First wait after a failure; it doubles with each further one, up to `maxBackoffMs`. */
  backoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

interface Retry { failures: number; nextAt: number }
interface Job {
  keys: string[];
  computeUnits?: number;
  ixs: () => Promise<Instruction[]>;
  claims?: OpeningDeposit[];
  /** The same claim sent alone. */
  single?: (d: OpeningDeposit) => Job;
  create?: boolean;
  report?: boolean;
  done: string;
}

const HOUR_MS = 3_600_000;

export class OpeningCrank {
  private running = false;
  /** Key -> backoff after failures. A deposit listed here (even with none yet) is sent alone. */
  private retries = new Map<string, Retry>();
  /** Deposits this keeper has already paid a token account for. */
  private created = new Set<string>();
  private createdAt: number[] = [];
  private readonly o: Required<OpeningCrankOptions>;

  constructor(private io: OpeningIO, private caller: Address, opts: OpeningCrankOptions = {}) {
    this.o = {
      maxSends: 20, concurrency: 4, maxCreates: 3, maxCreatesPerHour: 30, backoffMs: 30_000, maxBackoffMs: HOUR_MS,
      now: Date.now, log: (m) => console.log(`[keeper] ${m}`), ...opts,
    };
  }

  /** One pass. Does nothing while another is still running. */
  async pass(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.work();
    } finally {
      this.running = false;
    }
  }

  private async work() {
    const { curves, deposits, slot } = await this.io.scan();
    const work = openingWork(curves, deposits, slot);
    this.io.planned?.(work);
    this.forgetGone(work);
    if (work.cross.length + work.claims.length + work.devClaims.length === 0) return;
    const jobs = await this.plan(work);
    await this.run(jobs);
  }

  private forgetGone(work: OpeningWork) {
    const live = new Set<string>([
      ...work.claims.map((d) => d.key as string),
      ...work.cross.map((c) => `cross:${c.mint}`),
      ...work.devClaims.map((c) => `devclaim:${c.mint}`),
    ]);
    for (const k of this.retries.keys()) if (!live.has(k)) this.retries.delete(k);
    for (const k of this.created) if (!live.has(k)) this.created.delete(k);
  }

  private ready(key: string) {
    return (this.retries.get(key)?.nextAt ?? 0) <= this.o.now();
  }

  /** Jobs in the order they are sent: crosses, creator claims, new claims, recreations, retries. */
  private async plan(work: OpeningWork): Promise<Job[]> {
    const due = work.claims.filter((d) => this.ready(d.key));
    const crosses = work.cross.filter((c) => this.ready(`cross:${c.mint}`));
    const devClaims = work.devClaims.filter((c) => this.ready(`devclaim:${c.mint}`));
    if (due.length + crosses.length + devClaims.length === 0) return [];
    const { fee, insurance } = await this.io.recipients();

    const jobs: Job[] = [
      ...crosses.map((c): Job => ({
        keys: [`cross:${c.mint}`], report: true,
        ixs: async () => [await crossOpenIx(c.mint, fee, insurance)],
        done: `crossed the opening batch of ${c.mint}: ${c.batchGrossLamports} lamports from ${c.batchDepositors} deposits`,
      })),
      ...devClaims.map((c): Job => ({
        keys: [`devclaim:${c.mint}`], report: true,
        ixs: async () => [await claimOpenDevIx(this.caller, c.mint, c.creator, fee, insurance)],
        done: `locked the dev share of ${c.mint}'s opening batch`,
      })),
    ];

    const accounts = await Promise.all(due.map((d) => ata(d.buyer, d.mint)));
    const missing = due.length ? await this.io.missingAccounts(accounts) : new Set<Address>();
    const claimJob = (group: OpeningDeposit[], create = false): Job => ({
      keys: group.map((d) => d.key), claims: group, create, single: (d) => claimJob([d]),
      computeUnits: 200_000 + 60_000 * group.length + (create ? 40_000 : 0),
      ixs: async () => [
        ...(create ? [await createAtaIdempotentIx(this.caller, group[0].buyer, group[0].mint)] : []),
        ...(await Promise.all(group.map((d) => claimOpenIx(this.caller, d.mint, d.buyer, fee, insurance)))),
      ],
      done: `paid ${group.length} opening claim${group.length === 1 ? "" : "s"}`,
    });

    const hourAgo = this.o.now() - HOUR_MS;
    this.createdAt = this.createdAt.filter((t) => t > hourAgo);
    let allowance = Math.min(this.o.maxCreates, this.o.maxCreatesPerHour - this.createdAt.length);
    const fresh: OpeningDeposit[] = [], recreate: Job[] = [], alone: OpeningDeposit[] = [];
    due.forEach((d, i) => {
      if (missing.has(accounts[i])) {
        // Closed again after this keeper paid for it: the owner can reopen it, or claim themselves.
        if (this.created.has(d.key)) this.fail(d.key);
        else if (allowance > 0) { allowance--; recreate.push(claimJob([d], true)); }
      } else if (this.retries.has(d.key)) alone.push(d);
      else fresh.push(d);
    });
    alone.sort((a, b) => this.retries.get(a.key)!.nextAt - this.retries.get(b.key)!.nextAt);
    jobs.push(...batches(fresh).map((g) => claimJob(g)), ...recreate, ...alone.map((d) => claimJob([d])));
    return jobs;
  }

  private fail(key: string) {
    const failures = (this.retries.get(key)?.failures ?? 0) + 1;
    const wait = Math.min(this.o.backoffMs * 2 ** (failures - 1), this.o.maxBackoffMs);
    this.retries.set(key, { failures, nextAt: this.o.now() + wait });
  }

  private async run(queue: Job[]) {
    let sends = 0, failed = 0, firstError = "";
    let active = 0;
    const one = async (job: Job) => {
      try {
        if (job.create) this.createdAt.push(this.o.now());
        await this.io.send(await job.ixs(), job.computeUnits);
        for (const k of job.keys) this.retries.delete(k);
        if (job.create) this.created.add(job.keys[0]);
        if (job.report) this.io.result?.(job.keys[0], true);
        this.o.log(job.done);
      } catch (e) {
        const message = reason(e);
        if (job.claims && job.claims.length > 1) {
          // Each of them alone from now on, the first try now.
          for (const d of job.claims) this.retries.set(d.key, { failures: 0, nextAt: 0 });
          queue.unshift(...job.claims.map((d) => job.single!(d)));
          return;
        }
        for (const k of job.keys) this.fail(k);
        failed++;
        firstError ||= `${job.keys[0]}: ${message}`;
        if (job.report) this.io.result?.(job.keys[0], false, message.slice(0, 200));
      }
    };
    // A fixed pool: a failed group adds jobs, so workers wait while others are still running.
    await new Promise<void>((done) => {
      const pump = () => {
        while (active < this.o.concurrency && sends < this.o.maxSends && queue.length) {
          const job = queue.shift()!;
          sends++;
          active++;
          void one(job).finally(() => { active--; pump(); });
        }
        if (active === 0) done();
      };
      pump();
    });
    if (failed) this.o.log(`${failed} opening send(s) failed and back off; first: ${firstError}`);
  }
}

/** The program's error line from the logs when there is one, else the message. */
function reason(e: unknown): string {
  const err = e as { message?: string; context?: { logs?: string[] }; cause?: { context?: { logs?: string[] } } };
  const logs = err.context?.logs ?? err.cause?.context?.logs ?? [];
  return logs.find((l) => l.includes("Error Code") || l.includes("Error Message")) ?? err.message ?? String(e);
}
