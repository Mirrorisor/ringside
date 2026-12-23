/**
 * The kit's local stdio MCP server (agent access plan PR 2; docs/agents.md, section 4).
 *
 * Newline-delimited JSON-RPC 2.0 over stdin and stdout, written without an SDK so the kit adds no
 * dependency. Tools return results only, never a secret, key, witness or proof.
 *
 * Confirm-each-trade (on by default): before every open and close the server asks the user through the
 * MCP client's elicitation request, which the client shows to the person, not the model. A client that
 * cannot ask the user gets a refusal for open and close unless confirm-each-trade was turned off in the
 * secrets file. The model can never answer the question itself.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentKit, QuoteInput } from "./kit.js";
import { allowance, type SpendLimit } from "./limit.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const MCP_PROTOCOL = "2025-06-18";

type Json = Record<string, any>;
export interface Rpc { jsonrpc: "2.0"; id?: number | string | null; method?: string; params?: Json; result?: any; error?: { code: number; message: string } }

/**
 * Credits are the unit throughout: the tool's `credits` argument, the prompt, the daily limit and the guard file all count credits.
 * `price(credits)` is what they cost in USDC base units (6 decimals); the confirmation shows it, and a buy without one is refused.
 * `buy(credits, maxPrice, limit)` must sign its payment under `limit` (buildExactPayment takes it), an allowance of `maxPrice` already
 * taken from the kit's daily spending limit. It must not charge more than `maxPrice` (the amount the user was shown): when the real charge would be higher it
 * throws a `BuyFailedError` and pays nothing. It must throw a `BuyFailedError` only when it is certain nothing was paid (with a
 * CreditWallet: only when `pendingPurchases()` shows the wallet no longer holds the purchase); any other error
 * (a timeout, an unconfirmed transaction) counts as possibly paid and keeps the daily budget spent. It resolves with the credits it really bought (it sells whole bundles, so this can be more than asked); the daily budget counts the larger of that and the request.
 */
export interface CreditsPort { count(): number; buy?(credits: number, maxPrice: bigint, limit: SpendLimit): Promise<number>; price?(credits: number): bigint }

/** The purchase definitely did not happen (refused before any payment was sent). */
export class BuyFailedError extends Error {}

export interface McpOptions {
  kit: AgentKit;
  marketIds: number[];
  credits?: CreditsPort;
  /** A question nobody answers counts as a no after this long (default ten minutes), so it cannot hold later opens for good. */
  askTimeoutMs?: number;
  /** True by default. When true, open and close need the user's yes through the client. */
  confirmEachTrade?: boolean;
  /** Credits buy_credits may buy per UTC day; on by default (1000). */
  maxCreditsPerDay?: number;
  /** The kit's data folder: today's count is kept in `buy-guard.json` there, so a restart does not give the budget back. Without it the count lives in memory only. */
  dataDir?: string;
  /** Unix milliseconds, for tests. */
  now?: () => number;
}

export const DEFAULT_MAX_CREDITS_PER_DAY = 1000;

const quoteSchema = {
  type: "object",
  properties: {
    marketId: { type: "integer" }, side: { type: "string", enum: ["long", "short"] },
    tierIndex: { type: "integer", minimum: 0 }, leverage: { type: "number", minimum: 1 }, widthIndex: { type: "integer", minimum: 0 },
  },
  required: ["marketId", "side", "tierIndex", "leverage", "widthIndex"],
};
const accountSchema = { type: "object", properties: { account: { type: "string" } }, required: ["account"] };

export const TOOLS = [
  { name: "markets", description: "List the market ids this kit trades on.", inputSchema: { type: "object", properties: {} } },
  { name: "quote", description: "What an open would lock and its size at the current price. Sends nothing.", inputSchema: quoteSchema },
  { name: "open", description: "Open a private position. Proves on this machine; asks the user first.", inputSchema: quoteSchema },
  { name: "refresh", description: "Move a position's range around the current price.", inputSchema: accountSchema },
  { name: "close", description: "Request a close. Asks the user first.", inputSchema: accountSchema },
  { name: "refund", description: "Take back the collateral of a position the program no longer accepts proofs for. Asks the user first.", inputSchema: accountSchema },
  { name: "reclaim", description: "Close a settled position's account and take its SOL rent back.", inputSchema: accountSchema },
  { name: "settle", description: "Settle a closed or forfeited position to this key's USDC account.", inputSchema: accountSchema },
  { name: "positions", description: "This key's positions with side, size, range and whether the price is inside it.", inputSchema: { type: "object", properties: {} } },
  { name: "credits", description: "Unspent service credits on this machine.", inputSchema: { type: "object", properties: {} } },
  { name: "buy_credits", description: "Buy service credits with the kit's spend wallet. Asks the user first, showing the price.", inputSchema: { type: "object", properties: { credits: { type: "integer", minimum: 1, maximum: 1000 } }, required: ["credits"] } },
];

/** USDC base units (6 decimals) as text, e.g. 2500000n -> "2.5". */
const usdc = (v: bigint): string => {
  const whole = v / 1_000_000n, frac = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
};
const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
const text = (v: unknown, isError = false) => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v, replacer) }], ...(isError ? { isError: true } : {}) });
/** Only the first line of an error, so nothing long or internal reaches the model. */
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300);

function quoteArgs(a: Json): QuoteInput {
  const n = (k: string) => { const v = Number(a[k]); if (!Number.isFinite(v)) throw new Error(`${k} must be a number.`); return v; };
  if (a.side !== "long" && a.side !== "short") throw new Error("side must be long or short.");
  return { marketId: n("marketId"), side: a.side, tierIndex: n("tierIndex"), leverage: n("leverage"), widthIndex: n("widthIndex") };
}
/** Base58 only: this text goes into questions put to the user, so it must not be able to carry words of its own. */
const accountArg = (a: Json) => { if (typeof a.account !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{1,44}$/.test(a.account)) throw new Error("account must be an address."); return a.account; };

export class McpServer {
  private nextId = 1;
  private pending = new Map<number, (r: Rpc) => void>();
  private canAsk = false;
  private memSpent = { day: -1, credits: 0 };
  constructor(private o: McpOptions, private write: (msg: Rpc) => void) {}

  /** Asks the user through the client. Resolves true only on an explicit accept with confirm = true. */
  private async askUser(message: string, always = false, title = "Allow this trade"): Promise<boolean> {
    if (!always && !(this.o.confirmEachTrade ?? true)) return true;
    if (!this.canAsk) throw new Error("This MCP client cannot ask the user to confirm. Use a client with elicitation" + (always ? " to buy credits." : ", or turn off confirm-each-trade in the kit's secrets file."));
    const id = this.nextId++;
    const reply = await new Promise<Rpc>((res) => {
      const timer = setTimeout(() => { this.pending.delete(id); res({ jsonrpc: "2.0", id }); }, this.o.askTimeoutMs ?? 600_000);
      timer.unref?.();
      this.pending.set(id, (r) => { clearTimeout(timer); res(r); });
      this.write({
        jsonrpc: "2.0", id, method: "elicitation/create",
        params: { message, requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title } }, required: ["confirm"] } },
      });
    });
    return reply.result?.action === "accept" && reply.result?.content?.confirm === true;
  }

  private listed(q: QuoteInput): QuoteInput {
    if (!this.o.marketIds.includes(q.marketId)) throw new Error("This market is not in the kit's list.");
    return q;
  }

  private get spendFile(): string | undefined { return this.o.dataDir ? join(this.o.dataDir, "buy-guard.json") : undefined; }

  /** The stored guard state, or undefined when it cannot be understood (which callers treat as the whole budget spent). */
  private rawSpent(): { day: number; credits: number } | undefined {
    let st: any = this.memSpent;
    const f = this.spendFile;
    if (f) {
      try { st = JSON.parse(readFileSync(f, "utf8")); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") st = { day: -1, credits: 0 }; else return undefined; }
    }
    if (!st || typeof st !== "object" || typeof st.day !== "number" || !Number.isInteger(st.day)) return undefined;
    return { day: st.day, credits: st.credits };
  }

  /** Credits bought on `day`. A guard file that exists but cannot be understood counts as the whole budget spent. */
  private readSpent(day: number, limit: number): number {
    const st = this.rawSpent();
    if (!st) return limit;
    if (st.day !== day) return 0;
    return typeof st.credits === "number" && Number.isInteger(st.credits) && st.credits >= 0 ? st.credits : limit;
  }

  private writeSpent(day: number, credits: number): void {
    const st = { day, credits: Math.max(0, credits) };
    this.memSpent = st;
    const f = this.spendFile;
    if (!f) return;
    mkdirSync(this.o.dataDir as string, { recursive: true, mode: 0o700 });
    writeFileSync(`${f}.tmp`, JSON.stringify(st), { mode: 0o600 });
    renameSync(`${f}.tmp`, f);
  }

  private async call(name: string, a: Json): Promise<unknown> {
    const kit = this.o.kit;
    switch (name) {
      case "markets": return { markets: this.o.marketIds };
      case "quote": return kit.quote(this.listed(quoteArgs(a)));
      case "open": {
        // The kit asks, so the question is made from the very plan it sends.
        return kit.open(this.listed(quoteArgs(a)), (what) => this.askUser(`Allow the agent to ${what}`));
      }
      case "refresh": return kit.refresh(accountArg(a));
      case "close": {
        const acct = accountArg(a);
        if (!(await this.askUser(`Allow the agent to close position ${acct}?`))) throw new Error("The user did not allow this trade.");
        return kit.close(acct);
      }
      case "refund": {
        const acct = accountArg(a);
        if (!(await this.askUser(`Allow the agent to take back the collateral of outdated position ${acct}?`))) throw new Error("The user did not allow this refund.");
        return kit.refund(acct);
      }
      case "settle": return kit.settle(accountArg(a));
      case "reclaim": return kit.reclaim(accountArg(a));
      case "positions": return { positions: await kit.positions() };
      case "credits": return { credits: this.o.credits?.count() ?? 0 };
      case "buy_credits": {
        if (!this.o.credits?.buy) throw new Error("Buying credits is not set up in this kit.");
        const n = Number(a.credits);
        if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error("credits must be a whole number from 1 to 1000.");
        const today = () => Math.floor((this.o.now ?? Date.now)() / 86_400_000);
        let day = today();
        const limit = this.o.maxCreditsPerDay ?? DEFAULT_MAX_CREDITS_PER_DAY;
        const over = (bought: number) => new Error(`The daily limit of ${limit} credits would be passed (${bought} bought today).`);
        if (this.readSpent(day, limit) + n > limit) throw over(this.readSpent(day, limit));
        if (!this.o.credits.price) throw new Error("Buying credits needs a price to show the user, and this kit has none.");
        const cost = this.o.credits.price(n);
        // The kit's one spending limit, before the user is asked about a purchase it would refuse.
        const tooMuch = this.o.kit.guard.overDaily(cost);
        if (tooMuch) throw new Error(tooMuch);
        // Always asked, whatever confirm-each-trade says.
        if (!(await this.askUser(`Buy credits: allow the agent to spend up to ${usdc(cost)} USDC from the spend wallet on ${n} credit${n === 1 ? "" : "s"}?`, true, "Allow this credit purchase")))
          throw new Error("The user did not allow this purchase.");
        // Reserve before buying so concurrent calls cannot pass the limit together. Nothing awaits between the check and the write.
        day = today(); // the answer may come after midnight
        const bought = this.readSpent(day, limit);
        if (bought + n > limit) throw over(bought);
        const release = this.o.kit.guard.reserve(cost);
        this.writeSpent(day, bought + n);
        try {
          const got = await this.o.credits.buy(n, cost, allowance(cost));
          // The payment code says how many credits it really bought (it sells whole bundles). The budget counts the larger of that and the
          // request, and a figure that makes no sense leaves the request counted. Like the refund, this happens only inside the day the
          // credits were reserved in, so it never writes over the next day's count.
          const actual = typeof got === "number" && Number.isInteger(got) && got >= 0 ? got : n;
          if (actual > n && this.rawSpent()?.day === day) { try { this.writeSpent(day, this.readSpent(day, limit) - n + actual); } catch { /* stays at the request */ } }
          return { bought: got };
        } catch (e) {
          // Give the budget back only when the buy certainly did not happen, and only inside the day it was reserved in; a possible payment
          // stays counted. A refund that cannot be written leaves the budget spent and must not replace the real error.
          if (e instanceof BuyFailedError) release();
          if (e instanceof BuyFailedError && this.rawSpent()?.day === day) { try { this.writeSpent(day, Math.max(0, this.readSpent(day, limit) - n)); } catch { /* stays counted */ } }
          throw e;
        }
      }
      default: throw new Error(`Unknown tool: ${name}`);
    }
  }

  /** Handles one incoming message. Returns the reply to write, or null for a notification or a reply to our own request. */
  async handle(m: Rpc): Promise<Rpc | null> {
    if (m.method === undefined && m.id !== undefined && m.id !== null) {
      const res = this.pending.get(Number(m.id));
      if (res) { this.pending.delete(Number(m.id)); res(m); }
      return null;
    }
    const id = m.id ?? null;
    const isNote = m.id === undefined;
    try {
      switch (m.method) {
        case "initialize":
          this.canAsk = Boolean(m.params?.capabilities?.elicitation);
          return { jsonrpc: "2.0", id, result: { protocolVersion: MCP_PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "ringside-agent", version: "0.1.0" } } };
        case "notifications/initialized": return null;
        case "ping": return { jsonrpc: "2.0", id, result: {} };
        case "tools/list": return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
        case "tools/call": {
          try { return { jsonrpc: "2.0", id, result: text(await this.call(String(m.params?.name), m.params?.arguments ?? {}), false) }; }
          catch (e) { return { jsonrpc: "2.0", id, result: text(errText(e), true) }; }
        }
        default:
          return isNote ? null : { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
      }
    } catch (e) {
      return isNote ? null : { jsonrpc: "2.0", id, error: { code: -32603, message: errText(e) } };
    }
  }
}

/** Runs the server on stdio. Nothing but protocol messages goes to stdout. */
export function serveStdio(o: McpOptions, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): McpServer {
  const write = (msg: Rpc) => output.write(JSON.stringify(msg, replacer) + "\n");
  const server = new McpServer(o, write);
  let buf = "";
  input.setEncoding?.("utf8");
  input.on("data", (chunk: string) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: Rpc;
      try { msg = JSON.parse(line); } catch { write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
      void server.handle(msg).then((r) => { if (r) write(r); });
    }
  });
  return server;
}
