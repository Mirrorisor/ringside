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
import type { AgentKit, QuoteInput } from "./kit.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const MCP_PROTOCOL = "2025-06-18";

type Json = Record<string, any>;
export interface Rpc { jsonrpc: "2.0"; id?: number | string | null; method?: string; params?: Json; result?: any; error?: { code: number; message: string } }

export interface CreditsPort { count(): number; buy?(bundle: number): Promise<number> }

export interface McpOptions {
  kit: AgentKit;
  marketIds: number[];
  credits?: CreditsPort;
  /** True by default. When true, open and close need the user's yes through the client. */
  confirmEachTrade?: boolean;
  /** True by default and separate from confirmEachTrade: every buy_credits needs the user's yes through the client. */
  confirmEachBuy?: boolean;
  /** Bundles buy_credits may buy per UTC day; on by default (10). A bought bundle counts even if the user later wastes it. */
  maxBundlesPerDay?: number;
  /** Unix milliseconds, for tests. */
  now?: () => number;
}

export const DEFAULT_MAX_BUNDLES_PER_DAY = 10;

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
  { name: "settle", description: "Settle a closed or forfeited position to this key's USDC account.", inputSchema: accountSchema },
  { name: "positions", description: "This key's positions with side, size, range and whether the price is inside it.", inputSchema: { type: "object", properties: {} } },
  { name: "credits", description: "Unspent service credits on this machine.", inputSchema: { type: "object", properties: {} } },
  { name: "buy_credits", description: "Buy one bundle of service credits with the kit's spend wallet.", inputSchema: { type: "object", properties: { bundle: { type: "integer", minimum: 1, maximum: 1000 } }, required: ["bundle"] } },
];

const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
const text = (v: unknown, isError = false) => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v, replacer) }], ...(isError ? { isError: true } : {}) });
/** Only the first line of an error, so nothing long or internal reaches the model. */
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300);

function quoteArgs(a: Json): QuoteInput {
  const n = (k: string) => { const v = Number(a[k]); if (!Number.isFinite(v)) throw new Error(`${k} must be a number.`); return v; };
  if (a.side !== "long" && a.side !== "short") throw new Error("side must be long or short.");
  return { marketId: n("marketId"), side: a.side, tierIndex: n("tierIndex"), leverage: n("leverage"), widthIndex: n("widthIndex") };
}
const accountArg = (a: Json) => { if (typeof a.account !== "string" || a.account.length > 64) throw new Error("account must be an address."); return a.account as string; };

export class McpServer {
  private nextId = 1;
  private pending = new Map<number, (r: Rpc) => void>();
  private canAsk = false;
  private spent = { day: -1, bundles: 0 };
  constructor(private o: McpOptions, private write: (msg: Rpc) => void) {}

  /** Asks the user through the client. Resolves true only on an explicit accept with confirm = true. */
  private async askUser(message: string, always = false): Promise<boolean> {
    if (!always && !(this.o.confirmEachTrade ?? true)) return true;
    if (!this.canAsk) throw new Error("This MCP client cannot ask the user to confirm. Use a client with elicitation" + (always ? " to buy credits." : ", or turn off confirm-each-trade in the kit's secrets file."));
    const id = this.nextId++;
    const reply = await new Promise<Rpc>((res) => {
      this.pending.set(id, res);
      this.write({
        jsonrpc: "2.0", id, method: "elicitation/create",
        params: { message, requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Allow this trade" } }, required: ["confirm"] } },
      });
    });
    return reply.result?.action === "accept" && reply.result?.content?.confirm === true;
  }

  private async call(name: string, a: Json): Promise<unknown> {
    const kit = this.o.kit;
    switch (name) {
      case "markets": return { markets: this.o.marketIds };
      case "quote": return kit.quote(quoteArgs(a));
      case "open": {
        const q = quoteArgs(a);
        const quote = await kit.quote(q);
        if (!quote.ok) throw new Error(`The open is refused: ${quote.reason ?? "not valid"}.`);
        if (!(await this.askUser(`Allow the agent to open a ${q.side} on market ${q.marketId}, locking ${quote.collateral} USDC base units at ${quote.leverage}x?`)))
          throw new Error("The user did not allow this trade.");
        return kit.open(q);
      }
      case "refresh": return kit.refresh(accountArg(a));
      case "close": {
        const acct = accountArg(a);
        if (!(await this.askUser(`Allow the agent to close position ${acct}?`))) throw new Error("The user did not allow this trade.");
        return kit.close(acct);
      }
      case "settle": return kit.settle(accountArg(a));
      case "positions": return { positions: await kit.positions() };
      case "credits": return { credits: this.o.credits?.count() ?? 0 };
      case "buy_credits": {
        if (!this.o.credits?.buy) throw new Error("Buying credits is not set up in this kit.");
        const b = Number(a.bundle);
        if (!Number.isInteger(b) || b < 1 || b > 1000) throw new Error("bundle must be a whole number from 1 to 1000.");
        const day = Math.floor((this.o.now ?? Date.now)() / 86_400_000), limit = this.o.maxBundlesPerDay ?? DEFAULT_MAX_BUNDLES_PER_DAY;
        if (this.spent.day !== day) this.spent = { day, bundles: 0 };
        if (this.spent.bundles + b > limit) throw new Error(`The daily limit of ${limit} credit bundles would be passed (${this.spent.bundles} bought today).`);
        if ((this.o.confirmEachBuy ?? true) && !(await this.askUser(`Allow the agent to buy ${b} credit bundle${b === 1 ? "" : "s"} with the spend wallet?`, true)))
          throw new Error("The user did not allow this purchase.");
        // Reserve before buying so concurrent calls cannot pass the limit together; give it back if the buy fails.
        if (this.spent.day !== day) this.spent = { day, bundles: 0 };
        if (this.spent.bundles + b > limit) throw new Error(`The daily limit of ${limit} credit bundles would be passed (${this.spent.bundles} bought today).`);
        this.spent.bundles += b;
        try { return { bought: await this.o.credits.buy(b) }; } catch (e) { this.spent.bundles -= b; throw e; }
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
