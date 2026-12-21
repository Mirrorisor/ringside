/**
 * Ringside private positions: devnet pilot page. Not loaded by the paper-only build (vite.config.ts drops this entry when VITE_PAPER_ONLY is on).
 * Everything secret (signature-derived keys, position secrets, witnesses) lives in this tab's memory only and is never logged, stored or sent:
 * proofs are made here, and only proofs and public values reach the RPC.
 */
import "../polyfills";
import { AnchorProvider, type Idl } from "@coral-xyz/anchor";
import { Connection, PublicKey, Transaction, TransactionMessage, VersionedTransaction, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync, unpackAccount } from "@solana/spl-token";
import {
  signInMessageV1, signInMessageV2, viewKeyFingerprint, deriveKeys, positionSecrets, commitment, sealMemo, openMemo, sealShare, openShare, viewPublicKey, openWitness, refreshWitness, settleWitness, prove, terminateProver,
  payout, rangeAround, accruedFundingIndex, bandNear, rangeOnGrid, openOk, zkProgram, marketPda, accountPda, requestOpenIx, refreshIx, requestCloseIx, settleIx, closeAccountIx, fillOpenIx, fillCloseIx, withdrawClaimIx, claimPda, type ZkProgram, type ProverFiles, type Circuit,
} from "../../src/zk/index";
import { sealHash, thesisNonce } from "../../src/zk/thesisseal";
import idl from "../../../target/idl/ringside_zk_perps.json";
import { SELF_FILL_FINAL_ERRORS, initialState, marketIdsToRead, marketListed, openPreview, positionView, randomAccountId, reduce, sameSignature, socialCoin, type ChainAccount, type ConfirmKind, type Event as PageEvent, type KeySet, type MarketView, type ScanEntry, type State, type Status } from "./state";
import { mount, type FaucetView } from "./view";
import { COPY } from "../../src/zk/page/copy";
import { friendlyError, priceErrorCodes, priceUnavailableCodes } from "../../src/zk/page/errors";
import { createSocialApi, createViewKeyPublisher, initialSocial, parseShareTarget, reduceSocial, type ReceivedShare, type SocialEvent, type SocialState } from "../../src/zk/page/social";
import { resolveDomain } from "../../src/zk/page/domain";
import { resolveCluster } from "../../src/zk/page/cluster";
import { endpointGuard, fallbackMarkets, listUpdate, loadMarketsInfo, marketOwnerOk, resolveMarketId } from "../../src/zk/page/markets";
import { pageMark, pagePriceSource, priceAccounts, priceRemaining, closePriceAccess, type PageMark, type PagePriceSource } from "../../src/zk/page/price";
import { programIds } from "../../src/programids";
import { lateOpenFromHistory, forgetLateOpen } from "../../src/zk/page/lateopen";
import { isLateOpen } from "../../src/zk/page/state";
import { PythSolanaReceiver } from "@pythnetwork/pyth-solana-receiver";
import { requestTime } from "../../src/zk/filltarget";
import { proxyHermes, pythSelfFill, type FillChain, type ReceiverLike } from "../../src/zk/page/pythfill";
import { liveLeftovers, recoverLeftovers } from "../../src/zk/page/pythleftovers";
// The faucet client (and the claim message from src/zk/faucet.ts) is imported here, in the pilot entry only: the paper-only app never loads this file.
import { createFaucetClient, FaucetClientError, resolveFaucetBase } from "../../src/zk/page/faucet";

// CR-14: build-time cluster (VITE_ZK_CLUSTER), devnet unless the build sets mainnet.
// @ts-ignore Vite replaces this literal expression at build time
const clusterSetting = resolveCluster(import.meta.env.VITE_ZK_CLUSTER as string | undefined);
const CLUSTER = clusterSetting.cluster;
const CHAIN = clusterSetting.chain;
const POLL_MS = 4000;
const RETRY_AFTER_MS = 60_000;

// ---- config -----------------------------------------------------------------------------------------------------------------
// Read import.meta.env literally: Vite only substitutes that exact expression at build time.
// @ts-ignore Vite replaces these literal expressions at build time
const cfg = { programId: (import.meta.env.VITE_ZK_PROGRAM_ID ?? "").trim() as string, rpc: (import.meta.env.VITE_ZK_RPC ?? "").trim() as string, market: (import.meta.env.VITE_ZK_MARKET ?? "").trim() as string };
const missing: string[] = (["VITE_ZK_PROGRAM_ID", "VITE_ZK_RPC", "VITE_ZK_MARKET"] as const).filter((k) => !cfg[{ VITE_ZK_PROGRAM_ID: "programId", VITE_ZK_RPC: "rpc", VITE_ZK_MARKET: "market" }[k] as keyof typeof cfg]);
let programId: PublicKey | null = null;
try { if (cfg.programId) programId = new PublicKey(cfg.programId); } catch { missing.push("VITE_ZK_PROGRAM_ID"); }
// The market authority this build trusts (it posts the marks and decides payouts). Optional; when set, the page opens positions only on markets it runs.
// @ts-ignore Vite replaces this literal expression at build time
let expectedAuthority = ((import.meta.env.VITE_ZK_AUTHORITY ?? "") as string).trim();
try { if (expectedAuthority) expectedAuthority = new PublicKey(expectedAuthority).toBase58(); } catch { missing.push("VITE_ZK_AUTHORITY"); }
// Social service (public positions, theses). Same-origin /social by default; VITE_ZK_SOCIAL overrides; "off" disables the social sections.
// @ts-ignore Vite replaces this literal expression at build time
const socialCfg = ((import.meta.env.VITE_ZK_SOCIAL ?? "") as string).trim();
const socialBase = socialCfg === "off" ? "" : (socialCfg || `${location.origin}/social`).replace(/\/+$/, "");
// @ts-ignore Vite replaces this literal expression at build time
const coin = (((import.meta.env.VITE_ZK_COIN ?? "") as string).trim() || "SOL").toUpperCase();
// Faucet (keeper service, proxied at /zk-faucet): same origin by default; VITE_ZK_FAUCET overrides; "off" hides it. Only "off", a same-origin path or an
// https: URL is accepted; anything else hides the faucet card and logs one console error.
// @ts-ignore Vite replaces this literal expression at build time
const faucetCfg = ((import.meta.env.VITE_ZK_FAUCET ?? "") as string).trim();
const faucetResolved = resolveFaucetBase(faucetCfg, location.origin);
const faucetBase = faucetResolved.base;
if (faucetResolved.error) console.error(faucetResolved.error);
// Markets: from the social service's /zk/markets (ZK_MARKETS), else VITE_ZK_MARKET alone. VITE_ZK_MARKET is only required when there is no social service to ask.
const fallback = fallbackMarkets(cfg.market, coin);
if (cfg.market && !fallback.length) missing.push("VITE_ZK_MARKET");
if (!cfg.market && !socialBase) missing.push("VITE_ZK_MARKET");
// The domain the unlock text and the view-key text name. Pinned at build time for production (VITE_RINGSIDE_DOMAIN, see docs/zk-devnet.md): it must never
// change while positions are open, because the keys come from a signature over it. Unset (dev only): this page's own host.
// @ts-ignore Vite replaces this literal expression at build time
const pinnedDomain = ((import.meta.env.VITE_RINGSIDE_DOMAIN ?? "") as string).trim();
const siteDomain = resolveDomain(pinnedDomain, location.host);
const RINGSIDE_DOMAIN_ERROR = `This page is served from ${location.host}, not ${siteDomain.domain}, so it will not sign anything. Open it at https://${siteDomain.domain}.`;
if (!clusterSetting.ok) missing.push("VITE_ZK_CLUSTER");
const configured = missing.length === 0 && programId !== null;

let state: State = initialState({ ok: configured, missing: [...new Set(missing)], markets: fallback });
/** The coin the social service knows the selected market by, or null (a market only found on chain): no feed or thesis call is made for it. */
const currentCoin = (): string | null => socialCoin(state);
const render = mount(document.getElementById("app")!);
let walletLabel = "";
let social: SocialState = initialSocial();
const dispatch = (e: PageEvent) => { state = reduce(state, e); paint(); };
const sdispatch = (e: SocialEvent) => { social = reduceSocial(social, e); paint(); };
let faucet: FaucetView = { enabled: faucetBase !== "", remaining: null, busy: false, notice: null, error: null };
const paint = () => render(state, handlers, walletLabel, { enabled: socialBase !== "" && configured, state: social, coin: currentCoin() }, faucet);

// ---- wallet (Wallet Standard, as in paperonly.ts / main.ts) -------------------------------------------------------------------
type StdAccount = { address: string; publicKey: Uint8Array };
type StdWallet = { name: string; features: Record<string, any>; chains: string[] }; // eslint-disable-line @typescript-eslint/no-explicit-any
const registered: StdWallet[] = [];
const register = (...ws: StdWallet[]) => { for (const w of ws) if (!registered.includes(w)) registered.push(w); return () => {}; };
window.addEventListener("wallet-standard:register-wallet", (e: Event) => (e as CustomEvent).detail?.({ register }));
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));
const usable = () => registered.filter((w) => "standard:connect" in w.features && "solana:signMessage" in w.features && "solana:signTransaction" in w.features && w.chains.some((c) => c.startsWith("solana:")));

let external: { wallet: StdWallet; account: StdAccount; owner: PublicKey } | null = null;
// In-memory only. Lost on reload or disconnect; positions come back from the chain by signing in again.
type KeyMaterial = { masterSecret: bigint; memoKey: Uint8Array; viewSecret: Uint8Array };
let keys: KeyMaterial | null = null;
// The v1 key set (OC-03): derived only when the user clicks "Recover positions opened before 16 Dec", never by sign-in. Positions found under it keep
// keySet "v1"; every action on a position uses the key set that decrypted its memo. New opens always use `keys` (v2).
let keysV1: KeyMaterial | null = null;
const keysFor = (set: KeySet): KeyMaterial => { const k = set === "v1" ? keysV1 : keys; if (!k) throw new Error("Sign in again to use this position."); return k; };

let connection: Connection | null = null;
let program: ZkProgram | null = null;
function chainSetup() {
  if (!configured || !programId || !external) throw new Error("Not configured or no wallet.");
  if (program && connection) return { connection, program };
  connection = new Connection(cfg.rpc, { commitment: "confirmed" });
  const adapter = {
    get publicKey() { return external!.owner; },
    async signTransaction<T extends Transaction>(tx: T): Promise<T> { return (await signTx(tx)) as T; },
    async signAllTransactions<T extends Transaction>(txs: T[]): Promise<T[]> { const out: T[] = []; for (const t of txs) out.push((await signTx(t)) as T); return out; },
  };
  program = zkProgram(new AnchorProvider(connection, adapter as never, { commitment: "confirmed" }), programId, idl as unknown as Idl);
  return { connection, program };
}
async function signTx(tx: Transaction): Promise<Transaction> {
  if (!external) throw new Error("Connect a wallet first.");
  const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  const [{ signedTransaction }] = await external.wallet.features["solana:signTransaction"].signTransaction({ account: external.account, transaction: bytes, chain: CHAIN });
  return Transaction.from(signedTransaction);
}
async function send(ixs: TransactionInstruction[]): Promise<string> {
  const { connection: conn } = chainSetup();
  const tx = new Transaction().add(...ixs);
  tx.feePayer = external!.owner;
  const bh = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = bh.blockhash;
  const signed = await signTx(tx);
  const sig = await conn.sendRawTransaction(signed.serialize(), { skipPreflight: false });
  const res = await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
  if (res.value.err) throw new Error("The transaction failed on chain.");
  return sig;
}

// ---- proving files (fetched once, kept as bytes in memory) --------------------------------------------------------------------
const fileCache = new Map<Circuit, ProverFiles>();
async function files(c: Circuit): Promise<ProverFiles> {
  const hit = fileCache.get(c);
  if (hit) return hit;
  const get = async (n: string) => {
    const r = await fetch(`./zk/${n}`);
    if (!r.ok) throw new Error(`Proving file ${n} is missing on this server (run npm run zk:artifacts).`);
    return new Uint8Array(await r.arrayBuffer());
  };
  const f = { wasm: await get(`${c}.wasm`), zkey: await get(`${c}_final.zkey`) };
  fileCache.set(c, f);
  return f;
}

// ---- chain reads ----------------------------------------------------------------------------------------------------------------
const big = (x: { toString(): string }) => BigInt(x.toString());
const be32 = (x: bigint) => Uint8Array.from(Buffer.from(x.toString(16).padStart(64, "0"), "hex"));
/* eslint-disable @typescript-eslint/no-explicit-any */
const toMarketView = (m: any): MarketView => ({
  markQ64: big(m.markQ64), fundingIndex: big(m.fundingIndex), maxLev: m.maxLev, maintBps: m.maintBps, maxNotional: big(m.maxNotional), bandBps: m.bandBps,
  tiers: m.tiers.map(big), openFee: big(m.openFee), rangeWidthsBps: [...m.rangeWidthsBps], forfeitPenaltyBps: m.forfeitPenaltyBps,
  closeFee: big(m.closeFee), rangeLifetimeSecs: Number(m.rangeLifetimeSecs), maxRatePerHour: big(m.maxRatePerHour),
  openAccounts: Number(m.openAccounts), minPrivatePositions: Number(m.minPrivatePositions), fillDelaySlots: Number(m.fillDelaySlots),
  openWindowSlots: Number(m.openWindowSlots), priceKind: Object.keys(m.priceSource ?? {})[0],
});
const toChain = (pk: PublicKey, a: any): ChainAccount => ({
  account: pk.toBase58(), accountId: big(a.accountId), status: Object.keys(a.status)[0] as Status, collateral: big(a.collateral), openFeePaid: big(a.openFeePaid),
  entryQ64: big(a.entryQ64), lo: big(a.lo), hi: big(a.hi), rangeExpiry: Number(a.rangeExpiry), outOfRangeSince: big(a.outOfRangeSince), graceSlots: big(a.graceSlots),
  closeMarkQ64: big(a.closeMarkQ64), closedTs: Number(a.closedTs), closeFee: big(a.closeFee), fundingSnapshot: big(a.fundingSnapshot), closeIndex: big(a.closeIndex),
  maxPayoutMult: a.maxPayoutMult, forfeitPenaltyBps: a.forfeitPenaltyBps, claimWindowSecs: Number(a.claimWindowSecs), settleWindowSecs: Number(a.settleWindowSecs),
  requestSlot: big(a.requestSlot), rangeLifetimeSecs: Number(a.rangeLifetimeSecs), seq: big(a.seq),
});
const marketKey = (id: number = state.marketId) => marketPda(programId!, id);
// /zk/markets entries whose address is not this program's market PDA for their id are dropped. One guard for the page's whole life, so its
// "already logged" memory survives the minute retries: each bad entry is logged once, not every minute.
const marketGuard = programId ? endpointGuard((id) => marketKey(id).toBase58(), (m) => console.warn(m)) : undefined;
/**
 * Reads a market and prices it. A Pyth-priced market's mark is the price in its feed account (read after the market, and the slot after that, so
 * `now` is never older than the price); `mark` says whether a trade can be priced now. When it cannot, the view keeps the last good mark shown.
 */
async function readMarket(id: number = state.marketId): Promise<{ raw: any; view: MarketView; slot: number; now: number; source: PagePriceSource; mark: PageMark }> {
  const { connection: conn, program: p } = chainSetup();
  const raw = await (p.account as any).zkMarket.fetch(marketKey(id));
  const source = pagePriceSource(raw);
  const [feeds, slot] = await Promise.all([
    priceAccounts(source).length ? conn.getMultipleAccountsInfo(priceAccounts(source), "confirmed") : Promise.resolve([]),
    conn.getSlot("confirmed"),
  ]);
  let now = Math.floor(Date.now() / 1000);
  try { const t = await conn.getBlockTime(slot); if (t) now = t; } catch { /* newest slot may have no time yet */ }
  const view = toMarketView(raw);
  const mark = pageMark(source, view.markQ64, feeds[0], now);
  view.markQ64 = mark.ok ? mark.markQ64 : source.kind === "pyth" ? (state.views[id]?.markQ64 ?? 0n) : view.markQ64;
  return { raw, view, slot, now, source, mark };
}
/** The market read, refused with plain copy when its price cannot price a trade right now. */
const priced = <T extends { mark: PageMark }>(m: T): T => { if (!m.mark.ok) throw new Error(m.mark.message); return m; };

const unlistedMarkets = new Map<string, number | null>(); // market address -> verified id (null: not a market of this program)
const unlistedFailed = new Map<string, number>(); // market address -> when its last read failed (ms); not asked again for 60 s
const commitmentOk = new Map<string, boolean>(); // account -> memo matches the on-chain commitment (checked once per account)
/** Recover this wallet's positions from the chain alone: every account the wallet owns in this program (one scan, all markets), memo opened with the memo key. */
async function scan(): Promise<ScanEntry[]> {
  const { program: p } = chainSetup();
  const ids = new Map<string, number>(state.markets.map((m) => [marketKey(m.id).toBase58(), m.id] as const));
  const all = await (p.account as any).zkAccount.all([{ memcmp: { offset: 8 + 32, bytes: external!.owner.toBase58() } }]);
  const out: ScanEntry[] = [];
  for (const { publicKey, account } of all as { publicKey: PublicKey; account: any }[]) {
    const mk = (account.market as PublicKey).toBase58();
    let marketId = ids.get(mk);
    if (marketId === undefined) {
      // A market missing from the list (its read failed at load, or the list came from the fallback): learn it from the chain so the position is still
      // shown and auto-refreshed. Accepted only if the id read from the account derives back to this very address (the PDA equality is the guard;
      // Anchor's fetch checks the discriminator, not the owner).
      const found = await resolveMarketId(mk, unlistedMarkets,
        async (a) => { const m = await (p.account as any).zkMarket.fetch(new PublicKey(a)); return Number(m.id); },
        (id) => marketKey(id).toBase58(), unlistedFailed);
      if (found === null) continue;
      marketId = found; ids.set(mk, found);
      dispatch({ type: "add-markets", markets: [{ id: found, coin: `#${found}`, address: mk }] });
    }
    const chain = toChain(publicKey, account);
    // A pending close that looks like a late open by its timing may be an ordinary close requested in the same second as the fill: the
    // account's OpenResolved event tells them apart (looked up once per account).
    if (chain.status !== "pendingClose") forgetLateOpen(publicKey);
    if (chain.status === "pendingClose" && isLateOpen(chain, null)) {
      const late = await lateOpenFromHistory(chainSetup().connection, publicKey);
      if (late !== null) chain.lateOpenEvent = late;
    }
    let keySet: KeySet = "v2";
    let memo = openMemo(keys!.memoKey, publicKey, Uint8Array.from(account.memo));
    if (!memo && keysV1) { memo = openMemo(keysV1.memoKey, publicKey, Uint8Array.from(account.memo)); if (memo) keySet = "v1"; }
    if (memo) {
      const k = publicKey.toBase58();
      if (!commitmentOk.has(k)) {
        const sec = await positionSecrets(keysFor(keySet).masterSecret, publicKey);
        const cm = await commitment(sec.posSecret, memo.side, memo.N, sec.salt);
        commitmentOk.set(k, Buffer.from(be32(cm)).equals(Buffer.from(account.commitment)));
      }
      if (!commitmentOk.get(k)) memo = null; // decrypts but does not match the commitment: not a position this sign-in made
    }
    out.push({ chain, memo, marketId, keySet });
  }
  return out;
}

/** Reads every listed market (the selected one last, so its slot and time are the ones shown); a market that is not on chain is skipped unless it is the selected one. */
async function readMarkets() {
  const ids = marketIdsToRead(state); // empty until the list has loaded: market 0 is never read by default
  if (!ids.length) return;
  const res = await Promise.allSettled(ids.map((id) => readMarket(id)));
  res.forEach((r, i) => { if (r.status === "fulfilled") dispatch({ type: "market", id: ids[i], market: r.value.view, slot: r.value.slot, now: r.value.now }); });
  const last = res[res.length - 1];
  if (last.status === "rejected") throw last.reason;
}

async function poll() {
  if (!external || !keys || state.step === "signing" || state.step === "needs-signin") return;
  try {
    await readMarkets();
    dispatch({ type: "scanned", entries: await scan() });
    void autoRefresh();
    void readClaims();
    void readLeftovers();
  } catch (e) { if (state.step === "scanning") dispatch({ type: "error", message: msg(e) }); }
}

// ---- actions --------------------------------------------------------------------------------------------------------------------
/** A message safe to show: never a secret (secrets are never put into errors), and trimmed. */
const PRICE_CODES = priceErrorCodes(idl as unknown as { errors?: { code: number; name: string }[] });
const UNAVAILABLE_CODES = priceUnavailableCodes(idl as unknown as { errors?: { code: number; name: string }[] });
const msg = (e: unknown) => friendlyError(String((e as Error)?.message ?? e).split("\n")[0].slice(0, 240), PRICE_CODES, UNAVAILABLE_CODES);
const ownerUsdc = (mint: PublicKey) => getAssociatedTokenAddressSync(mint, external!.owner);
const fmaxFor = (maxRate: bigint, lifetime: bigint, slackSecs = 0n) => (maxRate * lifetime) / 3600n + (maxRate * slackSecs) / 3600n;

async function run(label: string, fn: () => Promise<void>) {
  if (state.busy) return;
  dispatch({ type: "busy", label });
  try { await fn(); dispatch({ type: "idle" }); }
  catch (e) { dispatch({ type: "error", message: msg(e) }); }
  await poll();
}

async function doOpen() {
  const marketId = state.marketId; // the market picked when the button was pressed, whatever the picker shows later
  await run("Preparing your position", async () => {
    const { program: p, connection: conn } = chainSetup();
    const owner = external!.owner;
    const m0 = await readMarket(marketId);
    // Before anything is deposited: only a market run by the key this build trusts (VITE_ZK_AUTHORITY).
    if (!marketOwnerOk((m0.raw.authority as PublicKey).toBase58(), expectedAuthority)) throw new Error(COPY.wrongOwner);
    const mint0 = new PublicKey(m0.raw.usdcMint);
    const usdc = ownerUsdc(mint0);
    if (!(await conn.getAccountInfo(usdc))) throw new Error("This wallet has no devnet USDC account for this market's mint.");
    // A fresh random account id (never highest+1: a reused id is a reused address, secret and salt). Retry while the address is taken.
    let accountId = randomAccountId(), account = accountPda(programId!, marketKey(marketId), owner, accountId);
    for (let i = 0; i < 8 && (await conn.getAccountInfo(account)); i++) { accountId = randomAccountId(); account = accountPda(programId!, marketKey(marketId), owner, accountId); }
    if (await conn.getAccountInfo(account)) throw new Error("Could not find a free account address. Try again.");
    // Read the mark as late as possible: the band and range are built around it, and the proof below takes a while.
    const m = priced(await readMarket(marketId));
    if (!marketOwnerOk((m.raw.authority as PublicKey).toBase58(), expectedAuthority)) throw new Error(COPY.wrongOwner);
    dispatch({ type: "market", id: marketId, market: m.view, slot: m.slot, now: m.now });
    if (state.marketId !== marketId) throw new Error("The market changed while preparing. Try again.");
    const o = openPreview(state);
    if (!o.ok) throw new Error(o.reason ?? "The open form is not valid.");
    const mint = new PublicKey(m.raw.usdcMint);
    const { posSecret, salt } = await positionSecrets(keys!.masterSecret, account);
    const side = state.form.side, tierIndex = state.form.tierIndex;
    const band = rangeAround(m.view.markQ64, m.view.bandBps);
    const range = rangeAround(m.view.markQ64, o.widthBps);
    const fmax = fmaxFor(big(m.raw.maxRatePerHour), big(m.raw.rangeLifetimeSecs));
    // The same check the circuit makes, before spending a minute proving: a failing witness would only give an opaque prover error.
    if (!openOk({ side, N: o.N, C: o.C, bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, Fmax: fmax, maintBps: BigInt(m.raw.maintBps), maxLev: BigInt(m.raw.maxLev), maxNotional: big(m.raw.maxNotional) }))
      throw new Error("The proof's safety check would refuse this position at the current price. Lower the leverage or pick a narrower range and try again.");
    const w = await openWitness({
      posSecret, salt, side, N: o.N, C: o.C, account, owner, seq: 0n, paramsVersion: BigInt(m.raw.paramsVersion),
      bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, Fmax: fmax, maintBps: BigInt(m.raw.maintBps), maxLev: BigInt(m.raw.maxLev), maxNotional: big(m.raw.maxNotional),
    });
    const cm = await commitment(posSecret, side, o.N, salt);
    const memo = sealMemo(keys!.memoKey, account, { side, N: o.N, tierIndex, widthBps: o.widthBps });
    dispatch({ type: "busy", label: COPY_PROVING });
    const proof = await prove("open", w, await files("open"));
    // The band and range were built around the mark we read. The program accepts them after a small move (band_near, range_on_grid);
    // if the price moved further while proving, it would refuse. Say so before asking the wallet.
    const m2 = priced(await readMarket(marketId));
    if (!bandNear(m2.view.bandBps, band.lo, band.hi, m2.view.markQ64) || !rangeOnGrid(m2.view.rangeWidthsBps, range.lo, range.hi, m2.view.markQ64))
      throw new Error(COPY.priceMoved);
    dispatch({ type: "busy", label: "Sending to the chain" });
    await send(await requestOpenIx(p, { marketId, owner, accountId, ownerUsdc: usdc, commitment: be32(cm), tierIndex, bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, proof, memo, remaining: priceRemaining(m.source) }));
  });
}
const COPY_PROVING = COPY.proving;

const tried = new Map<string, number>(); // account -> last auto-refresh attempt (ms), so a failing refresh does not spin
async function doRefresh(account: string, manual: boolean) {
  const pos = state.positions.find((p) => p.account === account);
  if (!pos) return;
  if (!manual) tried.set(account, Date.now());
  await run("Refreshing your range", async () => {
    const { program: p } = chainSetup();
    const owner = external!.owner;
    const pk = new PublicKey(account);
    // Read the market and account just before proving: the range is the grid around this mark, i_proof is this funding index.
    const marketId = pos.marketId;
    const m = priced(await readMarket(marketId));
    const a = await (p.account as any).zkAccount.fetch(pk);
    if (Object.keys(a.status)[0] !== "open") throw new Error("This position is no longer open.");
    const { posSecret, salt } = await positionSecrets(keysFor(pos.keySet).masterSecret, pk);
    const range = rangeAround(m.view.markQ64, pos.widthBps); // same width as at open: no user-chosen skew
    // The index the chain will hold when the refresh lands, not the stored one: with funding on and no crank for a while the stored index can
    // be further behind than the refresh slack, and the refresh would fail until the range expired. Projected to a few seconds before the
    // chain time read (local time stands in when the node has none), so it never runs ahead of the program's own accrual.
    const iProof = accruedFundingIndex(big(m.raw.fundingIndex), Number(m.raw.lastFundingTs), big(m.raw.ratePerHour), big(m.raw.maxRatePerHour), m.now - 10);
    const fmax = fmaxFor(big(m.raw.maxRatePerHour), big(a.rangeLifetimeSecs), big(a.refreshSlackSecs));
    const w = await refreshWitness({
      posSecret, salt, side: pos.side, N: pos.N, C: big(a.collateral), account: pk, owner, seq: big(a.seq), paramsVersion: BigInt(a.paramsVersion),
      E: big(a.entryQ64), Isnap: big(a.fundingSnapshot), Inow: iProof, Fmax: fmax, lo: range.lo, hi: range.hi, maintBps: BigInt(a.maintBps),
    });
    dispatch({ type: "busy", label: COPY_PROVING });
    const proof = await prove("refresh", w, await files("refresh"));
    dispatch({ type: "busy", label: "Sending to the chain" });
    await send(await refreshIx(p, { marketId, owner, accountId: big(a.accountId), lo: range.lo, hi: range.hi, iProof, proof, remaining: priceRemaining(m.source) }));
  });
}
function autoRefresh() {
  if (state.busy || !keys) return;
  for (const p of state.positions) {
    if (!positionView(state, p).refreshDue) continue;
    if (Date.now() - (tried.get(p.account) ?? 0) < RETRY_AFTER_MS) continue;
    void doRefresh(p.account, false);
    return;
  }
}

async function doClose(account: string) {
  const marketId = state.positions.find((p) => p.account === account)?.marketId;
  if (marketId === undefined) return;
  await run("Requesting close", async () => {
    const { program: p } = chainSetup();
    const a = await (p.account as any).zkAccount.fetch(new PublicKey(account));
    // The program reads the market's price at the request (a close asked for late must start the out-of-range clock), so a Pyth market needs its
    // feed and a launch market needs its perps market, with the perps crank in front of the request so the anchor is current.
    const raw = await (p.account as any).zkMarket.fetch(marketKey(marketId));
    const { connection: conn } = chainSetup();
    const { remaining, pre } = await closePriceAccess(raw, new PublicKey(programIds(CLUSTER).perps), async (k) => (await conn.getAccountInfo(k, "confirmed"))?.data ?? null);
    await send([...pre, ...(await requestCloseIx(p, { marketId, owner: external!.owner, accountId: big(a.accountId), remaining }))]);
  });
}

async function doSettle(account: string) {
  const pos = state.positions.find((p) => p.account === account);
  if (!pos) return;
  await run("Preparing your settlement", async () => {
    const { program: p } = chainSetup();
    const owner = external!.owner;
    const pk = new PublicKey(account);
    const marketId = pos.marketId;
    const a = await (p.account as any).zkAccount.fetch(pk);
    const m = await readMarket(marketId);
    const st = Object.keys(a.status)[0];
    if (st !== "closed" && st !== "forfeited") throw new Error("This position is not ready to settle yet.");
    const { posSecret, salt } = await positionSecrets(keysFor(pos.keySet).masterSecret, pk);
    const mint = new PublicKey(m.raw.usdcMint);
    const dest = ownerUsdc(mint);
    const P = payout({ side: pos.side, N: pos.N, C: big(a.collateral), E: big(a.entryQ64), M: big(a.closeMarkQ64), Iclose: big(a.closeIndex), Isnap: big(a.fundingSnapshot), maxPayoutMult: BigInt(a.maxPayoutMult) });
    const w = await settleWitness({
      posSecret, salt, side: pos.side, N: pos.N, C: big(a.collateral), account: pk, owner, seq: big(a.seq), paramsVersion: BigInt(a.paramsVersion),
      E: big(a.entryQ64), M: big(a.closeMarkQ64), Isnap: big(a.fundingSnapshot), Iclose: big(a.closeIndex), P, maxPayoutMult: BigInt(a.maxPayoutMult), dest,
    });
    dispatch({ type: "busy", label: COPY_PROVING });
    const proof = await prove("settle", w, await files("settle"));
    dispatch({ type: "busy", label: "Sending to the chain" });
    const ata = createAssociatedTokenAccountIdempotentInstruction(owner, dest, owner, mint);
    await send([ata, ...(await settleIx(p, { marketId, owner, accountId: big(a.accountId), dest, p: P, proof }))]);
  });
}

// ---- OC-07 self-fill and ZKP-04 claims --------------------------------------------------------------------------------------------
/**
 * "Fill it now" (OC-07): fills this wallet's own pending request, only from the button's click. On a Pyth market see `doPythSelfFill`; on an
 * Authority market (a pending open) the fill is simulated first and the wallet is asked to sign only if it would succeed; a final answer (the
 * price can no longer be shown, or the request is already resolved) stops the offer. The outcome is fixed by the mark history, so this only
 * saves waiting; the wallet pays the fee and any claim-account rent.
 */
async function doSelfFill(account: string) {
  const pos = state.positions.find((p) => p.account === account);
  if (!pos) return;
  await run("Filling your request", async () => {
    const { program: p, connection: conn } = chainSetup();
    const m = await readMarket(pos.marketId);
    const a = await (p.account as any).zkAccount.fetch(new PublicKey(account));
    if (m.source.kind === "pyth") return doPythSelfFill(pos.marketId, m.raw, m.source, a);
    if (Object.keys(a.status)[0] !== "pendingOpen") return;
    const ixs = await fillOpenIx(p, { marketId: pos.marketId, owner: external!.owner, accountId: big(a.accountId), filler: external!.owner, usdcMint: m.raw.usdcMint, ownerUsdc: ownerUsdc(m.raw.usdcMint), remaining: priceRemaining(m.source) });
    const bh = await conn.getLatestBlockhash("confirmed");
    const sim = await conn.simulateTransaction(new VersionedTransaction(new TransactionMessage({ payerKey: external!.owner, recentBlockhash: bh.blockhash, instructions: ixs }).compileToV0Message()), { sigVerify: false, commitment: "confirmed" });
    if (sim.value.err) {
      const logs = (sim.value.logs ?? []).join("\n");
      const final = SELF_FILL_FINAL_ERRORS.find((n) => logs.includes(`Error Code: ${n}`));
      if (final) { dispatch({ type: "self-fill-final", account }); throw new Error(COPY.selfFillFinal); }
      throw new Error(COPY.selfFillNotYet);
    }
    await send(ixs);
  });
}

/**
 * A Pyth market: the fill price is one historical Pyth update, fetched through this site's Hermes proxy, posted and used by this wallet
 * (src/zk/page/pythfill.ts, the keeper's fill-target rule). The accounts the post creates are closed afterwards.
 */
async function doPythSelfFill(marketId: number, raw: any, source: Extract<PagePriceSource, { kind: "pyth" }>, a: any) {
  const { connection: conn, program: p } = chainSetup();
  const status = Object.keys(a.status)[0];
  if (status !== "pendingOpen" && status !== "pendingClose") return;
  const kind = status === "pendingOpen" ? ("open" as const) : ("close" as const);
  const owner = external!.owner;
  const acct = { marketId, owner, accountId: big(a.accountId) };
  const receiver = new PythSolanaReceiver({
    connection: conn,
    wallet: { publicKey: owner, signTransaction: signTx, signAllTransactions: async (txs: Transaction[]) => { const out: Transaction[] = []; for (const t of txs) out.push(await signTx(t)); return out; } } as never,
  });
  const done = await pythSelfFill({
    kind, hermes: proxyHermes(`${location.origin}/hermes`), feedHex: Buffer.from(source.feedId).toString("hex"),
    tReq: requestTime({ closeMarkQ64: big(a.closeMarkQ64), closedTs: Number(a.closedTs) }),
    receiver: receiver as unknown as ReceiverLike, wallet: owner, zkProgramId: programId!, sign: signTx,
    chain: fillChain(), store: window.localStorage,
    consumer: async (priceUpdate) => (kind === "open"
      ? await fillOpenIx(p, { ...acct, remaining: [priceUpdate], filler: owner, usdcMint: raw.usdcMint, ownerUsdc: ownerUsdc(raw.usdcMint) })
      : await fillCloseIx(p, { ...acct, remaining: [priceUpdate, source.account] }))[0],
  });
  await readLeftovers();
  if (!done.closed) throw new Error(COPY.pythRentLeft);
}

function fillChain(): FillChain {
  const { connection: conn } = chainSetup();
  return {
    latestBlockhash: () => conn.getLatestBlockhash("confirmed"),
    simulate: async (tx) => (await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, commitment: "confirmed" })).value,
    send: async (bytes, bh) => {
      const sig = await conn.sendRawTransaction(bytes, { skipPreflight: false });
      if ((await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed")).value.err) throw new Error("The transaction failed on chain.");
    },
    exists: async (keys) => (await conn.getMultipleAccountsInfo(keys, "confirmed")).map((i) => i !== null),
  };
}

/** How many of this wallet's earlier Pyth fills left accounts open (noted in this browser; only public addresses). Asks the wallet nothing. */
async function readLeftovers() {
  if (!external) return;
  try {
    const count = (await liveLeftovers({ store: window.localStorage, wallet: external.owner, chain: fillChain() })).length;
    if (count !== (state.pythLeftovers ?? 0)) dispatch({ type: "pyth-leftovers", count });
  } catch { /* asked again on the next poll */ }
}

/** Only from the "Recover temporary rent" button: closes those accounts, rent back to this wallet. */
async function doRecoverRent() {
  await run("Recovering temporary rent", async () => {
    const left = await recoverLeftovers({ store: window.localStorage, wallet: external!.owner, chain: fillChain(), sign: signTx });
    dispatch({ type: "pyth-leftovers", count: left });
    if (left) throw new Error(COPY.pythRentStillLeft);
  });
}

/** Reads this wallet's claim account in every listed market (one request). */
async function readClaims() {
  if (!external || !programId) return;
  const { connection: conn } = chainSetup();
  const ids = state.markets.map((x) => x.id);
  if (!ids.length) return;
  const infos = await conn.getMultipleAccountsInfo(ids.map((id) => claimPda(programId!, marketKey(id), external!.owner)), "confirmed");
  const claims: Record<number, bigint> = {};
  infos.forEach((info, i) => {
    if (!info) return;
    try { claims[ids[i]] = unpackAccount(claimPda(programId!, marketKey(ids[i]), external!.owner), info).amount; } catch { /* not a token account */ }
  });
  const prev = state.claims ?? {};
  if (JSON.stringify(Object.entries(prev).map(([k, v]) => [k, v.toString()])) !== JSON.stringify(Object.entries(claims).map(([k, v]) => [k, v.toString()]))) dispatch({ type: "claims", claims });
}

/** Withdraws a market's claim balance to this wallet's USDC account, creating it first if missing (the wallet pays its rent). */
async function doWithdrawClaim(marketId: number) {
  await run("Withdrawing your refund", async () => {
    const { program: p } = chainSetup();
    const raw = await (p.account as any).zkMarket.fetch(marketKey(marketId));
    const dest = ownerUsdc(raw.usdcMint);
    await send([
      createAssociatedTokenAccountIdempotentInstruction(external!.owner, dest, external!.owner, raw.usdcMint),
      ...(await withdrawClaimIx(p, { marketId, owner: external!.owner, dest })),
    ]);
  });
  await readClaims();
}

async function doReclaim(account: string) {
  const marketId = state.positions.find((p) => p.account === account)?.marketId;
  if (marketId === undefined) return;
  await run("Reclaiming rent", async () => {
    const { program: p } = chainSetup();
    const a = await (p.account as any).zkAccount.fetch(new PublicKey(account));
    await send(await closeAccountIx(p, { marketId, owner: external!.owner, accountId: big(a.accountId) }));
    commitmentOk.delete(account);
  });
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ---- social (optional: public positions, PnL toggle, theses) ---------------------------------------------------------------------
// The session token lives in the api object (memory only). A position's secret is read from `keys` and passed to `social.reveal` only from
// `doReveal`, which only the in-page confirm button calls.
const socialApi = createSocialApi({
  base: socialBase,
  domain: location.host, // the sign-in text must name this page's own host
  sign: async (message) => {
    if (!external) throw new Error("Connect a wallet first.");
    const [{ signature }] = await external.wallet.features["solana:signMessage"].signMessage({ account: external.account, message: new TextEncoder().encode(message) });
    return signature as Uint8Array;
  },
});
const socialMsg = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0].slice(0, 240);

async function refreshFeed() {
  const c = currentCoin();
  if (!socialBase || !configured) return;
  if (c === null) { sdispatch({ type: "feed", feed: { positions: [], theses: [] } }); return; } // not in the service's list: nothing to ask it
  try { sdispatch({ type: "feed", feed: await socialApi.feed(c) }); } catch { /* the feed is optional; keep the last one */ }
}
async function socialSignIn(): Promise<boolean> {
  if (!external) return false;
  if (socialApi.signedIn) return true;
  sdispatch({ type: "session", session: "signing" });
  try {
    await socialApi.signIn(external.account.address);
    sdispatch({ type: "prefs", showPnl: await socialApi.prefs() });
    sdispatch({ type: "session", session: "ready" });
    void syncSharing();
    return true;
  } catch (e) { sdispatch({ type: "session", session: "none" }); sdispatch({ type: "error", message: socialMsg(e) }); return false; }
}
async function setShowPnl(on: boolean) {
  try { sdispatch({ type: "prefs", showPnl: await socialApi.setShowPnl(on) }); }
  catch (e) { sdispatch({ type: "prefs", showPnl: social.showPnl }); sdispatch({ type: "error", message: socialMsg(e) }); }
}
/** Called only by the confirm button. Derives this one position's opening, signs the reveal message and sends it. */
async function doReveal(account: string) {
  const pos = state.positions.find((p) => p.account === account);
  if (!pos || !keys || !external || social.busy || social.confirm !== account) return;
  if (!marketListed(state, pos.marketId)) return; // a market the service does not list refuses the opening: sign nothing, send nothing
  sdispatch({ type: "busy", label: "Making it public…" });
  try {
    if (!(await socialSignIn())) { sdispatch({ type: "busy", label: null }); return; }
    const { posSecret, salt } = await positionSecrets(keysFor(pos.keySet).masterSecret, new PublicKey(account));
    await socialApi.reveal(external.account.address, { account, posSecret, side: pos.side === 1 ? 1 : 0, N: pos.N, salt });
    sdispatch({ type: "revealed", account });
    await refreshFeed();
  } catch (e) { sdispatch({ type: "error", message: socialMsg(e) }); }
}
// ---- private sharing: one chosen wallet can see a position (src/zk/share.ts) ------------------------------------------------------
// The box is sealed here, on this device, to the viewer's published view key; only the box reaches the social service. Boxes shared with this
// wallet are opened here with its own view key and kept in memory only.
const isAddress = (a: string) => { try { return new PublicKey(a).toBytes().length === 32; } catch { return false; } };
// Publishes the signed view key at most once per sign-in (a decline is not retried by the timers); the "Set up private viewing" button tries again.
const viewKeys = createViewKeyPublisher(socialApi);
const viewCtx = () => ({ domain: siteDomain.domain, programId: programId!.toBase58(), cluster: CLUSTER, wallet: external!.owner.toBase58() });
async function setupViewing(manual: boolean) {
  if (!keys || !external || !socialApi.signedIn) return;
  if (!siteDomain.ok) { sdispatch({ type: "viewing", status: "failed", error: RINGSIDE_DOMAIN_ERROR }); return; }
  const before = viewKeys.status;
  if (manual && !viewKeys.pending) sdispatch({ type: "viewing", status: "pending", error: null }); // the button waits for the wallet
  const st = await viewKeys.ensure(viewPublicKey(keys.viewSecret), viewCtx(), manual);
  if (st !== before || manual) sdispatch({ type: "viewing", status: st, error: viewKeys.error });
}
async function syncSharing() {
  if (!keys || !external || !socialApi.signedIn) return;
  try {
    const me = external.owner;
    const mine = viewPublicKey(keys.viewSecret);
    await setupViewing(false); // signed with the wallet (OC-02); at most one wallet prompt per sign-in
    sdispatch({ type: "my-fingerprint", fingerprint: viewKeyFingerprint(mine) });
    const { received, given } = await socialApi.shares();
    const opened: ReceivedShare[] = received.flatMap((r) => {
      let acct: PublicKey;
      try { acct = new PublicKey(r.account); } catch { return []; }
      // Shares sealed to the old (v1) view key open only after the user recovered v1.
      const plain = openShare(acct, me, keys!.viewSecret, r.box) ?? (keysV1 ? openShare(acct, me, keysV1.viewSecret, r.box) : null);
      return plain ? [{ account: r.account, owner: r.owner, coin: r.coin, side: plain.side, N: plain.N, tierIndex: plain.tierIndex, sharedAt: r.sharedAt }] : [];
    });
    sdispatch({ type: "shares", received: opened, given });
  } catch { /* sharing is optional; keep the last lists */ }
}
/** Called only by the share form's button. Seals this one position's side and size for `viewerInput` and stores the box. */
async function doShare(account: string, viewerInput: string) {
  const pos = state.positions.find((p) => p.account === account);
  if (!pos || !keys || !external || social.busy || social.shareAsk !== account) return;
  if (!marketListed(state, pos.marketId)) return; // a market the service does not list: seal nothing, send nothing
  const t = parseShareTarget(viewerInput, external.account.address, isAddress);
  if (!t.ok) { sdispatch({ type: "error", message: t.reason }); return; }
  sdispatch({ type: "busy", label: "Sharing…" });
  try {
    if (!(await socialSignIn())) { sdispatch({ type: "busy", label: null }); return; }
    // The viewer's key must carry the viewer's own wallet signature (OC-02); a key the service substituted fails here, before anything is sealed.
    const viewer = await socialApi.viewKeyOf(t.viewer, { domain: siteDomain.domain, programId: programId!.toBase58(), cluster: CLUSTER });
    if (!viewer) { sdispatch({ type: "error", message: COPY.shareNoViewKey }); return; }
    const box = sealShare(new PublicKey(account), new PublicKey(t.viewer), viewer.key, { side: pos.side, N: pos.N, tierIndex: pos.tierIndex, widthBps: pos.widthBps });
    await socialApi.share(account, t.viewer, box);
    sdispatch({ type: "shared", account, viewer: t.viewer, at: Date.now(), fingerprint: viewer.fingerprint });
  } catch (e) { sdispatch({ type: "error", message: socialMsg(e) }); }
}
async function doUnshare(account: string) {
  const pos = state.positions.find((p) => p.account === account);
  if (!pos || !marketListed(state, pos.marketId)) return; // same rule as every other social call
  if (social.busy) return;
  sdispatch({ type: "busy", label: "Stopping…" });
  try { await socialApi.unshare(account); sdispatch({ type: "unshared", account }); }
  catch (e) { sdispatch({ type: "error", message: socialMsg(e) }); }
}

async function postThesis(body: { coin: string; text: string; target?: number; invalidation?: number; account?: string; seal?: string }) {
  if (currentCoin() === null || body.coin !== currentCoin()) return; // never a "#id" label, never a coin the page is not showing
  const { seal, ...rest } = body;
  let sealed: { account: string; hash: string } | undefined;
  if (seal) {
    // Sealed here: only the hash of (account, side, nonce) leaves this device. The nonce is rebuilt from the memo key, so nothing is stored.
    const pos = state.positions.find((p) => p.account === seal);
    if (!pos || !keys || pos.chain.status !== "open") { sdispatch({ type: "error", message: "That position is not open any more." }); return; }
    if (!marketListed(state, pos.marketId)) return; // only a position in a service-listed market can back a thesis
    sealed = { account: seal, hash: sealHash(seal, pos.side === 1 ? 1 : 0, thesisNonce(keysFor(pos.keySet).memoKey, seal)) };
  }
  sdispatch({ type: "busy", label: "Posting…" });
  try { await socialApi.thesis({ ...rest, ...(sealed ? { sealed } : {}) }); sdispatch({ type: "busy", label: null }); sdispatch({ type: "notice", message: "Thesis posted." }); await refreshFeed(); }
  catch (e) { sdispatch({ type: "error", message: socialMsg(e) }); }
}
/** Called only by a sealed thesis's own button, after its position closed: opens the seal so the feed shows the side. */
async function doProveThesis(id: number, account: string) {
  const pos = state.positions.find((p) => p.account === account);
  if (!pos || !keys || social.busy) return;
  if (!marketListed(state, pos.marketId)) return; // the service cannot check a position in a market it does not list
  sdispatch({ type: "busy", label: "Showing the side…" });
  try {
    if (!(await socialSignIn())) { sdispatch({ type: "busy", label: null }); return; }
    const { posSecret, salt } = await positionSecrets(keysFor(pos.keySet).masterSecret, new PublicKey(account));
    await socialApi.proveThesis({ id, side: pos.side === 1 ? 1 : 0, nonce: thesisNonce(keysFor(pos.keySet).memoKey, account), posSecret, N: pos.N, salt });
    sdispatch({ type: "busy", label: null });
    sdispatch({ type: "notice", message: "The thesis now shows the side of the position behind it." });
    await refreshFeed();
  } catch (e) { sdispatch({ type: "error", message: socialMsg(e) }); }
}

// ---- faucet (devnet test USDC + SOL; the keeper service signs and pays, this page only asks) ------------------------------------------
const faucetApi = createFaucetClient({
  base: faucetBase,
  sign: async (message) => {
    if (!external) throw new Error("Connect a wallet first.");
    const [{ signature }] = await external.wallet.features["solana:signMessage"].signMessage({ account: external.account, message: new TextEncoder().encode(message) });
    return signature as Uint8Array;
  },
});
const setFaucet = (patch: Partial<FaucetView>) => { faucet = { ...faucet, ...patch }; paint(); };
async function refreshFaucet() {
  if (!faucet.enabled) return;
  const st = await faucetApi.status();
  setFaucet({ remaining: st ? st.remainingToday : null });
}
async function claimFaucet() {
  if (!external || faucet.busy || !faucet.enabled) return;
  if (!siteDomain.ok) { setFaucet({ error: RINGSIDE_DOMAIN_ERROR, notice: null }); return; } // signs nothing on a host other than the pinned one
  setFaucet({ busy: true, notice: null, error: null });
  try {
    await faucetApi.claim(external.account.address);
    setFaucet({ busy: false, notice: "Sent: 1,000 test USDC and 0.05 SOL are on their way to your wallet." });
  } catch (e) {
    // A FaucetClientError carries plain text; anything else is the wallet's own message (for example, the user declined to sign).
    setFaucet({ busy: false, error: e instanceof FaucetClientError ? e.message : socialMsg(e) });
  }
  void refreshFaucet();
}

// ---- session --------------------------------------------------------------------------------------------------------------------
async function connect() {
  if (!configured) return;
  const found = usable();
  if (!found.length) { dispatch({ type: "error", message: "No Solana wallet found. Install Phantom, Backpack or Solflare (one that can sign messages), then reload." }); return; }
  dispatch({ type: "connecting" });
  try {
    const w = found[0];
    const { accounts } = await w.features["standard:connect"].connect();
    if (!accounts?.length) throw new Error(`${w.name} returned no account.`);
    const account = accounts[0] as StdAccount;
    external = { wallet: w, account, owner: new PublicKey(account.publicKey) };
    walletLabel = w.name;
    dispatch({ type: "connected", address: account.address });
    if (!siteDomain.ok) dispatch({ type: "error", message: RINGSIDE_DOMAIN_ERROR });
  } catch (e) { dispatch({ type: "disconnect" }); dispatch({ type: "error", message: msg(e) }); }
}

async function signIn() {
  if (!external || !programId || !state.markets.length) return; // the Sign in button waits for the market list too
  if (!siteDomain.ok) { dispatch({ type: "error", message: RINGSIDE_DOMAIN_ERROR }); return; } // nothing is asked of the wallet on another site
  keysV1 = null; // a new sign-in starts with v2 only; v1 comes back only through the recover button
  viewKeys.reset(); sdispatch({ type: "viewing", status: "unknown", error: null });
  dispatch({ type: "signing" });
  try {
    const f = external.wallet.features["solana:signMessage"];
    const message = signInMessageV2(programId, CLUSTER, siteDomain.domain, external.account.address);
    const [{ signature }] = await f.signMessage({ account: external.account, message });
    // Keys come from this signature, so it must be the same every time. A wallet with randomised signing would give new keys at every sign-in and lock the
    // user out of their own collateral: ask twice, and refuse before anything is opened if the two differ.
    const [{ signature: again }] = await f.signMessage({ account: external.account, message });
    if (!sameSignature(signature as Uint8Array, again as Uint8Array)) { keys = null; keysV1 = null; dispatch({ type: "unstable-wallet" }); return; }
    keys = await deriveKeys(signature as Uint8Array); // memory only: never stored, logged or sent
    dispatch({ type: "keys-ready" });
    await readMarkets();
    dispatch({ type: "scanned", entries: await scan() });
  } catch (e) { keys = null; keysV1 = null; dispatch({ type: "connected", address: external.account.address }); dispatch({ type: "error", message: msg(e) }); }
}

/**
 * Recovers positions opened under the v1 unlock text (before 16 Dec). The ONLY place the v1 text is signed, and only from the user's own click on the
 * recover button: sign-in never signs it. The v1 text has no domain, so any site that gets this signature gets the v1 position keys.
 */
async function recoverV1() {
  if (!external || !programId || !keys || state.step !== "ready" || state.v1 || state.busy) return;
  if (!siteDomain.ok) { dispatch({ type: "error", message: RINGSIDE_DOMAIN_ERROR }); return; } // the older text names no site, so never off the pinned one
  dispatch({ type: "busy", label: "Recovering earlier positions" });
  try {
    const f = external.wallet.features["solana:signMessage"];
    const message = signInMessageV1(programId, CLUSTER);
    const [{ signature }] = await f.signMessage({ account: external.account, message });
    const [{ signature: again }] = await f.signMessage({ account: external.account, message });
    if (!sameSignature(signature as Uint8Array, again as Uint8Array)) throw new Error(COPY.unstableWallet);
    keysV1 = await deriveKeys(signature as Uint8Array); // memory only, like the v2 keys
    dispatch({ type: "v1-keys" });
    dispatch({ type: "idle" });
    dispatch({ type: "scanned", entries: await scan() });
    void syncSharing();
  } catch (e) { keysV1 = null; dispatch({ type: "error", message: msg(e) }); }
}

/** Picks a market: the form, the feed and the open button follow it; positions of every market stay listed. */
function selectMarket(id: number) {
  dispatch({ type: "select-market", id });
  void refreshFeed();
  void poll();
}

function disconnect() {
  external = null; keys = null; keysV1 = null; program = null; connection = null; walletLabel = ""; viewKeys.reset();
  commitmentOk.clear(); fileCache.clear(); tried.clear();
  socialApi.signOut(); social = reduceSocial(social, { type: "reset" });
  void terminateProver();
  dispatch({ type: "disconnect" });
}

const handlers = {
  connect: () => void connect(),
  disconnect,
  signIn: () => void signIn(),
  /** Only ever called from the recover button's own click. */
  recoverV1: () => void recoverV1(),
  /** Only from the "Set up private viewing" button. */
  setupViewing: () => void setupViewing(true),
  form: (patch: Partial<State["form"]>) => dispatch({ type: "form", patch }),
  open: () => void doOpen(),
  askConfirm: (kind: ConfirmKind, a: string) => dispatch({ type: "ask-confirm", kind, account: a }),
  cancelConfirm: () => dispatch({ type: "cancel-confirm" }),
  /** Only ever called from the in-page confirm button. */
  close: (a: string) => void doClose(a),
  refresh: (a: string) => void doRefresh(a, true),
  /** Settle and collect has no penalty and goes straight to the wallet; a late claim of a forfeited position is only called from its confirm button. */
  settle: (a: string) => void doSettle(a),
  reclaim: (a: string) => void doReclaim(a),
  /** Only from a pending open's "Fill it now" button. */
  fillNow: (a: string) => void doSelfFill(a),
  withdrawClaim: (id: number) => void doWithdrawClaim(id),
  /** Only from the "Recover temporary rent" button. */
  recoverRent: () => void doRecoverRent(),
  socialSignIn: () => void socialSignIn(),
  setShowPnl: (on: boolean) => void setShowPnl(on),
  askReveal: (a: string) => sdispatch({ type: "ask-reveal", account: a }),
  cancelReveal: () => sdispatch({ type: "cancel-reveal" }),
  confirmReveal: (a: string) => void doReveal(a),
  proveThesis: (id: number, account: string) => void doProveThesis(id, account),
  askShare: (a: string) => sdispatch({ type: "ask-share", account: a }),
  cancelShare: () => sdispatch({ type: "cancel-share" }),
  share: (a: string, viewer: string) => void doShare(a, viewer),
  unshare: (a: string) => void doUnshare(a),
  selectMarket: (id: number) => selectMarket(id),
  claimFaucet: () => void claimFaucet(),
  postThesis: (b: { coin: string; text: string; target?: number; invalidation?: number; account?: string; seal?: string }) => void postThesis(b),
};

paint();
/** Asks for the market list; while it is incomplete (fallback, or a market the service could not read) it is asked again every minute. */
async function loadMarketList(first: boolean) {
  const info = await loadMarketsInfo(socialBase, fallback, undefined, marketGuard);
  const { complete } = info;
  const list = listUpdate(first, info); // a retry that fell back does not replace a list that came from the service
  if (list) dispatch({ type: "markets", markets: list });
  else if (first) dispatch({ type: "error", message: "No markets are configured for this page." });
  if (first) void refreshFeed();
  if (!complete && socialBase) setTimeout(() => void loadMarketList(false), 60_000);
}
if (configured) void loadMarketList(true);
void refreshFaucet();
setInterval(() => void refreshFaucet(), 60_000);
setInterval(() => void poll(), POLL_MS);
setInterval(() => void refreshFeed(), 15_000);
setInterval(() => void syncSharing(), 30_000);
