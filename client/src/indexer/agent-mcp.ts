/**
 * The hosted read MCP (agent access plan PR 8; docs/agents.md, section 4).
 *
 * MCP over plain HTTP at POST /mcp (one JSON-RPC message in, one out, no session), served by the indexer
 * beside the agent read API. It only reads: market numbers and unsigned transaction templates that say which
 * public accounts an instruction takes and what the kit must add on the trader's own machine. It takes no
 * secret, no witness, no proof, no signed transaction and no position address, and it never builds a call
 * about one position, so a payment here can never be tied to a position (spec rule: a position call never
 * carries x402).
 *
 * Free within the indexer's per-IP limit. Over it, a call can carry an x402 v2 payment in
 * `params._meta["x402/payment"]`; an unpaid call over the limit returns a tool error whose
 * `_meta["x402/payment-required"]` holds the quote, and a paid one returns `_meta["x402/payment-response"]`.
 */
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { AgentMarket, AgentMarketSource } from "./agent-api.js";
import type { PaidReads } from "./agent-paid.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const HOSTED_MCP_PATH = "/mcp";
export const HOSTED_MCP_PROTOCOL = "2025-06-18";
const MAX_ARG_BYTES = 2_048;

type Json = Record<string, any>;
export interface HostedRpc { jsonrpc: "2.0"; id?: number | string | null; method?: string; params?: Json; result?: any; error?: { code: number; message: string } }

/** Instructions a template is offered for, and the arguments the kit fills locally. Admin and keeper calls are left out. */
const TEMPLATES: Record<string, { local: string[]; note: string }> = {
  request_open: { local: ["owner (signer)", "account (new keypair or PDA)", "owner_usdc", "account_id", "commitment", "tier_index", "band_lo", "band_hi", "lo", "hi", "proof", "memo", "the market's price accounts, as remaining accounts"], note: "The proof and commitment are made on the trader's machine from the position's secret." },
  refresh: { local: ["owner (signer)", "account", "lo", "hi", "i_proof", "proof", "the market's price accounts, as remaining accounts"], note: "Move a range; prove on the trader's machine." },
  request_close: { local: ["owner (signer)", "account", "account_created_slot (the account's created_slot, as read)", "the market's price accounts, as remaining accounts"], note: "Ask for a close at the next fill. On a market priced by a launch's perps market, put the perps crank in front in the same transaction." },
  settle: { local: ["owner (signer)", "account", "dest", "p", "proof"], note: "Settle a filled close to a USDC account." },
  set_refresher: { local: ["owner (signer)", "account", "account_created_slot (the account's created_slot, as read)", "refresher_entry", "refresher"], note: "Name a refresher key, such as a watchtower's." },
};

export const HOSTED_TOOLS = [
  { name: "markets", description: "Every Ringside private-perps market: mark, band, funding, open interest bound and parameters.", inputSchema: { type: "object", properties: {} } },
  { name: "market", description: "One market by id.", inputSchema: { type: "object", properties: { id: { type: "integer", minimum: 0 } }, required: ["id"] } },
  {
    name: "tx_template",
    description: "An unsigned template for one instruction on one market: the program, the public accounts filled in, and what the kit must add on the trader's machine. Never takes a secret.",
    inputSchema: { type: "object", properties: { instruction: { type: "string", enum: Object.keys(TEMPLATES) }, marketId: { type: "integer", minimum: 0 } }, required: ["instruction", "marketId"] },
  },
];

/** Argument names that would mean a secret or a position-linked call; any of them refuses the call outright. */
const FORBIDDEN_ARG = /secret|seed|private|witness|proof|mnemonic|keypair|signature|signed|account|position|owner|salt|commitment/i;

export interface HostedMcpOptions {
  markets: AgentMarketSource;
  programId: string;
  cluster: string;
  /** The program IDL, for each template's account list. */
  idl?: { instructions: { name: string; accounts: { name: string }[]; args: { name: string }[] }[] };
  paidReads?: PaidReads;
}

export interface CallContext { overLimit: boolean; ip?: string }

const text = (v: unknown, isError = false, meta?: Json) => ({
  content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }],
  ...(isError ? { isError: true } : {}),
  ...(meta ? { _meta: meta } : {}),
});

export class HostedMcp {
  constructor(private o: HostedMcpOptions) {}

  /** Whether a call over the free limit can be paid for. */
  get takesPayment(): boolean { return !!this.o.paidReads; }

  private async market(id: unknown): Promise<AgentMarket> {
    const n = Number(id);
    if (!Number.isInteger(n) || n < 0) throw new Error("id must be a whole number.");
    const m = (await this.o.markets.markets()).find((x) => x.id === n);
    if (!m) throw new Error("No such market.");
    return m;
  }

  private template(name: unknown, m: AgentMarket) {
    if (typeof name !== "string" || !Object.hasOwn(TEMPLATES, name)) throw new Error(`instruction must be one of ${Object.keys(TEMPLATES).join(", ")}.`);
    const t = TEMPLATES[name];
    const ix = this.o.idl?.instructions.find((i) => i.name === name);
    const known: Record<string, string> = { market: m.address, token_program: TOKEN_PROGRAM_ID.toBase58(), system_program: "11111111111111111111111111111111" };
    return {
      cluster: this.o.cluster, programId: this.o.programId, instruction: name, marketId: m.id,
      accounts: ix ? ix.accounts.map((a) => ({ name: a.name, address: known[a.name] ?? null })) : null,
      args: ix ? ix.args.map((a) => a.name) : null,
      fillLocally: t.local, note: t.note,
    };
  }

  private async call(name: string, a: Json): Promise<unknown> {
    switch (name) {
      case "markets": return { markets: await this.o.markets.markets() };
      case "market": return this.market(a.id);
      case "tx_template": return this.template(a.instruction, await this.market(a.marketId));
      default: throw new Error(`Unknown tool: ${name}`);
    }
  }

  async handle(m: HostedRpc, ctx: CallContext): Promise<HostedRpc | null> {
    const id = m.id ?? null;
    if (m.id === undefined) return null;
    switch (m.method) {
      case "initialize":
        return { jsonrpc: "2.0", id, result: { protocolVersion: HOSTED_MCP_PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "ringside-read", version: "0.1.0" } } };
      case "ping": return { jsonrpc: "2.0", id, result: {} };
      case "tools/list": return { jsonrpc: "2.0", id, result: { tools: HOSTED_TOOLS } };
      case "tools/call": return { jsonrpc: "2.0", id, result: await this.toolCall(m.params ?? {}, ctx) };
      default: return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
    }
  }

  private async toolCall(p: Json, ctx: CallContext): Promise<unknown> {
    const name = String(p.name ?? "");
    const args = p.arguments ?? {};
    if (typeof args !== "object" || Array.isArray(args) || JSON.stringify(args).length > MAX_ARG_BYTES) return text("Arguments must be a small object.", true);
    const bad = Object.keys(args).find((k) => FORBIDDEN_ARG.test(k));
    if (bad) return text("This server takes no secrets and no position. Use the kit on your own machine for that.", true);
    if (!HOSTED_TOOLS.some((t) => t.name === name)) return text(`Unknown tool: ${name}`, true);
    const oneLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300);
    const paidPath = `${HOSTED_MCP_PATH}/${name}`;
    const payment = p._meta?.["x402/payment"];
    if (ctx.overLimit) {
      if (!this.o.paidReads) return text("Over the free limit. Retry later.", true);
      if (!payment) {
        const r = await this.o.paidReads.charge(paidPath, undefined);
        if (!r.ok) return text(r.body.message, true, r.status === 402 ? { "x402/payment-required": r.paymentRequired } : undefined);
      }
    }
    // Read first, charge second: a call that cannot be answered costs nothing.
    let answer: unknown;
    try {
      answer = await this.call(name, args);
    } catch (e) {
      return text(oneLine(e), true);
    }
    let meta: Json | undefined;
    if (ctx.overLimit) {
      const r = await this.o.paidReads!.charge(paidPath, payment, ctx.ip);
      if (!r.ok) return text(r.body.message, true, r.status === 402 ? { "x402/payment-required": r.paymentRequired } : undefined);
      meta = { "x402/payment-response": r.paymentResponse };
    }
    return text(answer, false, meta);
  }
}
