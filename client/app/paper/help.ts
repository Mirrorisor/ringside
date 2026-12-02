/**
 * Plain-language help for the paper app: the glossary behind every (i) tip, the 3-step onboarding, the "top markets" picker for the
 * first screen, and the paper-vs-devnet / risk wording. Pure data and functions with no imports and no DOM, so node tests can load
 * this file on its own (test/polish.test.mjs). The numbers here mirror src/perps/math.ts (tier table, BAND_BPS) and the test checks it.
 */

export type TermId =
  | "paper" | "tier" | "leverage" | "mark" | "spot" | "fill" | "twap" | "fee" | "slippage" | "liquidation" | "adl" | "graduation" | "vault";

export interface Term { id: TermId; title: string; body: string }

const T = (id: TermId, title: string, body: string): Term => ({ id, title, body });

/** Every term the UI explains. Keep each body short (one or two sentences a first-timer can follow). */
export const GLOSSARY: readonly Term[] = [
  T("paper", "Paper trading", "Simulated trades on real prices with fake USDC. No wallet transaction is sent, no real money is at stake, and nothing here can be withdrawn. The on-chain Ringside program is only being tested on devnet (test tokens with no value)."),
  T("tier", "Risk tier", "Each market gets a tier from how deep and proven it is. Tier 0 (brand-new launches) allows at most 2x leverage; Tier 1 up to 5x; Tier 2 up to 10x. Majors priced from Hyperliquid can go higher, up to 20x. Lower tiers also charge more in fees and liquidate sooner."),
  T("leverage", "Leverage", "Leverage multiplies your position size from your collateral: 100 USDC at 5x opens a 500 USDC position. Gains and losses are multiplied too, so a small move against you can wipe out the collateral. Start low."),
  T("mark", "Mark price", "The price the system uses to value your position and decide liquidations. It is smoothed (a 5-minute average, kept within ±15% of the live price) so a single spike cannot liquidate people unfairly."),
  T("spot", "Spot price", "The latest price traded in the market right now. It can jump around from second to second, which is why positions are valued at the smoothed mark price instead."),
  T("fill", "Fill price (worse-of)", "Your entry price is the worse of the mark and the spot price for you: higher for a long, lower for a short. That stops anyone from profiting off a stale price. The 'Est. entry' line shows the price you would get."),
  T("twap", "TWAP band (±15%)", "TWAP is a time-weighted average price over the last 5 minutes. The mark price is never allowed to move more than 15% away from it in one step, which limits manipulation of thin markets."),
  T("fee", "Open fee", "A one-off fee charged on the position size when you open it: 0.30% in Tier 0, 0.15% in Tier 1, 0.08% in Tier 2, 0.05% for Hyperliquid majors. It comes out of your collateral and goes to the vault."),
  T("slippage", "Slippage / price limit", "Slippage is how far the fill may move from the quoted price before your order is refused. Your limit (default 1%, max 5%) protects you: if the price is worse than that, nothing is taken. A Limit order instead waits until the price you chose is reached."),
  T("liquidation", "Liquidation", "If losses eat most of your collateral, the position is closed automatically at the liquidation price and the remaining collateral is lost. Higher leverage puts that price closer to your entry."),
  T("adl", "Auto-deleveraging (ADL)", "If a market's losses grow beyond what the vault can absorb, the most profitable positions on the winning side can be closed early, at the less favourable of mark and spot for them, to keep the vault solvent. It is rare, but it means a big win is not guaranteed to stay open."),
  T("graduation", "Bonding-curve graduation", "A new Ringside token is first sold along a bonding curve: the price rises as people buy. When the curve sells out, the token graduates to a Raydium pool, its market moves up to Tier 1, and prices come from that pool."),
  T("vault", "Vault and LP risk", "Vault depositors (LPs) are the counterparty to every trader. They earn fees and trader losses, but they pay out when traders win, so LPs can lose money, including a large part of a deposit. Withdrawals take 24 hours to request and you are paid the lower of the share value at request and at completion."),
];

const BY_ID = new Map<TermId, Term>(GLOSSARY.map((t) => [t.id, t]));
export const term = (id: TermId): Term => { const t = BY_ID.get(id); if (!t) throw new Error(`unknown glossary term: ${id}`); return t; };

/** The three onboarding steps, in order. */
export const ONBOARD_STEPS: readonly { title: string; body: string }[] = [
  { title: "Pick a market", body: "Tap any coin below to see its price and chart. Memecoins use real pool prices; majors use Hyperliquid's." },
  { title: "Choose size and leverage", body: "Enter how much paper USDC to put in and drag the leverage slider. Lower leverage is safer; the liquidation price updates as you move it." },
  { title: "Open, then manage", body: "Tap Long if you think the price rises, Short if it falls. Add a take profit or stop loss, and close any time. It is all simulated." },
];

/** localStorage key for "the visitor has seen the walkthrough"; versioned so a rewrite can show it again. */
export const ONBOARD_KEY = "ringside.paper.onboarded.v1";
export interface KV { getItem(k: string): string | null; setItem(k: string, v: string): void }
/** True once dismissed. Storage that throws (private mode, disabled) reads as "not dismissed", and a failed write is ignored. */
export function onboardingDismissed(store: KV | null | undefined): boolean {
  try { return store?.getItem(ONBOARD_KEY) === "1"; } catch { return false; }
}
export function dismissOnboarding(store: KV | null | undefined): void {
  try { store?.setItem(ONBOARD_KEY, "1"); } catch { /* remembered for this page view only */ }
}

type M = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const num = (v: unknown): number => (v === null || v === undefined || v === "" ? NaN : Number(v));
const hasPrice = (m: M): boolean => { try { return typeof m.markQ64 === "string" && BigInt(m.markQ64) > 0n; } catch { return false; } };
/** A market's "size" for ranking: 24h volume, else Hyperliquid open interest, else pool liquidity; 0 when nothing is known. */
export function marketWeight(m: M): number {
  const v = num(m.volume24hUsd), oi = num(m.hl?.openInterestUsd), liq = num(m.liquidityUsd);
  return Math.max(Number.isFinite(v) ? v : 0, 0) || (Number.isFinite(oi) ? Math.max(oi, 0) : 0) || (Number.isFinite(liq) ? Math.max(liq, 0) : 0);
}
/**
 * The few markets to feature on the first screen: tradable ones with a price, biggest first, and (when both kinds exist) at least
 * one major and one memecoin so the hero shows the range. Never returns more than `n`, never repeats a mint.
 */
export function pickFeatured(markets: readonly M[], n = 3): M[] {
  const ok = markets.filter((m) => m && typeof m.mint === "string" && m.tradable !== false && hasPrice(m));
  const sorted = [...ok].sort((a, b) => marketWeight(b) - marketWeight(a));
  const major = sorted.find((m) => m.hyperliquid === true), meme = sorted.find((m) => m.hyperliquid !== true);
  const out: M[] = [];
  const add = (m: M | undefined) => { if (m && out.length < n && !out.some((x) => x.mint === m.mint)) out.push(m); };
  if (n >= 2) { add(meme); add(major); }
  for (const m of sorted) add(m);
  return out.sort((a, b) => marketWeight(b) - marketWeight(a));
}

/** "Tier 0 · up to 2x" style summary line for a market card; falls back to the tier's own limit. */
export function leverageSummary(m: M, tierMax: (tier: number) => number): string {
  const lim = num(m.limits?.maxLeverage), tier = Number.isInteger(m.tier) ? Number(m.tier) : 0;
  const max = Number.isFinite(lim) && lim >= 1 ? lim : tierMax(tier);
  return `${m.hyperliquid === true ? "Major" : `Tier ${tier}`} · up to ${max}x`;
}

/** Network / money label shown near the header and in the footer: always says paper, never implies devnet or mainnet funds. */
export const NETWORK_LABEL = "Paper mode · simulated fills · no devnet or mainnet transactions";
export const PAPER_FOOTER = "Ringside paper trading uses simulated money on real prices. Nothing here is financial advice, and nothing here moves real funds. The on-chain Ringside program is only being tested on devnet.";
export const VAULT_RISK = "Risk: vault depositors can lose money. When traders win, the vault pays them, so your share can fall below what you put in. Paper vault balances are simulated, but a real vault would carry the same risk.";

/** Friendly text for the error shapes the app sees; never raw "TypeError: Failed to fetch". */
export function friendlyError(e: unknown): string {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  if (/failed to fetch|networkerror|load failed|network request failed/i.test(msg)) return "Can't reach the paper service. Check your connection and try again.";
  if (/timeout|timed out|aborted/i.test(msg)) return "That took too long. Try again in a moment.";
  return msg && !/^\w*Error:?\s*$/.test(msg) ? msg : "Something went wrong. Try again.";
}
