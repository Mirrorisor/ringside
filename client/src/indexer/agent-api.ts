/**
 * The agent read API (agent access plan PR 3; docs/agents.md, section 8).
 *
 * Public market numbers from a ringside_zk_perps scan, for agents and the hosted read MCP: mark, band,
 * funding, open interest bound and open counts. Nothing here is about one position. Free within the
 * indexer's per-IP limit; above it, market calls can be paid per call (agent-paid.ts, agent access PR 5).
 */

import { pagePriceSource, pageMark } from "../zk/page/price.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const Q64 = 1n << 64n;
const big = (x: any) => BigInt(x.toString());
/** Q64.64 as a decimal string with 6 places, for readers that do not want fixed point. */
export function q64ToDecimal(v: bigint): string {
  const whole = v / Q64, frac = ((v % Q64) * 1_000_000n) / Q64;
  return `${whole}.${frac.toString().padStart(6, "0")}`;
}

export interface AgentMarket {
  id: number;
  address: string;
  /** `slot`: when the price was set (an on-chain mark) or read (a feed). `stale`: an on-chain mark older than the market allows. */
  mark: { q64: string; price: string; slot: number; stale?: true } | null;
  band: { bps: number; lo: string; hi: string } | null;
  funding: { index: string; ratePerHour: string; maxRatePerHour: string; lastTs: number };
  openInterest: { tiersLocked: string; maxNotionalBound: string };
  counts: { open: number; liable: number; minPrivatePositions: number };
  params: { tiers: string[]; openFee: string; closeFee: string; rangeWidthsBps: number[]; maxLev: number; maintBps: number; maxNotional: string; rangeLifetimeSecs: number; version: number };
}

/** The public summary of one market. `markQ64` is null when its price cannot be read now (Pyth stale or missing). */
export function summarizeMarket(address: string, raw: any, markQ64: bigint | null, markSlot = 0, stale = false): AgentMarket {
  const bandBps = Number(raw.bandBps);
  const band = markQ64 === null ? null : {
    bps: bandBps,
    lo: q64ToDecimal((markQ64 * BigInt(10_000 - bandBps)) / 10_000n),
    hi: q64ToDecimal((markQ64 * BigInt(10_000 + bandBps)) / 10_000n),
  };
  const tiersLocked = big(raw.liableTierTotal ?? 0);
  return {
    id: Number(raw.id), address,
    mark: markQ64 === null ? null : { q64: markQ64.toString(), price: q64ToDecimal(markQ64), slot: markSlot, ...(stale ? { stale: true as const } : {}) },
    band,
    funding: { index: big(raw.fundingIndex).toString(), ratePerHour: big(raw.ratePerHour).toString(), maxRatePerHour: big(raw.maxRatePerHour).toString(), lastTs: Number(raw.lastFundingTs) },
    openInterest: { tiersLocked: tiersLocked.toString(), maxNotionalBound: (tiersLocked * BigInt(raw.maxLev)).toString() },
    counts: { open: Number(raw.openAccounts), liable: Number(raw.liableAccounts ?? 0), minPrivatePositions: Number(raw.minPrivatePositions) },
    params: {
      tiers: raw.tiers.map((t: any) => big(t).toString()), openFee: big(raw.openFee).toString(), closeFee: big(raw.closeFee).toString(),
      rangeWidthsBps: [...raw.rangeWidthsBps].map(Number), maxLev: Number(raw.maxLev), maintBps: Number(raw.maintBps), maxNotional: big(raw.maxNotional).toString(),
      rangeLifetimeSecs: Number(raw.rangeLifetimeSecs), version: Number(raw.paramsVersion),
    },
  };
}

export interface AgentMarketSource { markets(): Promise<AgentMarket[]> }

export interface Mark { markQ64: bigint | null; slot: number; stale?: true }

/**
 * One market's price for the read API, read as the page reads it (`pageMark`). A market priced by a feed is read now. Any other
 * market's mark is the one on its account, so it carries the slot it was set at.
 */
export function agentMark(raw: any, feed: unknown, slot: number, nowSecs: number): Mark {
  const src = pagePriceSource(raw);
  const mk = pageMark(src, big(raw.markQ64), feed as never, nowSecs);
  const markQ64 = mk.ok ? mk.markQ64 : null;
  if (src.kind === "pyth") return { markQ64, slot };
  const setAt = Number(raw.markSlot);
  return { markQ64, slot: setAt, ...(slot - setAt > Number(raw.maxMarkAgeSlots) ? { stale: true as const } : {}) };
}

/**
 * Scans every market of the program, at most once per `ttlMs`. `mark` prices one market (for a Pyth market,
 * the page's own `pageMark` reading of its feed); it may return null.
 */
export function scanningSource(
  scan: () => Promise<{ address: string; raw: any }[]>,
  mark: (raw: any) => Promise<Mark>,
  ttlMs = 5_000, now: () => number = Date.now,
): AgentMarketSource {
  let at = -Infinity, last: Promise<AgentMarket[]> | null = null;
  return {
    markets() {
      if (last && now() - at < ttlMs) return last;
      at = now();
      last = (async () => {
        const all = await scan();
        const out = await Promise.all(all.map(async ({ address, raw }) => {
          const m = await mark(raw).catch(() => ({ markQ64: null, slot: 0 }));
          return summarizeMarket(address, raw, m.markQ64, m.slot, (m as Mark).stale);
        }));
        return out.sort((a, b) => a.id - b.id);
      })();
      // A failure is kept for the ttl too, so callers cannot make a failing source be read once each.
      last.catch(() => {});
      return last;
    },
  };
}

export const AGENT_PATHS = { markets: "/agent/markets", market: "/agent/markets/{id}", openapi: "/agent/openapi.json", llms: "/llms.txt" } as const;

export function openApi(baseUrl = ""): object {
  const marketSchema = { $ref: "#/components/schemas/Market" };
  return {
    openapi: "3.1.0",
    info: { title: "Ringside agent read API", version: "1", description: "Public market data for Ringside private perps. Read-only; no position data." },
    servers: baseUrl ? [{ url: baseUrl }] : [],
    paths: {
      [AGENT_PATHS.markets]: { get: { summary: "Every private perps market", responses: { "200": { description: "Markets", content: { "application/json": { schema: { type: "object", properties: { markets: { type: "array", items: marketSchema } } } } } }, "402": { description: "Over the free limit, where paid reads are on: x402 v2 quote in PAYMENT-REQUIRED" }, "429": { description: "Rate limited" } } } },
      [AGENT_PATHS.market]: { get: { summary: "One market", parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], responses: { "200": { description: "Market", content: { "application/json": { schema: marketSchema } } }, "404": { description: "No such market" } } } },
    },
    components: {
      schemas: {
        Market: {
          type: "object",
          description: "Prices are Q64.64 fixed point (q64) with a 6-place decimal copy. USDC amounts are base units (6 decimals).",
          properties: {
            id: { type: "integer" }, address: { type: "string" },
            mark: { type: ["object", "null"], properties: { q64: { type: "string" }, price: { type: "string" }, slot: { type: "integer", description: "When the price was set (on-chain mark) or read (feed)" }, stale: { type: "boolean", description: "Present and true when an on-chain mark is older than the market allows" } } },
            band: { type: ["object", "null"], properties: { bps: { type: "integer" }, lo: { type: "string" }, hi: { type: "string" } } },
            funding: { type: "object" }, openInterest: { type: "object" }, counts: { type: "object" }, params: { type: "object" },
          },
        },
      },
    },
  };
}

export function llmsTxt(baseUrl = "", paidPrice?: bigint): string {
  return [
    "# Ringside agent read API",
    "",
    "> Public market data for Ringside's private perpetuals on Solana. Read-only. No call here names or returns a position.",
    "",
    `- [Markets](${baseUrl}${AGENT_PATHS.markets}): every market with mark, price band, funding, open interest bound and open counts`,
    `- [One market](${baseUrl}/agent/markets/1): the same for one market id`,
    `- [OpenAPI](${baseUrl}${AGENT_PATHS.openapi}): the schema`,
    "",
    "Prices are Q64.64 fixed point with a decimal copy. USDC amounts are in base units (6 decimals).",
    paidPrice === undefined
      ? "Free within a per-IP limit; a 429 answer carries Retry-After."
      : `Free within a per-IP limit. Above it, market calls answer 402 with an x402 v2 quote (PAYMENT-REQUIRED): pay ${paidPrice} USDC base units per call in a PAYMENT-SIGNATURE header, or wait for Retry-After.`,
    "To trade, use the local agent kit, which proves and signs on your own machine.",
    "",
  ].join("\n");
}
