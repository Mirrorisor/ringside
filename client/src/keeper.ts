/**
 * Ringside keeper.
 *
 * Permissionless bot that keeps perp markets moving:
 *   - fills order requests once the 2-slot delay has passed (earns half the
 *     protocol fee share),
 *   - liquidates under-margined positions (earns 1% of notional, max $500),
 *   - cranks funding and the price band on every market about once a minute,
 *   - when a market's risk budget is spent, auto-deleverages its most
 *     profitable positions first,
 *   - keeps SOL/USD fresh from Pyth (posting its own verified update when the
 *     sponsored feed is stale),
 *   - graduates sold-out curves: migrate to a Raydium pool, then move the perp
 *     market to the pool's price,
 *   - forfeits the locked creator fees of curves that have not graduated 30 days
 *     after launch (FORFEIT_CRANK=0 turns this off).
 *   - crosses opening batches whose window is over and pushes their claims, a few
 *     to a transaction, in a loop of its own with capped sends, backoff and capped rent (see
 *     openingcrank.ts; OPENING_CRANK=0 turns this off).
 *
 * Liquidation and ADL eligibility is decided by the program, so the keeper
 * simulates each candidate and sends only what would succeed.
 *
 * Usage: RPC_URL=... KEEPER_KEY=<base58 64-byte secret> USDC_MINT=... node keeper.js
 * TEST_SOL_PRICE_USD=150 pushes a fixed price instead of Pyth (needs the price authority key).
 */
import {
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  AccountRole,
  type Address,
  type Base58EncodedBytes,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { createHash } from "node:crypto";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { PythPoster } from "./pyth.js";
import { Monitor, FILL_LAG_SLOTS, LOW_SOL_LAMPORTS, STALE_PRICE_S, clearGone, crankConditions, pruneCleared, recordAttempt, stuckTier0, tier0Conditions, type Condition, type Failures } from "./monitor.js";
import { assertNetworkMatches, networkFromEnv, programIdsFromEnv } from "./programids.js";
import { detectCluster } from "./cluster.js";
import { CREATOR_FEE_FORFEIT_SECONDS, LAUNCH_PROGRAM, type CurveState, decodeCurve, decodeFeeRecipient, CPMM_PROGRAM, canonicalPoolAddress, graduateMarketIx, launchPoolAddress, marketPoolAddress, migrateIx, priceAccounts, retireMarketIx } from "./graduation.js";
import { installLogRedaction } from "./logredact.js";
import { keeperSteps, perpsEnabled, type KeeperStep } from "./modes.js";
import { OPENING_DEPOSIT_LEN, OPENING_NONE, decodeOpening, decodeOpeningDeposit, sellsPaused } from "./opening.js";
import { OpeningCrank, type OpeningIO } from "./openingcrank.js";

export const PERPS_PROGRAM = address(programIdsFromEnv().perps);
export const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const FILL_DELAY_SLOTS = 2n;
const CRANK_EVERY_MS = 60_000;
const LIQ_SCAN_EVERY_MS = 15_000;
const PYTH_EVERY_MS = 30_000;
const GRADUATION_SCAN_EVERY_MS = 20_000;
/** Opening batches: how often the keeper looks for windows to cross and claims to push. */
const OPENING_SCAN_EVERY_MS = 10_000;
/** Byte of `paused` in the launch program's Global account. */
const GLOBAL_PAUSED_OFFSET = 8 + 4 * 32 + 2 * 8 + 3 * 2;
const RETIRE_SCAN_EVERY_MS = 3_600_000;
const MONITOR_EVERY_MS = 30_000;
const COMPOUND_EVERY_MS = 3_600_000;
/**
 * The unrealised-profit checkpoint must be complete within UPNL_MAX_AGE_SLOTS (750 slots, about 5 minutes) for LP
 * deposits, withdrawal completions, treasury deposits and fee compounds to work. A sweep every two minutes (300
 * slots) stays well under half of that, leaving room for a failed pass or two.
 */
const CHECKPOINT_EVERY_MS = 120_000;
/** Markets per checkpoint transaction. Each is a full crank (curve decode, TWAP, funding): 8 stay far below the compute limit. */
export const CHECKPOINT_BATCH_MARKETS = 8;
/** Accounts a batch may add to the fixed ones (vault, program, payer): a Tier 0 market takes 2, a graduated one 6, so 24 keep the transaction under 1232 bytes. */
export const CHECKPOINT_BATCH_ACCOUNTS = 24;
/** Mirrors UPNL_MAX_AGE_SLOTS in programs/ringside_perps (one TWAP window). */
export const UPNL_MAX_AGE_SLOTS = 750n;
/** The keeper treats the checkpoint as expired this many slots early (confirmation lag). */
const CHECKPOINT_MARGIN_SLOTS = 50n;
const CHECKPOINT_COMPUTE_UNITS = 1_400_000;
const FORFEIT_EVERY_MS = Number(process.env.FORFEIT_EVERY_MS ?? 600_000);
/** The keeper uses its own clock, so it waits this long past the 30 days to never send before the chain agrees. */
export const FORFEIT_SAFETY_MARGIN_S = 60n;
/** Compound protocol fees once at least this much (USDC, 6 dp) has accrued. */
const COMPOUND_MIN = BigInt(process.env.COMPOUND_MIN_USDC_E6 ?? "1000000");
/** After a fill fails for a reason other than timing, leave that order alone this long. */
const FAILED_ORDER_BACKOFF_MS = 60_000;

// ---------------------------------------------------------------------------
// Anchor encoding
// ---------------------------------------------------------------------------

const disc = (ns: "global" | "account", name: string) =>
  new Uint8Array(createHash("sha256").update(`${ns}:${name}`).digest().subarray(0, 8));

const IX = {
  executeOrder: disc("global", "execute_order"),
  liquidate: disc("global", "liquidate"),
  autoDeleverage: disc("global", "auto_deleverage"),
  crankFunding: disc("global", "crank_funding"),
  setSolPrice: disc("global", "set_sol_price"),
  compoundProtocolFees: disc("global", "compound_protocol_fees"),
  checkpointUpnl: disc("global", "checkpoint_upnl"),
  forfeitCreatorFees: disc("global", "forfeit_creator_fees"), // same name and 8 bytes in both programs
};
const ACC = {
  order: disc("account", "OrderRequest"),
  position: disc("account", "Position"),
  market: disc("account", "Market"),
};

class Reader {
  private o = 8; // skip discriminator
  constructor(private d: Uint8Array) {}
  private view = () => new DataView(this.d.buffer, this.d.byteOffset, this.d.byteLength);
  pubkey(): Address {
    const a = getAddressDecoder().decode(this.d.subarray(this.o, this.o + 32));
    this.o += 32;
    return a;
  }
  u8() { return this.d[this.o++]; }
  bool() { return this.u8() !== 0; }
  u64() { const v = this.view().getBigUint64(this.o, true); this.o += 8; return v; }
  i64() { const v = this.view().getBigInt64(this.o, true); this.o += 8; return v; }
  /** Reads a u64, or 0 when the account is too short to hold it (not yet resized). */
  u64OrZero() { return this.o + 8 <= this.d.byteLength ? this.u64() : 0n; }
  /** A pubkey, or null when the account is too short to hold it or it is all zeros. */
  pubkeyOrNull(): Address | null {
    if (this.o + 32 > this.d.byteLength) return null;
    const b = this.d.subarray(this.o, this.o + 32);
    const a = this.pubkey();
    return b.every((x) => x === 0) ? null : a;
  }
  u128() { const lo = this.u64(); const hi = this.u64(); return (hi << 64n) | lo; }
  i128() { const lo = this.u64(); const hi = this.i64(); return (hi << 64n) + lo; }
}

export interface OrderRequest { key: Address; owner: Address; market: Address; side: number; kind: number; requestSlot: bigint; rentPayer: Address }
export interface Position { key: Address; owner: Address; market: Address; side: number; collateral: bigint; sizeUsd: bigint; entryQ64: bigint }
export interface Market { key: Address; mint: Address; curve: Address; tier: number; reduceOnly: boolean; adlMode: boolean; bandAnchorQ64: bigint; creatorFeesLocked: bigint;
  /** True while the market has open interest (oi_long + oi_short > 0): the checkpoint sweep must refresh such markets. */
  hasOi: boolean;
  /** The Raydium pool fixed at graduate_market; null when none is stored (Tier 0, graduated before the field, or not yet resized). */
  pool: Address | null }

export function decodeOrder(key: Address, d: Uint8Array): OrderRequest {
  const r = new Reader(d);
  const owner = r.pubkey(), market = r.pubkey(), side = r.u8(), kind = r.u8();
  r.u64(); r.u64(); r.u128();
  const requestSlot = r.u64();
  r.u8(); // bump
  return { key, owner, market, side, kind, requestSlot, rentPayer: r.pubkey() };
}

export function decodePosition(key: Address, d: Uint8Array): Position {
  const r = new Reader(d);
  const owner = r.pubkey(), market = r.pubkey(), side = r.u8(), collateral = r.u64(), sizeUsd = r.u64();
  return { key, owner, market, side, collateral, sizeUsd, entryQ64: r.u128() };
}

/**
 * The batches of `checkpoint_upnl`: every market with open interest, at most CHECKPOINT_BATCH_MARKETS per
 * transaction and CHECKPOINT_BATCH_ACCOUNTS accounts (a Tier 0 market is [market, curve], a graduated one adds its four
 * pool accounts). The program counts only markets with open interest, so the others are left out. Pure.
 */
export function checkpointBatches(markets: Iterable<Market>): Market[][] {
  const batches: Market[][] = [];
  let cur: Market[] = [], used = 0;
  for (const m of [...markets].filter((x) => x.hasOi)) {
    const n = m.tier === 0 ? 2 : 6;
    if (cur.length >= CHECKPOINT_BATCH_MARKETS || used + n > CHECKPOINT_BATCH_ACCOUNTS) { batches.push(cur); cur = []; used = 0; }
    cur.push(m);
    used += n;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

export function decodeMarket(key: Address, d: Uint8Array): Market {
  const r = new Reader(d);
  const mint = r.pubkey(), curve = r.pubkey();
  r.pubkey(); // creator
  const tier = r.u8();
  r.u64(); const oiLong = r.u64(), oiShort = r.u64(); r.u64(); // created_slot, oi_long, oi_short, oi_cap_override
  r.i128(); r.i64(); // funding_index, last_funding_ts
  const bandAnchorQ64 = r.u128();
  r.u64(); r.i128(); r.u64(); r.u64(); // band_anchor_slot, trader_net_pnl, insurance, creator_fees
  const reduceOnly = r.bool(), adlMode = r.bool();
  r.u8(); // bump
  const creatorFeesLocked = r.u64OrZero();
  return { key, mint, curve, tier, reduceOnly, adlMode, bandAnchorQ64, creatorFeesLocked, hasOi: oiLong + oiShort > 0n, pool: r.pubkeyOrNull() };
}

/**
 * Which curves and markets may have their locked creator fees forfeited at `nowSec` (unix seconds).
 * A curve qualifies when it has not graduated, is at least 30 days old (plus a safety margin) and holds
 * locked fees. A market qualifies when its own curve is past that time and not complete, and the market
 * holds locked fees. Pure: no RPC.
 */
export function forfeitTargets(curves: CurveState[], markets: Market[], nowSec: bigint): { curves: CurveState[]; markets: Market[] } {
  const due = (c: CurveState) => !c.complete && nowSec >= c.createdTs + CREATOR_FEE_FORFEIT_SECONDS + FORFEIT_SAFETY_MARGIN_S;
  const dueCurves = new Map(curves.filter(due).map((c) => [c.key as string, c]));
  return {
    curves: [...dueCurves.values()].filter((c) => c.creatorFeesLocked > 0n),
    markets: markets.filter((m) => m.creatorFeesLocked > 0n && dueCurves.has(m.curve)),
  };
}

// ---------------------------------------------------------------------------
// Keeper
// ---------------------------------------------------------------------------

type Rpc = ReturnType<typeof createSolanaRpc>;

export class Keeper {
  /** Steps this keeper runs; main() narrows it (launchpad-only: migrate, creator-fee forfeit, their alerts). */
  steps: Set<KeeperStep> = keeperSteps({ perps: true, compoundEnv: process.env.COMPOUND_PROTOCOL_FEES, forfeitEnv: process.env.FORFEIT_CRANK });
  private vault!: Address;
  private vaultUsdc!: Address;
  private keeperUsdc!: Address;
  private markets = new Map<string, Market>();
  private inflight = new Set<string>();
  private backoffUntil = new Map<string, number>();
  private lastCrank = 0;
  private lastLiqScan = 0;
  private lastPrice = 0;
  private lastGradScan = 0;
  private lastRetireScan = 0;
  private lastMonitor = 0;
  private lastCompound = 0;
  private lastCheckpoint = 0;
  private lastForfeit = 0;
  private warnedNoTreasury = false;
  /** Consecutive send failures per "forfeit:<account>", "migrate:<mint>", "graduate:<market>"; see monitor.ts. */
  private crankFailures: Failures = new Map();
  /** Curve key -> when this keeper first saw it migrated (ms); drives the "market still tier 0" alert. */
  private migratedAt = new Map<string, number>();
  private migratedCurves = new Set<string>();
  monitor = new Monitor(process.env.ALERT_WEBHOOK_URL);
  /** Markets deliberately limited by the admin (e.g. the protocol's own token): no reduce-only alerts. */
  private quietMarkets = new Set((process.env.MONITOR_IGNORE_MARKETS ?? "").split(",").filter(Boolean));
  private relayerAddress = process.env.RELAYER_ADDRESS ? address(process.env.RELAYER_ADDRESS) : null;
  private retired = new Set<string>();
  private lastPythSource = "";
  /** Pyth poster; null when a fixed test price is used. */
  pyth: PythPoster | null = null;
  /** Devnet only: a fixed SOL/USD (6 dp) the keeper pushes every minute as the price authority. */
  testSolPriceE6: bigint | null = null;
  private send: ReturnType<typeof sendAndConfirmTransactionFactory>;

  constructor(private rpc: Rpc, rpcWs: ReturnType<typeof createSolanaRpcSubscriptions>, private signer: KeyPairSigner, private usdcMint: Address) {
    this.send = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions: rpcWs } as Parameters<typeof sendAndConfirmTransactionFactory>[0]);
  }

  async init() {
    if (!this.steps.has("perpsAlerts")) return; // launchpad-only: no perps PDAs, no USDC account
    const enc = new TextEncoder();
    [this.vault] = await getProgramDerivedAddress({ programAddress: PERPS_PROGRAM, seeds: [enc.encode("vault")] });
    [this.vaultUsdc] = await getProgramDerivedAddress({ programAddress: PERPS_PROGRAM, seeds: [enc.encode("vault_usdc")] });
    this.keeperUsdc = await ata(this.signer.address, this.usdcMint);
  }

  private async accounts(discriminator: Uint8Array) {
    const res = await this.rpc
      .getProgramAccounts(PERPS_PROGRAM, {
        encoding: "base64",
        filters: [{ memcmp: { offset: 0n, bytes: base58(discriminator), encoding: "base58" } }],
      })
      .send();
    return (res as unknown as { pubkey: Address; account: { data: [string, string] } }[]).map((a) => ({
      key: a.pubkey,
      data: new Uint8Array(Buffer.from(a.account.data[0], "base64")),
    }));
  }

  private async refreshMarkets() {
    for (const a of await this.accounts(ACC.market)) this.markets.set(a.key, decodeMarket(a.key, a.data));
  }

  /** One pass of the main loop. */
  async tick() {
    const on = (k: KeeperStep) => this.steps.has(k);
    if (this.pyth && on("pyth") && Date.now() - this.lastPrice > PYTH_EVERY_MS) {
      this.lastPrice = Date.now();
      await this.guard("pyth", async () => {
        const src = await this.pyth!.refresh();
        if (src !== this.lastPythSource) console.log(`[keeper] SOL/USD source: ${src === "posted" ? "own verified Pyth update (Hermes)" : src === "sponsored" ? "Pyth sponsored feed" : "devnet fallback: last sponsored Pyth price, pushed by the price authority"}`);
        this.lastPythSource = src;
      });
    } else if (on("pyth") && this.testSolPriceE6 !== null && Date.now() - this.lastPrice > 60_000) {
      this.lastPrice = Date.now();
      const data = new Uint8Array(16);
      data.set(IX.setSolPrice, 0);
      new DataView(data.buffer).setBigUint64(8, this.testSolPriceE6, true);
      await this.guard("price", () =>
        this.sendIx({ programAddress: PERPS_PROGRAM, accounts: [signer(this.signer.address), w(this.vault)], data }),
      );
    }
    const slot = await this.rpc.getSlot({ commitment: "confirmed" }).send();
    if (on("perpsAlerts") && (this.markets.size === 0 || Date.now() - this.lastCrank > CRANK_EVERY_MS)) await this.refreshMarkets();

    // 1. Fill orders whose delay has passed.
    const orders = on("orders") ? (await this.accounts(ACC.order)).map((a) => decodeOrder(a.key, a.data)) : [];
    if (Date.now() - this.lastMonitor > MONITOR_EVERY_MS) {
      this.lastMonitor = Date.now();
      await this.checkHealth(slot, orders).catch((e) => console.warn(`[keeper] monitor: ${(e as Error).message}`));
    }
    if (on("compound") && Date.now() - this.lastCompound > COMPOUND_EVERY_MS) {
      this.lastCompound = Date.now();
      await this.guard("compound", () => this.compoundFees());
    }
    await Promise.all(
      orders
        .filter((o) => slot >= o.requestSlot + FILL_DELAY_SLOTS && !this.inflight.has(o.key) && (this.backoffUntil.get(o.key) ?? 0) < Date.now())
        .map((o) => this.guard(o.key, () => this.executeOrder(o))),
    );

    // 2. Liquidations and ADL.
    if (on("liquidate") && Date.now() - this.lastLiqScan > LIQ_SCAN_EVERY_MS) {
      this.lastLiqScan = Date.now();
      const positions = (await this.accounts(ACC.position))
        .map((a) => decodePosition(a.key, a.data))
        .filter((p) => p.sizeUsd > 0n);
      // One position that can't be liquidated (or an RPC error on it) never stops the scan. The program
      // ignores the owner's USDC account here (RT-02), so a trader who closes it can't block their liquidation.
      for (const p of positions) {
        const m = this.markets.get(p.market);
        if (!m) continue;
        try {
          const ix = await this.positionIx(IX.liquidate, p, m);
          const sim = await this.simulate(ix);
          if (sim.ok) await this.guard(p.key, () => this.sendIx(ix));
          else if (!/Healthy/.test(sim.reason)) console.warn(`[keeper] liquidate ${p.key}: simulation failed — ${sim.reason}`);
        } catch (e) {
          console.warn(`[keeper] liquidate ${p.key}: ${(e as Error).message}`);
        }
      }
      // ADL: highest profit ratio (PnL / collateral) first, by an estimate at the band
      // anchor, the order the program checks. The program re-checks profitability at
      // the real mark; it can't list positions itself, so the keeper passes the next
      // ones as evidence it picked the top (ADL_EVIDENCE of them), and retries
      // without them if the estimate and the real mark disagree on the order.
      // A market not yet in ADL is probed too (at most every ADL_PROBE_EVERY_MS): the program puts it
      // into ADL itself when its open winners' profit outgrew the LP capital (F1 solvency guard), which
      // no fill may be around to notice. The first simulation failing (NotAdl) ends the probe.
      for (const m of on("adl") ? [...this.markets.values()].filter((x) => x.adlMode || this.adlProbeDue(x.key)) : []) {
        const ranked = rankForAdl(positions.filter((p) => p.market === m.key), m.bandAnchorQ64);
        await forEachAdlTarget(ranked, async (p, i) => {
          // Up to ADL_FULL_ORDER_MAX open positions the program wants EVERY other open position as proof of
          // the ranking (AdlIncomplete otherwise); above that it accepts the next ADL_EVIDENCE.
          const rest = ranked.slice(i + 1);
          const evidence = (ranked.length - i <= ADL_FULL_ORDER_MAX ? rest : rest.slice(0, ADL_EVIDENCE)).map((x) => ro(x.key));
          try {
            let ix = await this.positionIx(IX.autoDeleverage, p, m);
            const withEvidence = { ...ix, accounts: [...(ix.accounts ?? []), ...evidence] };
            if (evidence.length && (await this.wouldSucceed(withEvidence))) ix = withEvidence;
            else {
              const sim = await this.simulate(ix);
              if (!sim.ok) {
                // The market left ADL: nobody else in it is deleveraged. Any other failure is this
                // position's alone (RT-02: one position used to stop ADL for the whole market).
                if (adlStops(sim.reason)) return "stop";
                console.warn(`[keeper] adl ${p.key}: simulation failed, trying the next position — ${sim.reason}`);
                return "skip";
              }
            }
            await this.guard(p.key, () => this.sendIx(ix));
            return "done";
          } catch (e) {
            console.warn(`[keeper] adl ${p.key}: ${(e as Error).message}`);
            return "skip";
          }
        });
      }
    }

    // 3. Graduation: sold-out curves migrate to Raydium, then their markets move to the pool price.
    if (Date.now() - this.lastGradScan > GRADUATION_SCAN_EVERY_MS) {
      this.lastGradScan = Date.now();
      await this.graduate();
    }

    // 3b. Forfeit the locked creator fees of curves that never graduated (30 days; the program decides).
    if ((on("forfeitCurves") || on("forfeitMarkets")) && Date.now() - this.lastForfeit > FORFEIT_EVERY_MS) {
      this.lastForfeit = Date.now();
      await this.forfeit();
    }

    // 4. Retire dead launches so their Tier 0 slots free up (hourly; the program decides).
    if (on("retire") && Date.now() - this.lastRetireScan > RETIRE_SCAN_EVERY_MS) {
      this.lastRetireScan = Date.now();
      for (const m of [...this.markets.values()].filter((x) => x.tier === 0 && !x.reduceOnly && !this.retired.has(x.key))) {
        const ix = await retireMarketIx(this.signer.address, m.key, m.curve);
        if (await this.wouldSucceed(ix)) {
          await this.guard(`retire:${m.key}`, async () => {
            await this.sendIx(ix);
            this.retired.add(m.key);
            console.log(`[keeper] retired idle market ${m.key}`);
          });
        }
      }
    }

    // 5. Funding and band crank.
    if (on("funding") && Date.now() - this.lastCrank > CRANK_EVERY_MS) {
      this.lastCrank = Date.now();
      for (const m of this.markets.values()) {
        await this.guard(`crank:${m.key}`, async () =>
          this.sendIx({
            programAddress: PERPS_PROGRAM,
            accounts: [w(this.vault), w(m.key), ro(m.curve), ...(await this.poolTail(m))], // vault is writable: the crank refreshes its unrealised-profit total
            data: IX.crankFunding,
          }),
        );
      }
    }

    // 6. Unrealised-profit checkpoint, so LPs can deposit and withdraw without naming any market.
    if (on("funding") && Date.now() - this.lastCheckpoint > CHECKPOINT_EVERY_MS) {
      this.lastCheckpoint = Date.now();
      await this.guard("checkpoint", async () => { await this.checkpointSweep(); });
    }
  }

  /** Whether the vault's checkpoint is within the program's window; `complete` also wants it to be the newest sweep's. */
  private async checkpointFresh(complete = false): Promise<boolean> {
    const v = await this.readVault();
    const slot = await this.rpc.getSlot({ commitment: "confirmed" }).send();
    return v.upnlCheckedSlot > 0n && slot - v.upnlCheckedSlot <= UPNL_MAX_AGE_SLOTS - CHECKPOINT_MARGIN_SLOTS && (!complete || v.upnlCheckedSlot === v.checkpointEpoch);
  }

  /**
   * One checkpoint sweep: `checkpoint_upnl` over every market with open interest in batches that fit a transaction,
   * the first with start = true. A market that gained open interest while the sweep ran leaves it incomplete (the
   * program never marks the checkpoint fresh then), so the markets are re-read and swept once more, continuing the
   * same sweep. Returns whether the vault's checkpoint is complete.
   */
  private async checkpointSweep(): Promise<boolean> {
    for (let pass = 0; pass < 2; pass++) {
      await this.refreshMarkets();
      const batches = checkpointBatches(this.markets.values());
      for (const [i, batch] of batches.entries()) {
        const data = new Uint8Array(9);
        data.set(IX.checkpointUpnl, 0);
        data[8] = pass === 0 && i === 0 ? 1 : 0; // start
        const accounts: NonNullable<Instruction["accounts"]>[number][] = [w(this.vault)];
        for (const m of batch) accounts.push(w(m.key), ro(m.curve), ...(await this.poolTail(m)));
        await this.sendIx({ programAddress: PERPS_PROGRAM, accounts, data }, CHECKPOINT_COMPUTE_UNITS);
      }
      if (await this.checkpointFresh(true)) return true;
    }
    console.warn("[keeper] checkpoint sweep did not complete (markets changed during it); the next pass retries");
    return false;
  }

  private async executeOrder(o: OrderRequest) {
    const m = this.markets.get(o.market) ?? (await this.refreshMarkets(), this.markets.get(o.market));
    if (!m) return;
    const [position] = await getProgramDerivedAddress({
      programAddress: PERPS_PROGRAM,
      seeds: [new TextEncoder().encode("position"), addr(o.owner), addr(o.market), new Uint8Array([o.side])],
    });
    await this.sendIx({
      programAddress: PERPS_PROGRAM,
      accounts: [
        signer(this.signer.address), w(this.vault), w(this.vaultUsdc), w(m.key), ro(m.curve),
        w(o.rentPayer), w(o.key), w(position), w(await ata(o.owner, this.usdcMint)), w(this.keeperUsdc), ro(TOKEN_PROGRAM),
        ...(await this.poolTail(m)),
      ],
      data: IX.executeOrder,
    });
  }

  private async positionIx(data: Uint8Array, p: Position, m: Market): Promise<Instruction> {
    return {
      programAddress: PERPS_PROGRAM,
      accounts: [
        signer(this.signer.address), w(this.vault), w(this.vaultUsdc), w(m.key), ro(m.curve),
        w(p.key), w(await ata(p.owner, this.usdcMint)), w(this.keeperUsdc), ro(TOKEN_PROGRAM),
        ...(await this.poolTail(m)),
      ],
      data,
    };
  }

  private lastAdlProbe = new Map<Address, number>();
  /** True (and restarts the clock) when market `key`, not in ADL, is due an ADL probe. */
  private adlProbeDue(key: Address): boolean {
    const now = Date.now();
    if (now - (this.lastAdlProbe.get(key) ?? 0) < ADL_PROBE_EVERY_MS) return false;
    this.lastAdlProbe.set(key, now);
    return true;
  }

  /** Vault fields the keeper watches: authority, protocol fees, SOL price and its time. */
  private async readVault() {
    const acc = await this.rpc.getAccountInfo(this.vault, { encoding: "base64" }).send();
    const d = new Uint8Array(Buffer.from(acc.value!.data[0], "base64"));
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    // disc 8 | authority 32 | price_authority 32 | usdc_mint 32 | total_shares | trader_collateral | reserved | protocol_fees | sol_usd_e6 | sol_usd_ts
    return {
      authority: getAddressDecoder().decode(d.subarray(8, 40)),
      protocolFees: v.getBigUint64(128, true),
      solUsdTs: Number(v.getBigInt64(144, true)),
      /** checkpoint_epoch_slot (178) and upnl_checked_slot (190); both 0 on a vault not yet resized (resize-accounts.ts). */
      checkpointEpoch: d.byteLength >= 198 ? v.getBigUint64(178, true) : 0n,
      upnlCheckedSlot: d.byteLength >= 198 ? v.getBigUint64(190, true) : 0n,
    };
  }

  /** Permissionless: protocol fees become treasury-owned vault liquidity. */
  private async compoundFees() {
    const v = await this.readVault();
    if (v.protocolFees < COMPOUND_MIN) return;
    // The program prices the new shares off the unrealised-profit checkpoint: sweep first when it is stale.
    if (!(await this.checkpointFresh()) && !(await this.checkpointSweep())) return;
    // The treasury is named by the admin (set_treasury); until then there's nothing to compound into.
    const [config] = await getProgramDerivedAddress({ programAddress: PERPS_PROGRAM, seeds: [new TextEncoder().encode("treasury")] });
    const cfg = await this.rpc.getAccountInfo(config, { encoding: "base64" }).send();
    if (!cfg.value) {
      if (!this.warnedNoTreasury) console.warn("[keeper] no treasury set (treasury.ts set-treasury): protocol fees wait in the vault");
      this.warnedNoTreasury = true;
      return;
    }
    const treasury = getAddressDecoder().decode(new Uint8Array(Buffer.from(cfg.value.data[0], "base64")).subarray(8, 40));
    const [treasuryLp] = await getProgramDerivedAddress({ programAddress: PERPS_PROGRAM, seeds: [new TextEncoder().encode("lp"), addr(treasury)] });
    await this.sendIx({
      programAddress: PERPS_PROGRAM,
      accounts: [
        { address: this.signer.address, role: AccountRole.WRITABLE_SIGNER }, w(this.vault), ro(this.vaultUsdc), ro(config), w(treasuryLp),
        ro(address("11111111111111111111111111111111")),
      ],
      data: IX.compoundProtocolFees,
    });
    console.log(`[keeper] compounded ${Number(v.protocolFees) / 1e6} USDC of protocol fees into the vault (treasury-owned)`);
  }

  private async checkHealth(slot: bigint, orders: OrderRequest[]) {
    const perps = this.steps.has("perpsAlerts");
    const v = perps ? await this.readVault() : null;
    const priceAge = v ? Math.floor(Date.now() / 1000) - v.solUsdTs : 0;
    const lagging = orders.filter((o) => slot > o.requestSlot + FILL_DELAY_SLOTS + FILL_LAG_SLOTS);
    const balance = async (a: Address) => (await this.rpc.getBalance(a, { commitment: "confirmed" }).send()).value;
    const keeperSol = await balance(this.signer.address);
    const conditions: Condition[] = [
      ...(perps ? [
      { key: "price", active: priceAge > STALE_PRICE_S, message: `SOL/USD in the vault is ${priceAge}s old (limit ${STALE_PRICE_S}s): new positions are blocked` },
      { key: "fills", active: lagging.length > 0, message: `${lagging.length} order(s) unfilled ${FILL_LAG_SLOTS}+ slots past their delay` },
      ] : []),
      { key: "keeper-sol", active: keeperSol < LOW_SOL_LAMPORTS, message: `keeper ${this.signer.address} has ${Number(keeperSol) / 1e9} SOL` },
      { key: "loop", active: this.monitor.failures >= 5, message: `keeper loop failing: ${this.monitor.lastTickError}` },
    ];
    if (this.relayerAddress) {
      const r = await balance(this.relayerAddress);
      conditions.push({ key: "relayer-sol", active: r < LOW_SOL_LAMPORTS, message: `relayer ${this.relayerAddress} has ${Number(r) / 1e9} SOL` });
    }
    for (const m of perps ? this.markets.values() : []) {
      const quiet = this.quietMarkets.has(m.key) || this.retired.has(m.key);
      conditions.push({ key: `adl:${m.key}`, active: m.adlMode, message: `market ${m.key} spent its risk budget: reduce-only with ADL` });
      conditions.push({ key: `ro:${m.key}`, active: m.reduceOnly && !m.adlMode && !quiet, message: `market ${m.key} is reduce-only` });
    }
    const now = Date.now();
    if (perps) conditions.push(...tier0Conditions(stuckTier0([...this.markets.values()], this.migratedCurves, this.migratedAt, now), now));
    conditions.push(...crankConditions(this.crankFailures));
    await this.monitor.update(conditions);
    pruneCleared(this.crankFailures);
  }

  /** Runs fn under guard() and counts consecutive failures per key for the alerts (a success resets the count). */
  private tracked(key: string, fn: () => Promise<void>) {
    return this.guard(key, async () => {
      try {
        await fn();
        recordAttempt(this.crankFailures, key, true);
      } catch (e) {
        recordAttempt(this.crankFailures, key, false, (e as Error).message.slice(0, 200));
        throw e;
      }
    });
  }

  /** Graduated markets price from their Raydium pool, passed as remaining accounts. */
  private async poolTail(m: Market) {
    return m.tier >= 1 ? priceAccounts(m.mint, await marketPoolAddress(m.mint, m.pool)) : [];
  }

  private async launchCurves(): Promise<CurveState[]> {
    const curves = await this.rpc
      .getProgramAccounts(LAUNCH_PROGRAM, {
        encoding: "base64",
        filters: [{ memcmp: { offset: 0n, bytes: base58(disc("account", "Curve")), encoding: "base58" } }],
      })
      .send();
    return (curves as unknown as { pubkey: Address; account: { data: [string, string] } }[]).map((a) =>
      decodeCurve(a.pubkey, new Uint8Array(Buffer.from(a.account.data[0], "base64"))),
    );
  }

  /** Permissionless: curves still open 30 days after launch lose their locked creator fees (launch: to the fee recipient; perps: to protocol fees). */
  private async forfeit() {
    // Keeper's clock, with a margin in forfeitTargets so it never sends early.
    const now = BigInt(Math.floor(Date.now() / 1000));
    const curves = await this.launchCurves();
    if (this.steps.has("forfeitMarkets")) await this.refreshMarkets();
    const targets = forfeitTargets(curves, this.steps.has("forfeitMarkets") ? [...this.markets.values()] : [], now);
    clearGone(this.crankFailures, "forfeit:", new Set([...targets.curves, ...targets.markets].map((t) => t.key as string)));
    if (targets.curves.length === 0 && targets.markets.length === 0) return;
    const [global] = await getProgramDerivedAddress({ programAddress: LAUNCH_PROGRAM, seeds: [new TextEncoder().encode("global")] });
    for (const c of targets.curves) {
      await this.tracked(`forfeit:${c.key}`, async () => {
        const g = await this.rpc.getAccountInfo(global, { encoding: "base64" }).send();
        const feeRecipient = decodeFeeRecipient(new Uint8Array(Buffer.from(g.value!.data[0], "base64")));
        // launch ForfeitCreatorFees: global, curve (mut), fee_recipient (mut). No signer.
        await this.sendIx({ programAddress: LAUNCH_PROGRAM, accounts: [ro(global), w(c.key), w(feeRecipient)], data: IX.forfeitCreatorFees });
        console.log(`[keeper] forfeited ${c.creatorFeesLocked} lamports (creator fees) on ${c.mint}`);
      });
    }
    for (const m of targets.markets) {
      await this.tracked(`forfeit:${m.key}`, async () => {
        // perps ForfeitCreator: vault (mut), market (mut), curve. No signer.
        await this.sendIx({ programAddress: PERPS_PROGRAM, accounts: [w(this.vault), w(m.key), ro(m.curve)], data: IX.forfeitCreatorFees });
        console.log(`[keeper] forfeited ${Number(m.creatorFeesLocked) / 1e6} USDC (creator fees) on ${m.mint}`);
      });
    }
  }

  /** The permissionless opening-batch crank over this keeper's RPC and signer (see openingcrank.ts). */
  openingCrank() {
    return new OpeningCrank(this.openingIO(), this.signer.address);
  }

  /**
   * Runs `crank` in a loop of its own, a pass `everyMs` after the last one ended, so nothing it does
   * delays a tick. Returns the function that stops it.
   */
  startOpeningLoop(crank: OpeningCrank, everyMs = OPENING_SCAN_EVERY_MS): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
    const run = async () => {
      await crank.pass().catch((e) => console.warn(`[keeper] opening: ${(e as Error).message}`));
      if (!stopped) timer = setTimeout(run, everyMs);
    };
    void run();
    return () => { stopped = true; clearTimeout(timer); };
  }

  private openingIO(): OpeningIO {
    const raw = async (filters: object[]) =>
      (await this.rpc.getProgramAccounts(LAUNCH_PROGRAM, { encoding: "base64", filters } as never).send()) as unknown as { pubkey: Address; account: { data: [string, string] } }[];
    const data = (a: { account: { data: [string, string] } }) => new Uint8Array(Buffer.from(a.account.data[0], "base64"));
    return {
      scan: async () => ({
        curves: (await raw([{ memcmp: { offset: 0n, bytes: base58(disc("account", "Curve")), encoding: "base58" } }])).map((a) => decodeOpening(a.pubkey, data(a))),
        deposits: (await raw([
          { dataSize: BigInt(OPENING_DEPOSIT_LEN) },
          { memcmp: { offset: 0n, bytes: base58(disc("account", "OpeningDeposit")), encoding: "base58" } },
        ])).map((a) => decodeOpeningDeposit(a.pubkey, data(a))),
        slot: await this.rpc.getSlot({ commitment: "confirmed" }).send(),
      }),
      recipients: async () => {
        const [global] = await getProgramDerivedAddress({ programAddress: LAUNCH_PROGRAM, seeds: [new TextEncoder().encode("global")] });
        const g = await this.rpc.getAccountInfo(global, { encoding: "base64" }).send();
        const gd = new Uint8Array(Buffer.from(g.value!.data[0], "base64"));
        // Global: ..., three u16 fee rates, paused, bump.
        return { fee: decodeFeeRecipient(gd), insurance: getAddressDecoder().decode(gd.subarray(8 + 64, 8 + 96)), paused: gd[GLOBAL_PAUSED_OFFSET] !== 0 };
      },
      tokenOwners: async (accounts) => {
        const owners: (Address | null)[] = [];
        for (let i = 0; i < accounts.length; i += 100) {
          // A token account's owner field follows its mint.
          const { value } = await this.rpc.getMultipleAccounts(accounts.slice(i, i + 100), { encoding: "base64", dataSlice: { offset: 32, length: 32 } }).send();
          for (const a of value) {
            const d = a && a.owner === TOKEN_PROGRAM ? Buffer.from(a.data[0], "base64") : null;
            owners.push(d?.length === 32 ? getAddressDecoder().decode(d) : null);
          }
        }
        return owners;
      },
      send: (ixs, computeUnits) => this.sendIxs(ixs, computeUnits),
      planned: (work) => {
        clearGone(this.crankFailures, "cross:", new Set(work.cross.map((c) => c.mint as string)));
        clearGone(this.crankFailures, "devclaim:", new Set(work.devClaims.map((c) => c.mint as string)));
      },
      result: (key, ok, message) => recordAttempt(this.crankFailures, key, ok, message),
    };
  }

  private async graduate() {
    const decoded = await this.launchCurves();
    let due = decoded.filter((c) => c.complete && !c.migrated);
    // A curve that sold out during the sell pause after its cross migrates once the pause is over.
    if (due.some((c) => c.openingStatus !== OPENING_NONE)) {
      const slot = await this.rpc.getSlot({ commitment: "confirmed" }).send();
      due = due.filter((c) => !sellsPaused(c.openingStatus, c.openedSlot, slot));
    }
    for (const c of due) {
      await this.tracked(`migrate:${c.mint}`, async () => {
        const [global] = await getProgramDerivedAddress({ programAddress: LAUNCH_PROGRAM, seeds: [new TextEncoder().encode("global")] });
        const g = await this.rpc.getAccountInfo(global, { encoding: "base64" }).send();
        const feeRecipient = decodeFeeRecipient(new Uint8Array(Buffer.from(g.value!.data[0], "base64")));
        await this.sendIx(await migrateIx(this.signer.address, c.mint, feeRecipient), 400_000);
        console.log(`[keeper] ${c.mint} graduated to Raydium`);
        c.migrated = true;
      });
    }
    const migrated = new Set(decoded.filter((c) => c.migrated).map((c) => c.key as string));
    this.migratedCurves = migrated;
    clearGone(this.crankFailures, "graduate:", new Set([...this.markets.values()].filter((m) => m.tier === 0 && migrated.has(m.curve)).map((m) => m.key as string)));
    clearGone(this.crankFailures, "migrate:", new Set(decoded.filter((c) => c.complete && !c.migrated).map((c) => c.mint as string)));
    for (const m of this.steps.has("graduateMarket") ? this.markets.values() : []) {
      if (m.tier !== 0 || !migrated.has(m.curve)) continue;
      await this.tracked(`graduate:${m.key}`, async () => {
        // A curve that migrated before the launch program's pool PDA existed sits in Raydium's canonical pool.
        const launchPool = await this.rpc.getAccountInfo(await launchPoolAddress(m.mint), { encoding: "base64" }).send();
        const legacy = launchPool.value === null || launchPool.value.owner !== CPMM_PROGRAM;
        await this.sendIx(await graduateMarketIx(m.key, m.curve, m.mint, legacy));
        m.tier = 1;
        m.pool = legacy ? await canonicalPoolAddress(m.mint) : await launchPoolAddress(m.mint); // what graduate_market stored
        console.log(`[keeper] market ${m.key} now prices from its Raydium pool`);
      });
    }
  }

  private async build(ix: Instruction | Instruction[], computeUnits?: number) {
    const { value: blockhash } = await this.rpc.getLatestBlockhash().send();
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(this.signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions([...(computeUnits ? [computeUnitLimit(computeUnits)] : []), ...(Array.isArray(ix) ? ix : [ix])], m),
    );
    return signTransactionMessageWithSigners(msg);
  }

  private async wouldSucceed(ix: Instruction): Promise<boolean> {
    return (await this.simulate(ix)).ok;
  }

  /** Simulates `ix`; on failure `reason` is the program's error line from the logs (or the raw error). */
  private async simulate(ix: Instruction): Promise<{ ok: boolean; reason: string }> {
    const tx = await this.build(ix);
    const sim = await this.rpc
      .simulateTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", sigVerify: false })
      .send();
    if (sim.value.err === null) return { ok: true, reason: "" };
    return { ok: false, reason: simulationReason(sim.value.logs ?? [], sim.value.err) };
  }

  private async sendIxs(ixs: Instruction[], computeUnits?: number) {
    const tx = await this.build(ixs, computeUnits);
    await this.send(tx as Parameters<typeof this.send>[0], { commitment: "confirmed" });
  }

  private async sendIx(ix: Instruction, computeUnits?: number) {
    const tx = await this.build(ix, computeUnits);
    await this.send(tx as Parameters<typeof this.send>[0], { commitment: "confirmed" });
  }

  /** Runs `fn` once per key at a time; logs and swallows errors so one bad account can't stall the loop. */
  private async guard(key: string, fn: () => Promise<void>) {
    if (this.inflight.has(key)) return;
    this.inflight.add(key);
    try {
      await fn();
    } catch (e) {
      // Surface the program's own error from the simulation logs.
      const err = e as { message: string; context?: { logs?: string[] }; cause?: { context?: { logs?: string[] } } };
      const logs = err.context?.logs ?? err.cause?.context?.logs ?? [];
      const reason = logs.find((l) => l.includes("Error Code") || l.includes("Error Message")) ?? logs.slice(-2).join(" | ");
      console.warn(`[keeper] ${key}: ${err.message}${reason ? ` — ${reason}` : ""}`);
      // A program refusal (cap, leverage, reduce-only...) won't change in 2 seconds; don't hammer the RPC.
      if (/Error Code: (?!TooEarly)/.test(reason)) {
        this.backoffUntil.set(key, Date.now() + FAILED_ORDER_BACKOFF_MS);
        console.warn(`[keeper] ${key}: refused by the program; retrying in ${FAILED_ORDER_BACKOFF_MS / 1000}s`);
      }
    } finally {
      this.inflight.delete(key);
    }
  }
}

/** Quanto PnL estimate in USDC base units at a Q64 price. */
/** Profitable positions, highest unrealised profit ratio (PnL / collateral) first: the order the program's ADL check uses. */
/**
 * Walks the ADL ranking in order. A position that fails (`"skip"`, or a throw) never ends the pass: the next one
 * is tried. Only `"stop"` (the market left ADL mode) ends it. RT-02: the keeper used to `break` at the first
 * failure, so one trader who closed their USDC account stopped ADL for the whole market.
 */
export async function forEachAdlTarget<T>(ranked: readonly T[], attempt: (p: T, i: number) => Promise<"done" | "skip" | "stop">): Promise<void> {
  for (let i = 0; i < ranked.length; i++) {
    let r: "done" | "skip" | "stop";
    try {
      r = await attempt(ranked[i], i);
    } catch {
      r = "skip";
    }
    if (r === "stop") return;
  }
}

/** The program's error from simulation logs ("Error Code: X. Error Number: N. ..."), else the raw error. */
export function simulationReason(logs: readonly string[], err: unknown): string {
  const line = logs.find((l) => l.includes("Error Code")) ?? logs.find((l) => l.includes("Error Message"));
  if (line) return line;
  try {
    return JSON.stringify(err, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  } catch {
    return String(err);
  }
}

/**
 * Whether an ADL simulation failure ends ADL for the whole market (it left ADL mode: `NotAdl`), rather than
 * being about this one position (not profitable at the real mark, ranking evidence, a bad account...), in which
 * case the keeper moves on to the next position instead of stopping (RT-02).
 */
export function adlStops(reason: string): boolean {
  return /Error Code: NotAdl\b/.test(reason);
}

export function rankForAdl(positions: Position[], priceQ64: bigint): Position[] {
  return positions
    .map((p) => ({ p, ratio: (estPnl(p, priceQ64) * 1_000_000n) / (p.collateral > 0n ? p.collateral : 1n), pnl: estPnl(p, priceQ64) }))
    .filter((x) => x.pnl > 0n)
    .sort((a, b) => (b.ratio > a.ratio ? 1 : b.ratio < a.ratio ? -1 : 0))
    .map((x) => x.p);
}

/** How often a market not in ADL is probed with an ADL simulation (F1 solvency guard). */
export const ADL_PROBE_EVERY_MS = 60_000;
/** How many lower-ranked positions the keeper passes with an ADL call. */
const ADL_EVIDENCE = 8;
/** Mirrors ADL_FULL_ORDER_MAX in programs/ringside_perps: up to this many open positions ADL needs all the others. */
const ADL_FULL_ORDER_MAX = 20;

export function estPnl(p: Position, priceQ64: bigint): bigint {
  if (p.entryQ64 === 0n) return 0n;
  const change = ((priceQ64 - p.entryQ64) * p.sizeUsd) / p.entryQ64;
  return p.side === 0 ? change : -change;
}

const addr = (a: Address) => new Uint8Array(getAddressEncoder().encode(a));
/** Base58 for the 8-byte discriminator filter. */
const base58 = (b: Uint8Array): Base58EncodedBytes => {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + Buffer.from(b).toString("hex"));
  let s = "";
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const byte of b) { if (byte === 0) s = "1" + s; else break; }
  return s as Base58EncodedBytes;
};
const ro = (a: Address) => ({ address: a, role: AccountRole.READONLY });
const computeUnitLimit = (units: number): Instruction => {
  const data = new Uint8Array(5);
  data[0] = 2; // SetComputeUnitLimit
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: address("ComputeBudget111111111111111111111111111111"), accounts: [], data };
};
const w = (a: Address) => ({ address: a, role: AccountRole.WRITABLE });
const signer = (a: Address) => ({ address: a, role: AccountRole.READONLY_SIGNER });

export async function ata(owner: Address, mint: Address): Promise<Address> {
  const [a] = await getProgramDerivedAddress({ programAddress: ATA_PROGRAM, seeds: [addr(owner), addr(TOKEN_PROGRAM), addr(mint)] });
  return a;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  installLogRedaction();
  const rpcUrl = process.env.RPC_URL;
  const key = process.env.KEEPER_KEY;
  const keyFile = process.env.KEEPER_KEYPAIR;
  const usdc = process.env.USDC_MINT;
  const interval = Number(process.env.KEEPER_INTERVAL_MS ?? 400);
  const noPerps = !perpsEnabled(process.env.PERPS_ENABLED, null).enabled;
  if (!rpcUrl || (!key && !keyFile) || (!usdc && !noPerps)) {
    console.error("Set RPC_URL, USDC_MINT (not needed with PERPS_ENABLED=0) and KEEPER_KEY (base58) or KEEPER_KEYPAIR (Solana CLI JSON file)");
    process.exit(1);
  }
  const rpc = createSolanaRpc(rpcUrl);
  try { assertNetworkMatches(networkFromEnv(), await detectCluster(() => rpc.getGenesisHash().send()), "keeper"); } catch (e: any) { console.error(`[keeper] ${e.message}`); process.exit(1); }
  const ws = createSolanaRpcSubscriptions(rpcUrl.replace(/^http/, "ws"));
  const secret = keyFile
    ? Uint8Array.from(JSON.parse((await import("node:fs")).readFileSync(keyFile, "utf8")))
    : new Uint8Array(getBase58Encoder().encode(key!));
  const signerKp = await createKeyPairSignerFromBytes(secret);
  // PERPS_ENABLED=0, or no perps program account on this cluster (one getAccountInfo at startup): launchpad-only.
  // An RPC error here must not silently switch perps off, so only a confirmed null result counts as "missing".
  let perpsExists: boolean | null = null;
  if (!noPerps) {
    try { perpsExists = (await rpc.getAccountInfo(PERPS_PROGRAM, { encoding: "base64" }).send()).value !== null; } catch { perpsExists = null; }
  }
  const mode = perpsEnabled(process.env.PERPS_ENABLED, perpsExists);
  const keeper = new Keeper(rpc, ws, signerKp, address(usdc ?? "11111111111111111111111111111111"));
  keeper.steps = keeperSteps({ perps: mode.enabled, compoundEnv: process.env.COMPOUND_PROTOCOL_FEES, forfeitEnv: process.env.FORFEIT_CRANK, openingEnv: process.env.OPENING_CRANK });
  await keeper.init();
  if (!mode.enabled) {
    console.log(`[keeper] perps cranks are OFF (${mode.reason}): only migrate and the creator-fee forfeit crank run`);
  } else if (process.env.TEST_SOL_PRICE_USD) {
    keeper.testSolPriceE6 = BigInt(Math.round(Number(process.env.TEST_SOL_PRICE_USD) * 1e6));
    console.log(`[keeper] pushing a fixed SOL/USD of $${process.env.TEST_SOL_PRICE_USD} every minute`);
  } else {
    const [vault] = await getProgramDerivedAddress({ programAddress: PERPS_PROGRAM, seeds: [new TextEncoder().encode("vault")] });
    keeper.pyth = new PythPoster(new Connection(rpcUrl, "confirmed"), Keypair.fromSecretKey(secret), new PublicKey(PERPS_PROGRAM), new PublicKey(vault));
    console.log("[keeper] SOL/USD from Pyth");
  }
  console.log(`[keeper] running as ${signerKp.address}`);
  if (process.env.KEEPER_HEALTH_PORT) {
    keeper.monitor.serve(Number(process.env.KEEPER_HEALTH_PORT));
    console.log(`[keeper] health on :${process.env.KEEPER_HEALTH_PORT}/health`);
  }
  console.log(`[keeper] alerts ${process.env.ALERT_WEBHOOK_URL ? "to webhook" : "to this log only (set ALERT_WEBHOOK_URL)"}`);
  if (keeper.steps.has("opening")) keeper.startOpeningLoop(keeper.openingCrank());
  for (;;) {
    try {
      await keeper.tick();
      keeper.monitor.tickSucceeded();
    } catch (e) {
      keeper.monitor.tickFailed(e as Error);
      console.warn(`[keeper] tick failed: ${(e as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

if (process.argv[1]?.endsWith("keeper.js") || process.argv[1]?.endsWith("keeper.ts")) void main();
