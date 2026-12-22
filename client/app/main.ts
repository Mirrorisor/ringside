import "./polyfills";
import { AnchorProvider, BN, Program, type Idl } from "@coral-xyz/anchor";
import {
  Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, VersionedTransaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction, createSyncNativeInstruction, createTransferInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { TransactionInstruction } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { mountSocial } from "./social/screens";
import type { Signer } from "./social/auth";
import { backendBase, devOverride, guardTx } from "./social/config";
import { createPaperUi } from "./paper/ui";
import { probePaper } from "./paper/api";
import launchIdl from "../../target/idl/ringside_launch.json";
import { feeView, type FeeInput } from "../src/creatorfees";
import { OPENING_CROSSED, OPENING_NO_LIMIT_STEP, OPENING_WINDOW, SELL_PAUSE_SLOTS } from "../src/openingquote";
import {
  SELL_PAUSE_NOTE, sellPauseText,
  LIMIT_OPTIONS, MIN_DEPOSIT_LAMPORTS, countdown, launchWindow, limitText, multipleText, openingPanel, openingWindows, priceText, solText, tokenText,
  type MyDeposit, type OpeningCurve, type OpeningPanel,
} from "../src/openingview";
import {
  DEFAULT_SLIPPAGE_BPS, GROSS_CAP_MULT, MAX_SLIPPAGE_BPS, acceptablePrice, buildClaimSettlementInstruction, buildOrderInstruction, decodeMarket, decodePosition, decodeVault, marketPda, netOfFees,
  oiCap, orderPda as perpsOrderPda, perpsCoders, poolFeeTotal, poolTwapObs, POOL_TWAP_SECONDS, positionPda as perpsPositionPda, slippageBpsFromPercent, tierParams, vaultPda,
  vaultUsdcPda,
} from "../src/perps/index";
import { programIds, withProgramAddress } from "../src/programids";

// ---------------------------------------------------------------------------
// Config. Devnet by default; ?network=mainnet (or VITE_NETWORK=mainnet at build
// time) switches Raydium, the explorer and the chain, turns the faucet and the
// browser signing key off, and needs ?rpc=… (or VITE_RPC) for a mainnet RPC.
// ---------------------------------------------------------------------------
const params = new URLSearchParams(location.search);
const env = (import.meta as unknown as { env: Record<string, string | undefined> }).env ?? {};
const NETWORK = (params.get("network") ?? env.VITE_NETWORK ?? "devnet") === "mainnet" ? "mainnet" : "devnet";
const MAINNET = NETWORK === "mainnet";
// Opening windows are devnet-only: on mainnet nothing about them shows and launches are sent without one.
const OPENING = openingWindows(NETWORK);
if (OPENING) document.querySelectorAll<HTMLElement>("[data-opening]").forEach((e) => (e.hidden = false));
// Launchpad-only release: ?perps=0 (or VITE_PERPS=0 at build time) hides every perps screen, makes "launch" a plain
// create_token, and never loads the perps IDL or derives a perps PDA. Spot, launch, creator SOL fees and social stay.
// A build with VITE_PERPS=0 is final (a link cannot turn perps back on, and the perps IDL is not even in the bundle);
// otherwise ?perps=0 turns it off per page load, like ?network=.
// @ts-ignore Vite replaces import.meta.env.VITE_PERPS at build time (kept literal so the perps chunk can be dropped)
const PERPS_BUILT = import.meta.env.VITE_PERPS !== "0";
const PERPS = PERPS_BUILT && (params.get("perps") ?? "1") !== "0";
if (!PERPS) document.documentElement.classList.add("no-perps");
const NET = MAINNET
  ? { rpc: env.VITE_RPC, cpmm: "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", ammConfig: "D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2", cluster: "", chain: "solana:mainnet" }
  : { rpc: "https://api.devnet.solana.com", cpmm: "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb", ammConfig: "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy", cluster: "?cluster=devnet", chain: "solana:devnet" };
const RPC = devOverride("rpc") ?? NET.rpc ?? "";
if (!RPC) document.body.insertAdjacentHTML("afterbegin", "<p style='padding:16px;background:#d8382f;color:#fff'>Mainnet needs an RPC: add ?rpc=… or build with VITE_RPC.</p>");
// Backend overrides (?relayer=, ?faucet=, ?rpc=, ?chain=) work only in dev builds and only for allowlisted origins (see social/config.ts):
// a hostile relayer could name its own treasury as the USDC fee recipient.
const RELAYER = backendBase("relayer", "/relayer");
const FAUCET = backendBase("faucet", "/faucet");
const USDC = 1_000_000;
const TWAP_WINDOW = 750n;
const BAND_BPS = 1500n;
const Q64 = 2n ** 64n;
const U128 = 2n ** 128n;
const TICK_MS = 6_000;
const CURVE_SUPPLY = 800_000_000_000_000n; // 800M tokens, 6 decimals
// Raydium CPMM, where graduated tokens trade.
const CPMM = new PublicKey(NET.cpmm);
const AMM_CONFIG = new PublicKey(NET.ammConfig);
const METAPLEX = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const SWAP_BASE_INPUT = Buffer.from([143, 190, 90, 218, 196, 30, 51, 222]);

const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const short = (k: PublicKey | string) => { const s = k.toString(); return `${s.slice(0, 4)}…${s.slice(-4)}`; };
const usd = (v: number) => (v < 0 ? "−" : "") + "$" + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Local devnet keys (kept in this browser only)
// ---------------------------------------------------------------------------
function loadKey(name: string): Keypair {
  try {
    const raw = localStorage.getItem(name);
    if (raw) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
  } catch { /* fall through */ }
  const kp = Keypair.generate();
  try { localStorage.setItem(name, JSON.stringify(Array.from(kp.secretKey))); } catch { /* memory only */ }
  return kp;
}
const localWallet = loadKey("ringside.devnet.wallet");

// ---------------------------------------------------------------------------
// Browser wallet (Wallet Standard: Phantom, Backpack, Solflare…). Until one is
// connected, the devnet browser key above signs. The trading account stays a
// separate fresh key either way. Funding it through Rings is currently linkable to the
// depositor and disabled as a private path (see client/src/rings.ts).
// ---------------------------------------------------------------------------
const CHAIN = NET.chain; // not overridable by link
type StdAccount = { address: string; publicKey: Uint8Array };
let external: { name: string; wallet: any; account: StdAccount } | null = null;
const wallet = {
  get publicKey(): PublicKey {
    return external ? new PublicKey(external.account.publicKey) : localWallet.publicKey;
  },
};
// Wallet Standard discovery, without a library: wallets register through these
// two window events (https://github.com/wallet-standard/wallet-standard).
const registered: any[] = [];
const register = (...ws: any[]) => {
  for (const w of ws) if (!registered.includes(w)) registered.push(w);
  return () => {};
};
window.addEventListener("wallet-standard:register-wallet", (e: Event) => (e as CustomEvent).detail?.({ register }));
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));
const solanaWallets = () =>
  registered.filter((w: any) => "standard:connect" in w.features && "solana:signTransaction" in w.features && w.chains.some((c: string) => c.startsWith("solana:")));

async function connectWallet() {
  const found = solanaWallets();
  if (!found.length) return log("No Solana wallet extension found (Phantom, Backpack, Solflare). Still using the devnet browser wallet.");
  const w: any = found[0];
  const { accounts } = await w.features["standard:connect"].connect();
  if (!accounts?.length) return log(`${w.name} returned no account.`);
  external = { name: w.name, wallet: w, account: accounts[0] };
  (provider as unknown as { publicKey: PublicKey }).publicKey = wallet.publicKey;
  log(`Connected ${w.name}: ${short(wallet.publicKey)}. Launches and trades are now signed in your wallet.`);
  ($("connect") as HTMLButtonElement).textContent = w.name;
  void tick();
  void loadMine().catch(() => {});
}
const trader = PERPS ? loadKey("ringside.devnet.trading") : Keypair.generate(); // launch-only: unused, never stored

const connection = new Connection(RPC, { commitment: "confirmed" });
const signerWallet = {
  get publicKey() {
    return wallet.publicKey;
  },
  async signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
    guardTx("signing a transaction"); // throws in a paper-only build (which never loads this file anyway)
    if (!external) {
      if (MAINNET) throw new Error("Connect a wallet first: on mainnet only your own wallet signs.");
      if (tx instanceof VersionedTransaction) tx.sign([localWallet]); else tx.partialSign(localWallet);
      return tx;
    }
    const bytes = tx instanceof VersionedTransaction ? tx.serialize() : tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    const [{ signedTransaction }] = await external.wallet.features["solana:signTransaction"].signTransaction({
      account: external.account, transaction: bytes, chain: CHAIN,
    });
    return (tx instanceof VersionedTransaction ? VersionedTransaction.deserialize(signedTransaction) : Transaction.from(signedTransaction)) as T;
  },
  async signAllTransactions<T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]> {
    for (const t of txs) await signerWallet.signTransaction(t);
    return txs;
  },
};
const provider = new AnchorProvider(connection, signerWallet as never, { commitment: "confirmed" });
// The committed IDLs are the mainnet build: take each program address from the chosen network, not from the IDL.
const IDS = programIds(NETWORK);
const launch = new Program(withProgramAddress(launchIdl as Idl, IDS.launch), provider) as any;
// The perps program, IDL and PDAs exist only when PERPS: loadPerps() imports the IDL on demand (a separate chunk).
let perpsIdl: Idl | null = null;
let perps: any = null;
let VAULT!: PublicKey, VAULT_USDC!: PublicKey;
let perpsCoder!: ReturnType<typeof perpsCoders>;
async function loadPerps() {
  if (!PERPS || !PERPS_BUILT) return;
  perpsIdl = (await import("../../target/idl/ringside_perps.json")).default as unknown as Idl;
  perps = new Program(withProgramAddress(perpsIdl, IDS.perps), provider) as any;
  VAULT = vaultPda(perps.programId);
  VAULT_USDC = vaultUsdcPda(perps.programId);
  perpsCoder = perpsCoders(perpsIdl);
}
const perpsReady = loadPerps();

const pda = (seeds: (Buffer | Uint8Array)[], program: PublicKey) => PublicKey.findProgramAddressSync(seeds, program)[0];
const enc = (s: string) => Buffer.from(s);
const GLOBAL = pda([enc("global")], launch.programId);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
type CurveRow = { key: PublicKey; acc: any };
const st: {
  curves: CurveRow[]; selected: PublicKey | null; global: any; vault: any; usdcMint: PublicKey | null;
  curve: any; market: any; positions: Record<number, any | null>; orders: Record<number, boolean>;
  slot: bigint; vaultUsdc: number; walletSol: number; traderSol: number; traderUsdc: number; walletTokens: number;
  hist: { spot: number; mark: number; lo: number; hi: number }[]; mode: "perp" | "spot"; side: 0 | 1; busy: boolean;
  /** Raydium pool of a graduated token: vault balances and the raw ObservationState. */
  pool: { addr: PublicKey; tokens: bigint; sol: bigint; obs: Buffer } | null; // tokens and sol are net of the pool's accrued fees
  /** Curves this wallet created, with each one's perp market (null when it has none). */
  mine: { curve: any; market: any | null }[];
  /** This wallet's deposit in the selected launch's opening batch (null when it has none, or claimed it). */
  myDeposit: MyDeposit | null;
} = {
  pool: null, mine: [], myDeposit: null,
  curves: [], selected: null, global: null, vault: null, usdcMint: null, curve: null, market: null,
  positions: { 0: null, 1: null }, orders: { 0: false, 1: false }, slot: 0n, vaultUsdc: 0, walletSol: 0, traderSol: 0, traderUsdc: 0,
  walletTokens: 0, hist: [], mode: "perp", side: 0, busy: false,
};

function log(msg: string, sig?: string) {
  const line = document.createElement("div");
  const time = new Date().toLocaleTimeString();
  line.innerHTML = `${esc(time)} · ${esc(msg)}${sig ? ` · <a href="https://explorer.solana.com/tx/${esc(sig)}${NET.cluster}" target="_blank" rel="noopener">view</a>` : ""}`;
  $("log").prepend(line);
}

// ---------------------------------------------------------------------------
// Price maths (mirrors the programs)
// ---------------------------------------------------------------------------
const big = (b: BN) => BigInt(b.toString());
/** Q64 lamports per base unit -> SOL per whole token. */
const qToSolPerToken = (q: bigint) => Number(q) / 2 ** 64 / 1000;
const spotQ = (c: any) => (big(c.virtualSol) << 64n) / big(c.virtualTokens);

function twapQ(c: any, now: bigint): bigint {
  const lastPrice = big(c.lastPriceQ64);
  const cumAt = (slot: bigint) => (big(c.priceCumulative) + lastPrice * (slot > big(c.lastSlot) ? slot - big(c.lastSlot) : 0n)) % U128;
  const cutoff = now > TWAP_WINDOW ? now - TWAP_WINDOW : 0n;
  let best: { slot: bigint; cum: bigint } | null = null, oldest: { slot: bigint; cum: bigint } | null = null;
  for (let i = 0; i < c.obsCount; i++) {
    const o = { slot: big(c.observations[i].slot), cum: big(c.observations[i].cumulative) };
    if (o.slot <= cutoff && (!best || o.slot > best.slot)) best = o;
    if (!oldest || o.slot < oldest.slot) oldest = o;
  }
  const start = best ?? oldest;
  if (!start || now <= start.slot) return lastPrice;
  return (((cumAt(now) - start.cum) % U128) + U128) % U128 / (now - start.slot);
}
const clampBand = (p: bigint, a: bigint) => {
  const lo = (a * (10000n - BAND_BPS)) / 10000n, hi = (a * (10000n + BAND_BPS)) / 10000n;
  return p < lo ? lo : p > hi ? hi : p;
};
// --- Raydium pool (graduated tokens) ----------------------------------------
const orderedMints = (mint: PublicKey) => (mint.toBuffer().compare(NATIVE_MINT.toBuffer()) < 0 ? [mint, NATIVE_MINT] : [NATIVE_MINT, mint]);
/** migrate creates the pool at a PDA of the launch program, so nobody can create it first (mirrors launch_pool_address). */
const launchPool = (mint: PublicKey) => pda([enc("raydium_pool"), mint.toBuffer()], launch.programId);
/** Raydium's canonical pool address: only tokens that graduated before launchPool existed live there. */
const canonicalPool = (mint: PublicKey) => {
  const [t0, t1] = orderedMints(mint);
  return pda([enc("pool"), AMM_CONFIG.toBuffer(), t0.toBuffer(), t1.toBuffer()], CPMM);
};
const MARKET_POOL_OFFSET = 228; // Market::pool is appended after the pre-`pool` layout (228 bytes incl. discriminator)
/**
 * The pool a token trades in: the one its market stored at graduation, else the launch program's pool when that
 * exists, else Raydium's canonical one (graduated before either). Read from raw bytes because the IDL may predate the field.
 */
async function resolvePool(mint: PublicKey, marketData: Buffer | null): Promise<PublicKey> {
  if (marketData && marketData.length >= MARKET_POOL_OFFSET + 32) {
    const stored = new PublicKey(marketData.subarray(MARKET_POOL_OFFSET, MARKET_POOL_OFFSET + 32));
    if (!stored.equals(PublicKey.default)) return stored;
  }
  const ours = launchPool(mint);
  const info = await connection.getAccountInfo(ours);
  return info && info.owner.equals(CPMM) ? ours : canonicalPool(mint);
}
function poolKeys(mint: PublicKey, pool: PublicKey) {
  const [t0] = orderedMints(mint);
  const vault = (m: PublicKey) => pda([enc("pool_vault"), pool.toBuffer(), m.toBuffer()], CPMM);
  return {
    pool, tokenVault: vault(mint), solVault: vault(NATIVE_MINT), tokenIs0: t0.equals(mint),
    observation: pda([enc("observation"), pool.toBuffer()], CPMM),
    authority: pda([enc("vault_and_lp_mint_auth_seed")], CPMM),
  };
}
const graduated = () => !!(st.curve?.migrated && st.pool && st.market && st.market.tier >= 1);
/** Spot the perps program uses: the curve, or the Raydium pool once the market graduated. */
function spotNow(): bigint {
  if (st.curve?.migrated && st.pool) return ((st.pool.sol << 32n) / st.pool.tokens) << 32n;
  return spotQ(st.curve);
}
/** Spot as the perps program sees it: the pool only once the market has graduated. */
const perpSpot = () => (graduated() ? spotNow() : spotQ(st.curve));
/** The pool's TWAP (Q64) over real observations, or null while the history doesn't span the window yet. May be stale (see `warming`). */
function poolTwapNow(c: any): bigint | null {
  const k = poolKeys(c.mint, st.pool!.addr);
  const r = poolTwapObs(st.pool!.obs, k.tokenIs0, BigInt(Math.floor(Date.now() / 1000)));
  return r === null ? null : r[0] << 32n;
}
/** True while the pool's newest observation is older than the TWAP window (or there is no usable history). */
function poolStale(c: any): boolean {
  const k = poolKeys(c.mint, st.pool!.addr);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const r = poolTwapObs(st.pool!.obs, k.tokenIs0, now);
  return r === null || now - r[1] > POOL_TWAP_SECONDS;
}
/** Mirrors warmup_price: the curve's final price stored at graduation (the band anchor for older markets). */
const warmupPrice = (m: any): bigint => (m.gradPriceQ64 ? big(m.gradPriceQ64) : 0n) || big(m.bandAnchorQ64);
/** A graduated market whose pool has no TWAP history yet: priced at the curve's final price, new opens refused. */
const warming = () => graduated() && poolStale(st.curve);
function twapNow(c: any, slot: bigint): bigint {
  if (graduated()) return poolTwapNow(c) ?? warmupPrice(st.market);
  return twapQ(c, slot);
}

function markQ(m: any, c: any, slot: bigint): { mark: bigint; anchor: bigint; clamped: boolean } {
  const twap = twapNow(c, slot);
  const elapsed = slot > big(m.bandAnchorSlot) ? (slot - big(m.bandAnchorSlot)) / TWAP_WINDOW : 0n;
  let anchor = big(m.bandAnchorQ64);
  for (let i = 1n; i < (elapsed < 64n ? elapsed : 64n); i++) anchor = clampBand(twap, anchor);
  const mark = clampBand(twap, anchor);
  return { mark, anchor, clamped: mark !== twap };
}
/** Tier table and GROSS_CAP_MULT come from the shared perps module (mirrors tier_params in programs/ringside_perps). */
const tierOf = () => { const p = tierParams(Math.min(st.market?.tier ?? 0, 2)); return { lev: Number(p.maxLeverage), fee: Number(p.feeBps) / 10000 }; };
function caps() {
  const v = st.vault, c = st.curve;
  if (!v || !c) return null;
  const reserve = graduated() ? st.pool!.sol : big(c.virtualSol);
  const cap = Number(oiCap(v, reserve)!) / USDC;
  // Each side may reach GROSS_CAP_MULT x cap; the vault's net exposure stays within the skew limit.
  return { cap, side: cap * Number(GROSS_CAP_MULT), account: cap * 0.2, skew: (cap * v.skewCapBps) / 10000 };
}

// ---------------------------------------------------------------------------
// Chain reads
// ---------------------------------------------------------------------------
const positionPda = (market: PublicKey, side: number) => perpsPositionPda(perps.programId, trader.publicKey, market, side);
const orderPda = (market: PublicKey, side: number) => perpsOrderPda(perps.programId, trader.publicKey, market, side);
const tokenAmount = (data: Buffer | null | undefined) => (data && data.length >= 72 ? Number(data.readBigUInt64LE(64)) : 0);

async function loadCurves() {
  const all: CurveRow[] = (await launch.account.curve.all()).map((r: any) => ({ key: r.publicKey, acc: r.account }));
  all.sort((a, b) => Number(big(b.acc.createdSlot) - big(a.acc.createdSlot)));
  st.curves = all;
  if (!st.selected && all.length) st.selected = all[0].acc.mint;
  renderMarkets();
  await loadMine();
}

/** The wallet's own launches and their perp markets (for the creator-fee numbers and claim buttons). */
async function loadMine() {
  const me = wallet.publicKey;
  const mine = st.curves.filter((r) => r.acc.creator.equals(me)).map((r) => r.acc);
  const out: { curve: any; market: any | null }[] = [];
  for (let i = 0; i < mine.length; i += 100) {
    const chunk = mine.slice(i, i + 100);
    if (!PERPS) { chunk.forEach((c) => out.push({ curve: c, market: null })); continue; }
    const infos = await connection.getMultipleAccountsInfo(chunk.map((c) => marketPda(perps.programId, c.mint)));
    chunk.forEach((c, j) => out.push({ curve: c, market: infos[j] ? decodeMarket(perpsCoder, infos[j]!.data) : null }));
  }
  st.mine = out;
  renderMine();
}

/** Raydium pool of a graduated token (vault balances net of fees, observation state); null while on the curve. */
async function loadPool(mint: PublicKey, marketData: Buffer | null) {
  st.pool = null;
  if (st.curve?.migrated) {
    const addr = await resolvePool(mint, marketData);
    const k = poolKeys(mint, addr);
    const [tv, sv, ob, ps] = await connection.getMultipleAccountsInfo([k.tokenVault, k.solVault, k.observation, k.pool]);
    if (tv && sv && ob && ps && ps.data.length >= 413) {
      // Raydium prices (and the perps program marks) from vault balances net of accrued protocol, fund and creator fees.
      st.pool = {
        addr, obs: ob.data,
        tokens: netOfFees(BigInt(tokenAmount(tv.data)), poolFeeTotal(ps.data, !k.tokenIs0)),
        sol: netOfFees(BigInt(tokenAmount(sv.data)), poolFeeTotal(ps.data, k.tokenIs0)),
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Opening batch (docs/token-safety.md): deposits during the window, one price at the cross, then claims.
// ---------------------------------------------------------------------------
const depositPda = (mint: PublicKey, buyer: PublicKey) => pda([enc("open_dep"), mint.toBuffer(), buyer.toBuffer()], launch.programId);
function decodeMyDeposit(info: { data: Buffer } | null | undefined): MyDeposit | null {
  if (!info) return null;
  const d = launch.coder.accounts.decode("openingDeposit", info.data);
  return { lamports: big(d.lamports), claimed: !!d.claimed, limitStep: d.limitStep === undefined ? OPENING_NO_LIMIT_STEP : Number(d.limitStep) };
}
/** The curve's opening fields as bigints; a curve from before the upgrade reads as having no window. */
function openingCurve(c: any): OpeningCurve {
  return {
    virtualSol: bn(c.virtualSol), virtualTokens: bn(c.virtualTokens), realTokens: bn(c.realTokens),
    openingStatus: Number(c.openingStatus ?? 0), windowEndSlot: bn(c.windowEndSlot), batchCapTokens: bn(c.batchCapTokens),
    batchGrossLamports: bn(c.batchGrossLamports), batchDepositors: bn(c.batchDepositors), batchTokensOut: bn(c.batchTokensOut),
    batchSpentLamports: bn(c.batchSpentLamports),
    batchStepLamports: Array.isArray(c.batchStepLamports) ? c.batchStepLamports.map(bn) : undefined,
    devDepositLamports: bn(c.devDepositLamports),
    openedSlot: bn(c.openedSlot),
  };
}
const inWindow = (c: any) => OPENING && Number(c?.openingStatus ?? 0) === OPENING_WINDOW;
/** The limit step picked in the deposit form (no limit until one is picked). */
function pickedLimitStep(): number {
  const v = Number(($("oLimit") as HTMLSelectElement).value);
  return Number.isInteger(v) ? v : OPENING_NO_LIMIT_STEP;
}
/** The deposit typed in, in lamports. */
function typedLamports(): bigint {
  const sol = parseFloat(($("oIn") as HTMLInputElement).value);
  return Number.isFinite(sol) && sol > 0 ? BigInt(Math.floor(sol * LAMPORTS_PER_SOL)) : 0n;
}

/** Launchpad-only tick: the launch global config, the selected curve, the wallet's balances and the pool. No perps accounts. */
async function tickSpot() {
  if (!st.global) st.global = await launch.account.global.fetch(GLOBAL);
  const mint = st.selected;
  const keys: PublicKey[] = [wallet.publicKey, trader.publicKey];
  if (mint) keys.push(pda([enc("curve"), mint.toBuffer()], launch.programId), getAssociatedTokenAddressSync(mint, wallet.publicKey), depositPda(mint, wallet.publicKey));
  const [infos, slot] = await Promise.all([connection.getMultipleAccountsInfo(keys), connection.getSlot("confirmed")]);
  st.slot = BigInt(slot);
  st.walletSol = (infos[0]?.lamports ?? 0) / LAMPORTS_PER_SOL;
  if (mint) {
    st.curve = infos[2] ? launch.coder.accounts.decode("curve", infos[2].data) : null;
    st.walletTokens = tokenAmount(infos[3]?.data) / 1e6;
    st.myDeposit = decodeMyDeposit(infos[4]);
    await loadPool(mint, null);
  }
  render();
}

async function tick() {
  await perpsReady;
  if (!PERPS) return tickSpot();
  if (!st.global) st.global = await launch.account.global.fetch(GLOBAL);
  const mint = st.selected;
  const keys: PublicKey[] = [VAULT, wallet.publicKey, trader.publicKey, VAULT_USDC];
  if (st.usdcMint) keys.push(getAssociatedTokenAddressSync(st.usdcMint, trader.publicKey));
  let curveKey: PublicKey | null = null, market: PublicKey | null = null;
  if (mint) {
    curveKey = pda([enc("curve"), mint.toBuffer()], launch.programId);
    market = marketPda(perps.programId, mint);
    keys.push(curveKey, market, getAssociatedTokenAddressSync(mint, wallet.publicKey),
      positionPda(market, 0), positionPda(market, 1), orderPda(market, 0), orderPda(market, 1), depositPda(mint, wallet.publicKey));
  }
  const [infos, slot] = await Promise.all([connection.getMultipleAccountsInfo(keys), connection.getSlot("confirmed")]);
  st.slot = BigInt(slot);
  const [vaultInfo, wInfo, tInfo, vuInfo] = infos;
  st.vaultUsdc = tokenAmount(vuInfo?.data) / USDC;
  if (vaultInfo) {
    st.vault = decodeVault(perpsCoder, vaultInfo.data);
    st.usdcMint = st.vault.usdcMint;
  }
  st.walletSol = (wInfo?.lamports ?? 0) / LAMPORTS_PER_SOL;
  st.traderSol = tInfo?.lamports ?? 0;
  let i = 4;
  if (keys.length > 4 && st.usdcMint && keys[4].equals(getAssociatedTokenAddressSync(st.usdcMint, trader.publicKey))) {
    st.traderUsdc = tokenAmount(infos[4]?.data) / USDC;
    i = 5;
  }
  if (mint) {
    const [cI, mI, wtI, p0, p1, o0, o1, dI] = infos.slice(i);
    st.myDeposit = decodeMyDeposit(dI);
    st.curve = cI ? launch.coder.accounts.decode("curve", cI.data) : null;
    st.market = mI ? decodeMarket(perpsCoder, mI.data) : null;
    st.walletTokens = tokenAmount(wtI?.data) / 1e6;
    st.positions = {
      0: p0 ? decodePosition(perpsCoder, p0.data) : null,
      1: p1 ? decodePosition(perpsCoder, p1.data) : null,
    };
    st.orders = { 0: !!o0, 1: !!o1 };
    await loadPool(mint, mI?.data ?? null);
    if (st.curve && st.market) {
      const { mark, anchor } = markQ(st.market, st.curve, st.slot);
      st.hist.push({
        spot: qToSolPerToken(spotNow()), mark: qToSolPerToken(mark),
        lo: qToSolPerToken((anchor * 8500n) / 10000n), hi: qToSolPerToken((anchor * 11500n) / 10000n),
      });
      if (st.hist.length > 200) st.hist.shift();
    }
  }
  render();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
/** Sets innerHTML only when it changed, so buttons aren't replaced under the pointer. */
function setHtml(el: HTMLElement, html: string) {
  if ((el as HTMLElement & { _html?: string })._html === html) return;
  (el as HTMLElement & { _html?: string })._html = html;
  el.innerHTML = html;
}

/** Share of the curve's 800M tokens sold, in percent. */
const progress = (c: any) => Number(((CURVE_SUPPLY - big(c.realTokens)) * 10000n) / CURVE_SUPPLY) / 100;

function renderMarkets() {
  const solUsd = st.vault ? Number(st.vault.solUsdE6) / USDC : 150;
  setHtml($("markets"), st.curves.length
    ? st.curves.map((r) => {
        const c = r.acc, sold = progress(c);
        // Launch-only has no SOL/USD source (it comes from the perps vault): show the cap in SOL.
        const mcap = qToSolPerToken(spotQ(c)) * 1e9 * solUsd;
        const capText = PERPS ? usd(mcap) : `${(qToSolPerToken(spotQ(c)) * 1e9).toFixed(1)} SOL`;
        return `<button class="mk" data-mint="${esc(c.mint.toBase58())}" aria-current="${st.selected?.equals(c.mint) ?? false}">
          <div><b>${esc(c.name)}</b> <span class="muted">$${esc(c.symbol)}</span><div class="bar" style="margin-top:6px;width:120px"><i style="width:${sold}%"></i></div></div>
          <div style="text-align:right"><b>${c.migrated ? "Raydium" : capText}</b><div class="muted">${c.migrated ? "graduated" : c.complete ? "graduating…" : inWindow(c) ? "opening batch" : PERPS ? "perps · tier 0" : "bonding curve"}</div></div></button>`;
      }).join("")
    : `<span class="muted">No tokens yet. Launch the first one.</span>`);
}

// ---------------------------------------------------------------------------
// Creator fees (docs/creator-fee-lock.md): 20% claimable now, 80% at graduation, forfeited after 30 days.
// ---------------------------------------------------------------------------
const bn = (x: any): bigint => (x === undefined || x === null ? 0n : BigInt(x.toString()));
/** Old accounts decode without the locked field (reads as 0). */
function feeInput(c: any, m: any | null): FeeInput {
  return {
    complete: !!c.complete, createdTs: bn(c.createdTs),
    sol: { early: bn(c.creatorFeesOwed), locked: bn(c.creatorFeesLocked) },
    usdc: m ? { early: bn(m.creatorFees), locked: bn(m.creatorFeesLocked) } : null,
  };
}
const nowS = () => BigInt(Math.floor(Date.now() / 1000));
/** The panel body: numbers for everyone, claim buttons only when this wallet created the curve. */
function feesHtml(c: any, m: any | null, buttons: boolean): string {
  const v = feeView(feeInput(c, m), nowS());
  const mine = buttons && c.creator.equals(wallet.publicKey);
  const mint = esc(c.mint.toBase58());
  const rows = v.streams.map((s) => `<div class="rows" style="margin:0"><div><span>${esc(s.label)} · claimable now</span><span>${esc(s.claimable)}</span></div>
      <div><span>Locked until graduation</span><span>${esc(s.locked)}</span></div></div>`).join("");
  const btns = mine ? `<div class="btns">${v.streams.map((s) =>
    `<button class="primary" data-claim="${s.key}" data-mint="${mint}" ${s.canClaim && !st.busy ? "" : "disabled"} title="${esc(s.payNote)}">${esc(s.button)}</button>
     <span class="muted" style="margin:-2px 0 2px">${esc(s.payNote)}${s.key === "usdc" ? "; your USDC account is created if missing" : ""}</span>`).join("")}</div>` : "";
  return `${rows}<div class="${v.status === "overdue" || v.status === "forfeited" ? "warn" : "muted"}" style="margin:0">${esc(v.line)}</div>
    <p class="note" style="margin:0">${esc(v.note)}</p>${btns}`;
}
function renderFees() {
  setHtml($("feesBody"), st.curve ? feesHtml(st.curve, st.market, true) : `<span class="muted">Pick a market.</span>`);
}
function renderMine() {
  ($("mineCard") as HTMLElement).hidden = st.mine.length === 0;
  setHtml($("mine"), st.mine.map(({ curve: c, market: m }) =>
    `<div class="ml"><div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:6px"><button class="lnk" data-pick="${esc(c.mint.toBase58())}">${esc(c.name)} <span class="muted">$${esc(c.symbol)}</span></button></div>
     <div class="fees">${feesHtml(c, m, true)}</div></div>`).join(""));
}

function render() {
  paperUi?.mintChanged();
  renderMine();
  $("wAddr").textContent = short(wallet.publicKey);
  $("wSol").textContent = `${st.walletSol.toFixed(3)} SOL`;
  const solUsd = st.vault ? Number(st.vault.solUsdE6) / USDC : 0;
  if (PERPS) {
  $("tAddr").textContent = short(trader.publicKey);
  $("tUsdc").textContent = usd(st.traderUsdc);
  $("tSol").textContent = `${st.traderSol} lamports`;
  $("solPx").textContent = st.vault ? `${usd(solUsd)} (${Math.round(Date.now() / 1000 - Number(st.vault.solUsdTs))}s old)` : "–";
  }
  if (PERPS && st.vault) {
    // LP money = vault balance minus trader collateral and reserved fees/insurance (mirrors lp_assets()).
    const lp = st.vaultUsdc - Number(st.vault.traderCollateral) / USDC - Number(st.vault.reserved) / USDC;
    $("vTvl").textContent = `${usd(lp)} (of ${usd(st.vaultUsdc)} held)`;
  }

  const c = st.curve, m = st.market;
  if (!c) return;
  $("tName").textContent = `${c.name} · $${c.symbol}`;
  void showTokenImage(c.uri);
  const stage = !PERPS
    ? (c.migrated ? " · graduated to Raydium" : c.complete ? " · sold out, graduating to Raydium…" : "")
    : c.migrated ? (m && m.tier >= 1 ? " · graduated: spot and perps price from Raydium" : " · graduated, moving perps to the pool price…") : c.complete ? " · sold out, graduating to Raydium…" : "";
  $("tSub").textContent = `Mint ${short(c.mint)}${PERPS ? ` · ${m ? `perp market tier ${m.tier}${m.reduceOnly ? " · reduce-only" : ""}` : "no perp market yet"}` : ""}${stage}`;
  const spot = qToSolPerToken(spotNow());
  $("sSpot").textContent = `${spot.toExponential(3)} SOL`;
  $("sCap").textContent = PERPS ? usd(spot * 1e9 * solUsd) : `${(spot * 1e9).toFixed(1)} SOL`;
  const sold = progress(c);
  $("sProg").textContent = c.migrated && st.pool
    ? `pool: ${(Number(st.pool.sol) / LAMPORTS_PER_SOL).toFixed(3)} SOL`
    : `${sold.toFixed(1)}% sold · ${(Number(c.realSol) / LAMPORTS_PER_SOL).toFixed(3)} SOL raised`;
  ($("sProgBar") as HTMLElement).style.width = `${c.migrated ? 100 : sold}%`;
  let mk: ReturnType<typeof markQ> | null = null;
  if (m) {
    mk = markQ(m, c, st.slot);
    $("sMark").textContent = `${qToSolPerToken(mk.mark).toExponential(3)} SOL`;
    const k = caps();
    if (k) {
      const oiL = Number(m.oiLong) / USDC, oiS = Number(m.oiShort) / USDC;
      $("oiL").textContent = `${usd(oiL)} / ${usd(k.side)}`;
      $("oiS").textContent = `${usd(oiS)} / ${usd(k.side)}`;
      $("skew").textContent = `${usd(oiL - oiS)} / ±${usd(k.skew)}`;
    }
  }
  renderFees();
  renderOpening();
  if (PERPS) { drawChart(); renderTicket(mk); renderPositions(mk); }
  $("sHeld").textContent = `${st.walletTokens.toLocaleString()} ${c.symbol}`;
  const sol = parseFloat(($("solIn") as HTMLInputElement).value) || 0;
  const [x, y] = c.migrated && st.pool ? [st.pool.sol, st.pool.tokens] : [big(c.virtualSol), big(c.virtualTokens)];
  const net = BigInt(Math.floor(sol * (c.migrated ? 0.9975 : 0.99) * LAMPORTS_PER_SOL));
  $("sOut").textContent = sol > 0 ? `${(Number(y - (x * y) / (x + net)) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 0 })} ${c.symbol}` : "–";
}

/** The opening batch card: deposits and a countdown during the window, then the cross, then this wallet's claim. */
function renderOpening() {
  const c = st.curve;
  const creatorWallet = !!c && !!wallet.publicKey && c.creator.equals(wallet.publicKey);
  // Shown after graduation too: a deposit or the creator's share can still be waiting to be claimed.
  const p: OpeningPanel = OPENING && c ? openingPanel(openingCurve(c), st.slot, st.myDeposit, typedLamports(), pickedLimitStep(), creatorWallet) : { phase: "none" };
  // A launch with a window opens its perp market only after the cross (the perps program refuses it before).
  const sellPause = p.phase === "crossed" && p.sellSlotsLeft > 0n && !c.migrated ? sellPauseText(p.sellSlotsLeft) : "";
  // The perps program opens a market once selling does.
  const needsMarket = OPENING && PERPS && !!c && !c.complete && !c.migrated && !st.market && Number(c.openingStatus ?? 0) === OPENING_CROSSED && !sellPause;
  // It never does for a curve that is already sold out.
  const soldOutNoMarket = OPENING && PERPS && !!c && c.complete && !st.market && Number(c.openingStatus ?? 0) === OPENING_CROSSED;
  const card = $("openCard") as HTMLElement;
  card.hidden = p.phase === "none" || (p.phase === "crossed" && !p.mine && !p.dev && !needsMarket && !soldOutNoMarket && !sellPause);
  const buy = $("buy") as HTMLButtonElement, sell = $("sell") as HTMLButtonElement;
  buy.disabled = p.phase === "window";
  buy.title = p.phase === "window" ? "Trading opens when the opening window closes: deposit instead" : "";
  sell.disabled = p.phase === "window" || p.phase === "due" || !!sellPause;
  sell.title = sellPause || (p.phase === "window" || p.phase === "due" ? SELL_PAUSE_NOTE : "");
  sell.textContent = sellPause || "Sell all";
  if (card.hidden) return;
  const row = (k: string, v: string) => `<div><span>${esc(k)}</span><span>${esc(v)}</span></div>`;
  // The program refuses deposits from the creator's wallet (the dev buy is its deposit), so don't offer the box.
  ($("oDepositBox") as HTMLElement).hidden = p.phase !== "window" || creatorWallet;
  ($("oCross") as HTMLButtonElement).hidden = p.phase !== "due";
  ($("oClaim") as HTMLButtonElement).hidden = !(p.phase === "crossed" && p.mine);
  ($("oClaimDev") as HTMLButtonElement).hidden = !(p.phase === "crossed" && p.dev);
  ($("oMarket") as HTMLButtonElement).hidden = !(p.phase === "crossed" && needsMarket);
  ($("oNoMarket") as HTMLElement).hidden = !(p.phase === "crossed" && soldOutNoMarket);
  for (const id of ["oDeposit", "oCross", "oClaim", "oClaimDev", "oMarket"]) ($(id) as HTMLButtonElement).disabled = st.busy;
  if (p.phase === "window") {
    const vsLaunch = (x: bigint) => `${priceText(x)} (${multipleText(x, p.launchLamportsPerMillion)} the launch price)`;
    $("oHead").textContent = `Opening batch · closes in about ${p.countdown}`;
    $("oNote").textContent = "Trading opens when the window closes. Every deposit buys at the same average price, never above the worst case below; whatever doesn't fill comes back as SOL. " + SELL_PAUSE_NOTE + (creatorWallet ? " This is the creator's wallet: its dev buy is its deposit, and it can't add more." : "");
    setHtml($("oRows"), [
      row("Deposited so far", `${solText(p.total)} from ${p.depositors} wallet${p.depositors === 1n ? "" : "s"}`),
      row("Average price if it closed now", p.lamportsPerMillion > 0n ? vsLaunch(p.lamportsPerMillion) : "–"),
      row("Worst-case average", vsLaunch(p.worstLamportsPerMillion)),
      ...(p.mine > 0n ? [row("Your deposit", solText(p.mine))] : []),
    ].join(""));
    const sel = $("oLimit") as HTMLSelectElement;
    sel.disabled = p.limitLocked;
    sel.title = p.limitLocked ? "Your later deposits keep the limit of your first" : "";
    // A deposit made outside this page can sit on a step the form doesn't offer.
    if (!sel.querySelector(`option[value="${p.limitStep}"]`)) sel.add(new Option(`Up to ${limitText(p.limitStep)} the launch price`, String(p.limitStep)));
    if (sel.value !== String(p.limitStep)) sel.value = String(p.limitStep);
    const v = p.preview;
    setHtml($("oPreview"), v ? [
      row("You'd get if it closed now", `${tokenText(v.tokens)} ${c.symbol}`),
      row("Refund then", solText(v.refund)),
      ...(v.capBinds ? [row("Batch is past its cap", "more deposits shrink every fill")] : []),
    ].join("") : "");
  } else if (p.phase === "due") {
    $("oHead").textContent = "Opening batch · window closed";
    $("oNote").textContent = "The batch crosses on the next buy or claim, or anyone can cross it now. " + SELL_PAUSE_NOTE;
    setHtml($("oRows"), [
      row("Deposited", `${solText(p.total)} from ${p.depositors} wallet${p.depositors === 1n ? "" : "s"}`),
      ...(p.mine > 0n ? [row("Your deposit", solText(p.mine))] : []),
    ].join(""));
  } else if (p.phase === "crossed") {
    $("oHead").textContent = "Opening batch · crossed";
    $("oNote").textContent = [sellPause && `${sellPause}.`, p.mine || p.dev ? "Your share is ready. The keeper pays claims too, so it may arrive by itself." : ""].filter(Boolean).join(" ");
    setHtml($("oRows"), [
      row("Batch average price", p.lamportsPerMillion > 0n ? priceText(p.lamportsPerMillion) : "–"),
      ...(p.mine ? [row("Your tokens", `${tokenText(p.mine.tokens)} ${c.symbol}`), row("Your refund", solText(p.mine.refund))] : []),
      ...(p.dev ? [row("Creator's share, locked 7 days from the claim", `${tokenText(p.dev.tokens)} ${c.symbol}`), row("Creator's refund", solText(p.dev.refund))] : []),
    ].join(""));
  }
}

const imageCache = new Map<string, string>();
/** Shows the token's image from its metadata JSON (only http(s) image links). */
async function showTokenImage(uri: string) {
  const img = $("tImg") as HTMLImageElement;
  if (!uri || !/^https?:\/\//.test(uri)) { img.hidden = true; return; }
  try {
    if (!imageCache.has(uri)) {
      const meta = await (await fetch(uri)).json();
      imageCache.set(uri, typeof meta.image === "string" && /^https?:\/\//.test(meta.image) ? meta.image : "");
    }
    const src = imageCache.get(uri)!;
    img.hidden = !src;
    if (src && img.src !== src) img.src = src;
  } catch {
    imageCache.set(uri, "");
    img.hidden = true;
  }
}

/** Downloads the trading account's key: it holds margin, and lives only in this browser. */
function backupTradingKey() {
  const blob = new Blob([JSON.stringify(Array.from(trader.secretKey))], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `ringside-trading-${trader.publicKey.toBase58().slice(0, 8)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  log("Trading key downloaded. Keep it safe: it controls this trading account's margin.");
}

/** The slippage the user picked, in bps: default 1%, at most 5%. */
function slippageBps(): number {
  const el = $("slip") as HTMLInputElement;
  const raw = parseFloat(el.value);
  const bps = Number.isFinite(raw) ? slippageBpsFromPercent(raw) : DEFAULT_SLIPPAGE_BPS;
  if (Number.isFinite(raw) && raw * 100 > MAX_SLIPPAGE_BPS) el.value = String(MAX_SLIPPAGE_BPS / 100);
  return bps;
}
/** What the program fills at: the worse of mark and spot for the trader, for an open or a close. */
function fillPriceQ(side: number, closing: boolean, mk: { mark: bigint }): bigint {
  const spot = perpSpot();
  const higher = (side === 0) !== closing; // open long and close short pay the higher price
  return higher ? (mk.mark > spot ? mk.mark : spot) : (mk.mark < spot ? mk.mark : spot);
}

function renderTicket(mk: ReturnType<typeof markQ> | null) {
  const col = parseFloat(($("col") as HTMLInputElement).value) || 0;
  const t = tierOf(), levInput = $("lev") as HTMLInputElement;
  const levMax = String(t.lev * 0.99);
  if (levInput.max !== levMax) {
    levInput.max = levMax;
    if (parseFloat(levInput.value) > t.lev * 0.99) levInput.value = levMax;
  }
  $("levMax").textContent = `Tier ${st.market?.tier ?? 0} max ${t.lev}x`;
  $("pFeeL").textContent = `Open fee (${(t.fee * 100).toFixed(2)}%)`;
  const lev = parseFloat(levInput.value);
  const size = col * lev, fee = size * t.fee;
  $("levV").textContent = `${lev.toFixed(2)}x`;
  $("pSize").textContent = usd(size);
  $("pFee").textContent = usd(fee);
  const btn = $("open") as HTMLButtonElement;
  btn.className = st.side ? "short" : "long";
  btn.textContent = `Open ${st.side ? "short" : "long"} ${usd(size)}`;
  let why = "";
  const k = caps(), m = st.market, c = st.curve;
  if (!m) why = "This token has no perp market yet.";
  else if (!k || !c || !mk) why = "Loading market…";
  else {
    const spot = perpSpot();
    const px = st.side === 0 ? (mk.mark > spot ? mk.mark : spot) : (mk.mark < spot ? mk.mark : spot);
    $("pPx").textContent = `${qToSolPerToken(px).toExponential(3)} SOL`;
    const bound = acceptablePrice(st.side as 0 | 1, "open", px, slippageBps());
    $("pLimit").textContent = `${st.side === 0 ? "at most" : "at least"} ${qToSolPerToken(bound).toExponential(3)} SOL`;
    const oiL = Number(m.oiLong) / USDC, oiS = Number(m.oiShort) / USDC;
    const sideOi = st.side === 0 ? oiL : oiS, netAfter = oiL - oiS + (st.side === 0 ? size : -size);
    const existing = st.positions[st.side] ? Number(st.positions[st.side].sizeUsd) / USDC : 0;
    $("pCap").textContent = `${usd(k.account - existing)} / ${usd(k.side - sideOi)}`;
    const age = Date.now() / 1000 - Number(st.vault.solUsdTs);
    if (st.orders[st.side]) why = "An order on this side is waiting for the keeper.";
    else if (col <= 0) why = "Enter collateral.";
    else if (col > st.traderUsdc) why = "Not enough USDC in the trading account. Use Get test funds.";
    else if ((col - fee) * t.lev < size) why = `Above ${t.lev}x after the fee. Lower leverage a little.`;
    else if (existing + size > k.account) why = "Above your per-account cap for this market.";
    else if (sideOi + size > k.side) why = "This side of the market is full.";
    else if (Math.abs(netAfter) > k.skew) why = "Vault net exposure limit. Try the other side or a smaller size.";
    else if (warming()) why = "New Raydium pool: opens reopen once it has 5 minutes of trade history. Closing works.";
    else if (mk.clamped) why = "Mark is at the band edge; new positions wait for it to catch up.";
    else if (c.complete && m.tier === 0) why = "Sold out: perps reopen once the market moves to the Raydium price.";
    else if (m.reduceOnly) why = "Market is reduce-only.";
    else if (age > 110) why = "SOL price is stale. Is the keeper running?";
  }
  btn.disabled = !!why || st.busy;
  $("pWhy").textContent = why;
}

function renderPositions(mk: ReturnType<typeof markQ> | null) {
  const body = $("pos");
  let shown = 0;
  for (const side of [0, 1]) {
    const p = st.positions[side];
    let row = body.querySelector<HTMLTableRowElement>(`tr[data-side="${side}"]`);
    // A flat position holding collateral: an ADL payout the trading account's USDC account couldn't take (RT-02).
    const credited = p && Number(p.sizeUsd) === 0 ? Number(p.collateral) / USDC : 0;
    if (credited > 0) {
      shown++;
      if (row && row.dataset.kind !== "settle") { row.remove(); row = null; }
      if (!row) {
        row = document.createElement("tr");
        row.dataset.side = String(side);
        row.dataset.kind = "settle";
        row.innerHTML = `<td class="${side ? "down" : "up"}">${side ? "Short" : "Long"}</td><td colspan="4" data-f="msg"></td><td class="n"><button data-settle="${side}">Claim</button></td>`;
        body.appendChild(row);
      }
      row.querySelector<HTMLElement>('[data-f="msg"]')!.textContent = `ADL payout ${usd(credited)} waiting to be claimed`;
      row.querySelector<HTMLButtonElement>("button")!.disabled = st.busy;
      continue;
    }
    if (!p || Number(p.sizeUsd) === 0) { row?.remove(); continue; }
    if (row && row.dataset.kind === "settle") { row.remove(); row = null; }
    shown++;
    if (!row) {
      // Built once per open position; later ticks only update the text, so the Close button stays put.
      row = document.createElement("tr");
      row.dataset.side = String(side);
      row.innerHTML = `<td class="${side ? "down" : "up"}">${side ? "Short" : "Long"}</td><td class="n" data-f="size"></td><td class="n" data-f="col"></td>
        <td class="n" data-f="entry"></td><td class="n" data-f="pnl"></td><td class="n"><button data-close="${side}">Close</button></td>`;
      body.appendChild(row);
    }
    const size = Number(p.sizeUsd) / USDC, entry = big(p.entryPriceQ64);
    let pnl = 0;
    if (mk && st.curve) {
      const spot = perpSpot();
      const exit = side === 0 ? (mk.mark < spot ? mk.mark : spot) : (mk.mark > spot ? mk.mark : spot);
      pnl = size * (Number(exit) / Number(entry) - 1) * (side === 0 ? 1 : -1);
    }
    const f = (k: string) => row!.querySelector<HTMLElement>(`[data-f="${k}"]`)!;
    f("size").textContent = usd(size);
    f("col").textContent = usd(Number(p.collateral) / USDC);
    f("entry").textContent = qToSolPerToken(entry).toExponential(3);
    f("pnl").textContent = usd(pnl);
    f("pnl").className = `n ${pnl >= 0 ? "up" : "down"}`;
    const btn = row.querySelector<HTMLButtonElement>("button")!;
    const waiting = st.orders[side];
    btn.disabled = waiting || st.busy;
    btn.textContent = waiting ? "Waiting…" : "Close";
  }
  ($("posEmpty") as HTMLElement).hidden = shown > 0;
}

function drawChart() {
  const el = $("chart"), W = el.clientWidth, H = el.clientHeight, h = st.hist;
  if (!W || h.length < 2) { el.innerHTML = `<p class="muted">Collecting prices…</p>`; return; }
  const all = h.flatMap((p) => [p.spot, p.mark, p.lo, p.hi]);
  const lo = Math.min(...all) * 0.98, hi = Math.max(...all) * 1.02;
  const X = (i: number) => 8 + (i / (h.length - 1)) * (W - 16), Y = (v: number) => 10 + (1 - (v - lo) / (hi - lo || 1)) * (H - 20);
  const path = (k: "spot" | "mark" | "lo" | "hi") => h.map((p, i) => `${i ? "L" : "M"}${X(i).toFixed(1)} ${Y(p[k]).toFixed(1)}`).join("");
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}"><path d="${path("hi")}" fill="none" stroke="var(--rope)" stroke-width="1.5" opacity=".7"/>
    <path d="${path("lo")}" fill="none" stroke="var(--rope)" stroke-width="1.5" opacity=".7"/>
    <path d="${path("spot")}" fill="none" stroke="var(--soft)" stroke-width="1.3"/>
    <path d="${path("mark")}" fill="none" stroke="var(--ink)" stroke-width="2.5"/></svg>`;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
async function guarded(label: string, fn: () => Promise<void>) {
  if (st.busy) return;
  st.busy = true;
  render();
  try { await fn(); } catch (e) {
    const msg = (e as Error).message ?? String(e);
    const code = /Error Code: (\w+)/.exec(msg)?.[1];
    const opened = st.curve ? bn(st.curve.openedSlot) : 0n;
    const why = code === "SellingPaused" ? sellPauseText(opened + SELL_PAUSE_SLOTS > st.slot ? opened + SELL_PAUSE_SLOTS - st.slot : 0n) : code ?? msg.slice(0, 160);
    log(`${label} failed: ${why}`);
    console.error(e);
  } finally {
    st.busy = false;
    await tick().catch(() => {});
  }
}

async function faucet() {
  await guarded("Faucet", async () => {
    const r = await fetch(`${FAUCET}/v1/faucet`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: wallet.publicKey.toBase58(), tradingAccount: trader.publicKey.toBase58() }) });
    const b = await r.json();
    if (!r.ok) throw new Error(b.message ?? b.code);
    log(`Faucet: wallet ${b.wallet === "cooldown" ? "on cooldown" : "+0.25 SOL"}, trading account ${b.tradingAccount === "cooldown" ? "on cooldown" : "+50 test USDC"}`);
  });
}

async function launchToken(e: Event) {
  e.preventDefault();
  const name = ($("lName") as HTMLInputElement).value.trim(), symbol = ($("lSym") as HTMLInputElement).value.trim().toUpperCase();
  const dev = parseFloat(($("lDev") as HTMLInputElement).value) || 0;
  const { windowSlots, capBps } = launchWindow(NETWORK, Number(($("lWin") as HTMLSelectElement).value));
  const description = ($("lDesc") as HTMLTextAreaElement).value.trim();
  const file = ($("lImg") as HTMLInputElement).files?.[0];
  if (!name || !symbol) return;
  await guarded("Launch", async () => {
    let uri = "";
    if (file || description) {
      if (file && file.size > 1024 * 1024) throw new Error("Image is limited to 1 MB.");
      const image = file
        ? await new Promise<string>((ok, fail) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = fail; r.readAsDataURL(file); })
        : undefined;
      const res = await fetch(`${RELAYER}/v1/metadata`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, symbol, description, image }) });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message ?? body.code);
      uri = body.uri;
      log(`Metadata stored: ${uri}`);
    }
    const mint = Keypair.generate();
    const curve = pda([enc("curve"), mint.publicKey.toBuffer()], launch.programId);
    const sig = await launch.methods
      .createToken({ name, symbol, uri, devBuyLamports: new BN(Math.floor(dev * LAMPORTS_PER_SOL)), windowSlots: new BN(windowSlots), capBps })
      .accountsPartial({
        creator: wallet.publicKey, global: GLOBAL, mint: mint.publicKey, curve,
        curveTokenVault: getAssociatedTokenAddressSync(mint.publicKey, curve, true),
        devLockVault: pda([enc("dev_lock"), mint.publicKey.toBuffer()], launch.programId),
        feeRecipient: st.global.feeRecipient, insuranceRecipient: st.global.insuranceRecipient,
        metadata: pda([enc("metadata"), METAPLEX.toBuffer(), mint.publicKey.toBuffer()], METAPLEX), tokenMetadataProgram: METAPLEX,
        tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
      })
      .signers([mint]).rpc();
    log(windowSlots ? `Launched $${symbol}: deposits are open for about ${countdown(BigInt(windowSlots))}` : `Launched $${symbol}`, sig);
    if (PERPS && windowSlots) log(`The $${symbol} perp market opens after the opening batch crosses.`);
    if (PERPS && windowSlots === 0) {
      const sig2 = await perps.methods.createMarket()
        .accountsPartial({ payer: wallet.publicKey, curve, market: marketPda(perps.programId, mint.publicKey), systemProgram: SystemProgram.programId })
        .rpc();
      log(`Opened the $${symbol} perp market`, sig2);
    }
    st.selected = mint.publicKey;
    st.hist = [];
    (e.target as HTMLFormElement).reset();
    ($("lDev") as HTMLInputElement).value = "0.05";
    await loadCurves();
  });
}

function tradeAccounts(mint: PublicKey) {
  const curve = pda([enc("curve"), mint.toBuffer()], launch.programId);
  return {
    trader: wallet.publicKey, global: GLOBAL, mint, curve,
    curveTokenVault: getAssociatedTokenAddressSync(mint, curve, true),
    traderTokenAccount: getAssociatedTokenAddressSync(mint, wallet.publicKey),
    feeRecipient: st.global.feeRecipient, insuranceRecipient: st.global.insuranceRecipient,
    tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  };
}

/** Raydium CPMM swap for graduated tokens; wraps and unwraps SOL around it. */
async function raydiumSwap(mint: PublicKey, buying: boolean, amountIn: bigint) {
  const k = poolKeys(mint, st.pool && st.selected?.equals(mint) ? st.pool.addr : await resolvePool(mint, null));
  const me = wallet.publicKey;
  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, me), tok = getAssociatedTokenAddressSync(mint, me);
  const data = Buffer.alloc(24);
  SWAP_BASE_INPUT.copy(data, 0);
  data.writeBigUInt64LE(amountIn, 8);
  data.writeBigUInt64LE(1n, 16);
  const [inAcc, outAcc, inVault, outVault, inMint, outMint] = buying
    ? [wsol, tok, k.solVault, k.tokenVault, NATIVE_MINT, mint]
    : [tok, wsol, k.tokenVault, k.solVault, mint, NATIVE_MINT];
  const swap = new TransactionInstruction({
    programId: CPMM,
    keys: [
      { pubkey: me, isSigner: true, isWritable: false },
      { pubkey: k.authority, isSigner: false, isWritable: false },
      { pubkey: AMM_CONFIG, isSigner: false, isWritable: false },
      { pubkey: k.pool, isSigner: false, isWritable: true },
      { pubkey: inAcc, isSigner: false, isWritable: true },
      { pubkey: outAcc, isSigner: false, isWritable: true },
      { pubkey: inVault, isSigner: false, isWritable: true },
      { pubkey: outVault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: inMint, isSigner: false, isWritable: false },
      { pubkey: outMint, isSigner: false, isWritable: false },
      { pubkey: k.observation, isSigner: false, isWritable: true },
    ],
    data,
  });
  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(me, wsol, me, NATIVE_MINT),
    createAssociatedTokenAccountIdempotentInstruction(me, tok, me, mint),
  );
  if (buying) tx.add(SystemProgram.transfer({ fromPubkey: me, toPubkey: wsol, lamports: amountIn }), createSyncNativeInstruction(wsol));
  tx.add(swap, createCloseAccountInstruction(wsol, me, me));
  return provider.sendAndConfirm(tx);
}

async function buy() {
  const sol = parseFloat(($("solIn") as HTMLInputElement).value) || 0;
  if (!st.selected || sol <= 0) return;
  if (inWindow(st.curve) && st.slot < bn(st.curve.windowEndSlot)) return log("This launch is in its opening window: deposit instead.");
  if (st.curve?.complete && !st.curve.migrated) return log("Sold out; buying reopens on Raydium in a moment.");
  if (st.curve?.migrated) {
    return guarded("Buy", async () => {
      const sig = await raydiumSwap(st.selected!, true, BigInt(Math.floor(sol * LAMPORTS_PER_SOL)));
      log(`Bought on Raydium with ${sol} SOL`, sig);
    });
  }
  await guarded("Buy", async () => {
    const sig = await launch.methods.buy(new BN(Math.floor(sol * LAMPORTS_PER_SOL)), new BN(1)).accountsPartial(tradeAccounts(st.selected!)).rpc();
    log(`Bought with ${sol} SOL`, sig);
  });
}

async function sellAll() {
  if (!st.selected || st.walletTokens <= 0) return;
  if (inWindow(st.curve) && st.slot < bn(st.curve.windowEndSlot)) return log("This launch is in its opening window: trading opens when it closes.");
  if (st.curve?.complete && !st.curve.migrated) return log("Sold out; selling reopens on Raydium in a moment.");
  if (st.curve?.migrated) {
    return guarded("Sell", async () => {
      const sig = await raydiumSwap(st.selected!, false, BigInt(Math.round(st.walletTokens * 1e6)));
      log(`Sold ${st.walletTokens.toLocaleString()} tokens on Raydium`, sig);
    });
  }
  await guarded("Sell", async () => {
    const sig = await launch.methods.sell(new BN(Math.floor(st.walletTokens * 1e6)), new BN(1)).accountsPartial(tradeAccounts(st.selected!)).rpc();
    log(`Sold ${st.walletTokens.toLocaleString()} tokens`, sig);
  });
}

/** Adds the typed SOL to this wallet's deposit in the selected launch's opening batch. */
async function depositOpen() {
  const mint = st.selected, c = st.curve;
  if (!mint || !c) return;
  const lamports = typedLamports();
  const min = MAINNET ? MIN_DEPOSIT_LAMPORTS.mainnet : MIN_DEPOSIT_LAMPORTS.devnet;
  if (lamports < min) return log(`The smallest deposit is ${solText(min)}.`);
  await guarded("Deposit", async () => {
    const curve = pda([enc("curve"), mint.toBuffer()], launch.programId);
    const step = st.myDeposit && !st.myDeposit.claimed ? (st.myDeposit.limitStep ?? OPENING_NO_LIMIT_STEP) : pickedLimitStep();
    const method = step === OPENING_NO_LIMIT_STEP
      ? launch.methods.depositOpen(new BN(lamports.toString()))
      : launch.methods.depositOpenLimit(new BN(lamports.toString()), step);
    const sig = await method
      .accountsPartial({
        buyer: wallet.publicKey, global: GLOBAL, mint, curve, deposit: depositPda(mint, wallet.publicKey),
        buyerTokenAccount: getAssociatedTokenAddressSync(mint, wallet.publicKey),
        tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
      })
      .rpc();
    const capped = step === OPENING_NO_LIMIT_STEP ? "" : `, paying at most ${limitText(step)} the launch price on average`;
    log(`Deposited ${solText(lamports)} into the $${c.symbol} opening batch${capped}`, sig);
  });
}

/** Crosses a batch whose window is over (anyone may; the next trade or the keeper would too). */
async function crossOpen() {
  const mint = st.selected;
  if (!mint) return;
  await guarded("Cross", async () => {
    const sig = await launch.methods.crossOpen()
      .accountsPartial({
        global: GLOBAL, curve: pda([enc("curve"), mint.toBuffer()], launch.programId),
        feeRecipient: st.global.feeRecipient, insuranceRecipient: st.global.insuranceRecipient,
      })
      .rpc();
    log("Crossed the opening batch", sig);
  });
}

/** Pays this wallet's share of a crossed batch: its tokens and the SOL the cross didn't spend. */
async function claimOpen() {
  const mint = st.selected;
  if (!mint) return;
  await guarded("Claim", async () => {
    const curve = pda([enc("curve"), mint.toBuffer()], launch.programId);
    const sig = await launch.methods.claimOpen()
      .accountsPartial({
        caller: wallet.publicKey, global: GLOBAL, curve, deposit: depositPda(mint, wallet.publicKey), buyer: wallet.publicKey,
        curveTokenVault: getAssociatedTokenAddressSync(mint, curve, true),
        buyerTokenAccount: getAssociatedTokenAddressSync(mint, wallet.publicKey),
        feeRecipient: st.global.feeRecipient, insuranceRecipient: st.global.insuranceRecipient, tokenProgram: TOKEN_PROGRAM_ID,
      })
      // The claim pays into the wallet's token account, which may have been closed since the deposit.
      .preInstructions([createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, getAssociatedTokenAddressSync(mint, wallet.publicKey), wallet.publicKey, mint)])
      .rpc();
    log("Claimed your opening batch tokens and refund", sig);
  });
}

/** Moves the creator's batch share into the dev lock and refunds the unspent part of the dev buy. */
async function claimOpenDev() {
  const mint = st.selected;
  if (!mint) return;
  await guarded("Claim", async () => {
    const curve = pda([enc("curve"), mint.toBuffer()], launch.programId);
    const sig = await launch.methods.claimOpenDev()
      .accountsPartial({
        caller: wallet.publicKey, global: GLOBAL, curve, creator: wallet.publicKey,
        curveTokenVault: getAssociatedTokenAddressSync(mint, curve, true), devLockVault: pda([enc("dev_lock"), mint.toBuffer()], launch.programId),
        feeRecipient: st.global.feeRecipient, insuranceRecipient: st.global.insuranceRecipient, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();
    log("Claimed the creator's opening batch share into the dev lock", sig);
  });
}

/** Opens the perp market of a launch whose batch has crossed (anyone may pay for it). */
async function openMarket() {
  const mint = st.selected;
  if (!mint || !PERPS) return;
  await guarded("Open market", async () => {
    const sig = await perps.methods.createMarket()
      .accountsPartial({
        payer: wallet.publicKey, curve: pda([enc("curve"), mint.toBuffer()], launch.programId),
        market: marketPda(perps.programId, mint), systemProgram: SystemProgram.programId,
      })
      .rpc();
    log("Opened the perp market", sig);
  });
}

/** Builds request_order signed by the trading account, sends it via the relayer, then waits for a keeper fill. */
async function sponsoredOrder(side: number, kind: number, collateral: number, size: number) {
  const mint = st.selected!;
  const info = await (await fetch(`${RELAYER}/v1/info`)).json();
  const relayer = new PublicKey(info.relayer);
  const market = marketPda(perps.programId, mint);
  // Every order carries a price bound: the program refuses 0. It is the fill price right now moved by the user's slippage.
  if (!st.market || !st.curve) throw new Error("Market not loaded yet.");
  const reference = fillPriceQ(side, kind === 1, markQ(st.market, st.curve, st.slot));
  const bps = slippageBps();
  const ix = buildOrderInstruction({
    idl: perpsIdl!, action: kind ? "close" : "open", trader: trader.publicKey, payer: relayer, mint, side: side as 0 | 1, usdcMint: st.usdcMint!,
    collateral: BigInt(Math.round(collateral * USDC)), sizeUsd: BigInt(Math.round(size * USDC)), coders: perpsCoder,
    referencePriceQ64: reference, slippageBps: bps,
  });
  log(`${kind ? "Close" : "Open"} price limit ${qToSolPerToken(acceptablePrice(side as 0 | 1, kind ? "close" : "open", reference, bps)).toExponential(3)} SOL (${bps / 100}% slippage)`);
  const body = await relay([ix], info, relayer, "a relayed order");
  log(`Relayer sponsored ${kind ? "close" : "open"} order (paid ${(Number(body.spentLamports) / LAMPORTS_PER_SOL).toFixed(4)} SOL)`, body.signature);
  for (let i = 0; i < 40; i++) {
    await sleep(3_000);
    if (!(await connection.getAccountInfo(orderPda(market, side)))) { log(`Keeper filled the ${kind ? "close" : "open"} order`); return; }
  }
  log("Still waiting for a keeper. Is it running?");
}

/** Takes an ADL payout credited to a flat position (claim_settlement), re-creating the USDC account first; sent via the relayer. */
async function sponsoredClaim(side: 0 | 1) {
  const mint = st.selected!;
  const info = await (await fetch(`${RELAYER}/v1/info`)).json();
  const relayer = new PublicKey(info.relayer);
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(relayer, getAssociatedTokenAddressSync(st.usdcMint!, trader.publicKey), trader.publicKey, st.usdcMint!),
    buildClaimSettlementInstruction({ idl: perpsIdl!, trader: trader.publicKey, mint, side, usdcMint: st.usdcMint!, coders: perpsCoder }),
  ];
  const body = await relay(ixs, info, relayer, "a relayed claim");
  log("Claimed the ADL payout", body.signature);
}

/** Signs `ixs` with the trading account and sends them through the relayer (which pays the fee), retrying while it is busy. */
async function relay(ixs: TransactionInstruction[], info: any, relayer: PublicKey, what: string): Promise<any> {
  let body: any;
  for (let attempt = 0; ; attempt++) {
    const tx = new Transaction({ feePayer: relayer, recentBlockhash: (await connection.getLatestBlockhash()).blockhash }).add(...ixs);
    // The relayer may ask for a small USDC sponsorship fee to its treasury.
    if (info.feeRecovery && BigInt(info.feeRecovery.minAmount) > 0n) {
      tx.add(createTransferInstruction(
        getAssociatedTokenAddressSync(st.usdcMint!, trader.publicKey), new PublicKey(info.feeRecovery.treasury), trader.publicKey,
        BigInt(info.feeRecovery.minAmount),
      ));
    }
    guardTx(what);
    tx.partialSign(trader);
    const r = await fetch(`${RELAYER}/v1/sponsor`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction: tx.serialize({ requireAllSignatures: false }).toString("base64") }) });
    body = await r.json();
    if (r.ok) break;
    if (body.code !== "rpc_busy" || attempt >= 4) throw new Error(`relayer refused: ${body.code} ${body.message ?? ""}`);
    await sleep(8_000);
  }
  return body;
}

async function openPosition() {
  const col = parseFloat(($("col") as HTMLInputElement).value) || 0;
  const size = col * parseFloat(($("lev") as HTMLInputElement).value);
  await guarded("Open", () => sponsoredOrder(st.side, 0, col, Math.floor(size * 100) / 100));
}

/** Claims one creator-fee stream with the connected wallet, signed like launches and buys. Amounts are re-read first. */
async function claimFees(mint: PublicKey, stream: "sol" | "usdc") {
  await guarded(`Claim ${stream === "sol" ? "SOL" : "USDC"} fees`, async () => {
    const curve = pda([enc("curve"), mint.toBuffer()], launch.programId);
    if (stream === "usdc" && !PERPS) throw new Error("Perps are not part of this release.");
    const market = PERPS ? marketPda(perps.programId, mint) : null;
    const [cI, mI] = await connection.getMultipleAccountsInfo(market ? [curve, market] : [curve]);
    if (!cI) throw new Error("Curve not found.");
    const c = launch.coder.accounts.decode("curve", cI.data);
    if (!c.creator.equals(wallet.publicKey)) throw new Error("Only the creator's wallet can claim.");
    const m = mI ? decodeMarket(perpsCoder, mI.data) : null;
    const v = feeView(feeInput(c, m), nowS()).streams.find((s) => s.key === stream);
    if (!v) throw new Error("This token has no perp market.");
    if (!v.canClaim) throw new Error("Nothing to claim yet.");
    let sig: string;
    if (stream === "sol") {
      sig = await launch.methods.claimCreatorFees().accountsPartial({ creator: wallet.publicKey, curve }).rpc();
    } else {
      if (!st.usdcMint) throw new Error("USDC mint not loaded yet. Try again in a moment.");
      const creatorUsdc = getAssociatedTokenAddressSync(st.usdcMint, wallet.publicKey);
      sig = await perps.methods.claimCreatorFees()
        .accountsPartial({ creator: wallet.publicKey, vault: VAULT, vaultUsdc: VAULT_USDC, market, creatorUsdc, tokenProgram: TOKEN_PROGRAM_ID, curve })
        .preInstructions([createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, creatorUsdc, wallet.publicKey, st.usdcMint)])
        .rpc();
    }
    log(`Claimed ${v.claimable} of creator fees from $${c.symbol}`, sig);
    await loadCurves();
  });
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
$("faucet").addEventListener("click", faucet);
$("launch").addEventListener("submit", launchToken);
$("buy").addEventListener("click", buy);
$("sell").addEventListener("click", sellAll);
$("oDeposit").addEventListener("click", depositOpen);
setHtml($("oLimit"), LIMIT_OPTIONS.map((o) => `<option value="${o.step}">${esc(o.label)}</option>`).join(""));
$("oLimit").addEventListener("change", renderOpening);
$("oCross").addEventListener("click", crossOpen);
$("oClaim").addEventListener("click", claimOpen);
$("oClaimDev").addEventListener("click", claimOpenDev);
$("oMarket").addEventListener("click", openMarket);
$("oIn").addEventListener("input", () => render());
if (PERPS) $("open").addEventListener("click", openPosition);
$("pos").addEventListener("click", (e) => {
  const side = (e.target as HTMLElement).closest("[data-close]")?.getAttribute("data-close");
  if (side !== null && side !== undefined) guarded("Close", () => sponsoredOrder(Number(side), 1, 0, 0));
  const settle = (e.target as HTMLElement).closest("[data-settle]")?.getAttribute("data-settle");
  if (settle !== null && settle !== undefined) guarded("Claim ADL payout", () => sponsoredClaim(Number(settle) as 0 | 1));
});
const onClaim = (e: Event) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-claim]");
  if (b) void claimFees(new PublicKey(b.dataset.mint!), b.dataset.claim as "sol" | "usdc");
};
$("feesBody").addEventListener("click", onClaim);
$("mine").addEventListener("click", (e) => {
  onClaim(e);
  const mint = (e.target as HTMLElement).closest("[data-pick]")?.getAttribute("data-pick");
  if (!mint) return;
  st.selected = new PublicKey(mint);
  st.hist = [];
  $("pos").innerHTML = "";
  renderMarkets();
  tick().catch(() => {});
});
$("markets").addEventListener("click", (e) => {
  const mint = (e.target as HTMLElement).closest("[data-mint]")?.getAttribute("data-mint");
  if (!mint) return;
  st.selected = new PublicKey(mint);
  st.hist = [];
  $("pos").innerHTML = "";
  renderMarkets();
  tick().catch(() => {});
});
let paperUi: ReturnType<typeof createPaperUi> | null = null;
const setMode = (m: "perp" | "spot" | "paper") => {
  st.mode = m === "paper" ? st.mode : m;
  for (const b of Array.from(document.querySelectorAll("[data-mode]"))) b.setAttribute("aria-pressed", String(b.getAttribute("data-mode") === m));
  ($("perpBox") as HTMLElement).hidden = m !== "perp" || !PERPS;
  ($("spotBox") as HTMLElement).hidden = m !== "spot";
  ($("paperBox") as HTMLElement).hidden = m !== "paper";
  paperUi?.setVisible(m === "paper");
};
for (const b of Array.from(document.querySelectorAll("[data-mode]"))) b.addEventListener("click", () => setMode(b.getAttribute("data-mode") as "perp" | "spot" | "paper"));
const setSide = (s: 0 | 1) => { st.side = s; $("sLong").setAttribute("aria-pressed", String(s === 0)); $("sShort").setAttribute("aria-pressed", String(s === 1)); render(); };
$("sLong").addEventListener("click", () => setSide(0));
$("sShort").addEventListener("click", () => setSide(1));
for (const id of PERPS ? ["col", "lev", "solIn", "slip"] : ["solIn"]) $(id).addEventListener("input", () => render());
if (PERPS) new ResizeObserver(() => drawChart()).observe($("chart"));
else setMode("spot");

async function loop() {
  let n = 0;
  for (;;) {
    try {
      if (n % 5 === 0) await loadCurves();
      await tick();
    } catch (e) {
      if (!/429/.test(String(e))) console.warn(e);
    }
    n++;
    await sleep(TICK_MS);
  }
}
log(PERPS
  ? `Devnet wallet ${short(wallet.publicKey)} and trading account ${short(trader.publicKey)} live in this browser only. Connect a wallet to sign with your own.`
  : `Devnet wallet ${short(wallet.publicKey)} lives in this browser only. Connect a wallet to sign with your own.`);
if (PERPS) $("backup").addEventListener("click", backupTradingKey);
if (MAINNET) { ($("faucet") as HTMLElement).hidden = true; log("Mainnet: connect your wallet to launch or trade. Back up the trading key before depositing."); }
$("connect").addEventListener("click", () => void connectWallet().catch((e) => log(`Wallet: ${(e as Error).message}`)));
loop();

// ---------------------------------------------------------------------------
// Social layer: feed, leaderboard, profiles, copy trading. Signs with the connected
// wallet when there is one, else the local devnet key (never on mainnet).
// ---------------------------------------------------------------------------
const socialSigner: Signer = {
    address: () => wallet.publicKey.toBase58(),
    async signMessage(msg) {
      if (external) {
        const f = external.wallet.features["solana:signMessage"];
        if (!f) throw new Error(`${external.name} cannot sign messages. Try another wallet.`);
        const [{ signature }] = await f.signMessage({ account: external.account, message: msg });
        return signature as Uint8Array;
      }
      if (MAINNET) throw new Error("Connect a wallet first.");
      return ed25519.sign(msg, localWallet.secretKey.slice(0, 32));
    },
    async signTransaction(bytes) {
      const tx = VersionedTransaction.deserialize(bytes);
      return (await signerWallet.signTransaction(tx)).serialize();
    },
  };
const social = mountSocial($("social"), $("tabs"), {
  mainnet: MAINNET,
  /** Read-only creator-fee card on the token risk page. */
  async tokenExtra(mint) {
    const key = new PublicKey(mint);
    await perpsReady;
    const [cI, mI] = await connection.getMultipleAccountsInfo([pda([enc("curve"), key.toBuffer()], launch.programId), ...(PERPS ? [marketPda(perps.programId, key)] : [])]);
    if (!cI) return null;
    const c = launch.coder.accounts.decode("curve", cI.data);
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML = `<h3>Creator fees</h3><div class="fees" style="margin-top:8px">${feesHtml(c, PERPS && mI ? decodeMarket(perpsCoder, mI.data) : null, false)}</div>`;
    return card;
  },
  explorer: (sig) => `https://explorer.solana.com/tx/${encodeURIComponent(sig)}${NET.cluster}`,
  signer: socialSigner,
}, (name) => { ($("trade") as HTMLElement).hidden = name !== "trade"; });

// PAPER perps (simulation): on when perps are off (launch-only) and the social backend has the paper API, or with ?paper=1.
// ?paper=1 forces it on a full build (devnet comparison with the real perps).
const PAPER_FORCED = params.get("paper") === "1";
void (async () => {
  if (!PAPER_FORCED && (PERPS || !(await probePaper()))) return;
  paperUi = createPaperUi({ signer: socialSigner, getMint: () => st.selected?.toBase58() ?? null });
  document.documentElement.classList.add("paper");
  $("modeSeg").classList.add("three");
  $("paperBox").append(paperUi.ticket);
  $("paperPosHost").append(paperUi.posCard);
  social.addPaperTab((box, live, again) => paperUi!.tabView(box, live, again));
  paperUi.start();
})();
void social;
