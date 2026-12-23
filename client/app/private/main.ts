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
  signInMessageV2, viewKeyFingerprint, deriveKeys, newOpening, positionOpening, sealShare, viewPublicKey, openWitness, refreshWitness, settleWitness, prove, terminateProver,
  findKeySet, legacySeed, openShareAny, payout, rangeAround, accruedFundingIndex, bandNear, rangeOnGrid, openOk, zkProgram, marketPda, accountPda, requestOpenIx, refreshIx, requestCloseIx, settleIx, closeAccountIx, fillOpenIx, withdrawClaimIx, claimPda, proofOfIdl, proofOutdated, type ZkProgram, type ProverFiles, type Circuit,
} from "../../src/zk/index";
import { sealHash, thesisNonce } from "../../src/zk/thesisseal";
import idl from "../../../target/idl/ringside_zk_perps.json";
import { SELF_FILL_FINAL_ERRORS, initialState, marketIdsToRead, marketListed, openOffered, openPreview, positionView, randomAccountId, reduce, sameSignature, socialCoin, type ChainAccount, type ConfirmKind, type Event as PageEvent, type MarketView, type ScanEntry, type State, type Status } from "./state";
import { mount, type FaucetView } from "./view";
import { COPY } from "../../src/zk/page/copy";
import { refundChecks as newRefundChecks, refundOutdatedPosition } from "../../src/zk/page/outdated";
import { friendlyError, outdatedCodes, priceErrorCodes, priceUnavailableCodes, proofRefusedCodes } from "../../src/zk/page/errors";
import { classifyOpening, legacyMasterFromSeed, legacyMasterSecret, type Opening } from "../../src/zk/legacy";
import { fetchProvingFile } from "../../src/zk/page/provingfiles";
import { createSocialApi, createViewKeyPublisher, initialSocial, parseShareTarget, reduceSocial, type ReceivedShare, type SocialEvent, type SocialState } from "../../src/zk/page/social";
import { resolveDomain } from "../../src/zk/page/domain";
import { resolveCluster } from "../../src/zk/page/cluster";
import { endpointGuard, fallbackMarkets, listUpdate, loadMarketsInfo, marketOwnerOk, resolveMarketId, startMarkets } from "../../src/zk/page/markets";
import { pageMark, pagePriceSource, priceAccounts, priceRemaining, closePriceAccess, type PageMark, type PagePriceSource } from "../../src/zk/page/price";
import { programIds } from "../../src/programids";
import { lateOpenFromHistory, forgetLateOpen } from "../../src/zk/page/lateopen";
import { isLateOpen } from "../../src/zk/page/state";
// The faucet client (and the claim message from src/zk/faucet.ts) is imported here, in the pilot entry only: the paper-only app never loads this file.
import { createFaucetClient, FaucetClientError, resolveFaucetBase } from "../../src/zk/page/faucet";
import { openGate, OPEN_GATE_COPY } from "../../src/zk/page/opengate";
// Passkey keys (passkey plan PRs 6 to 9): set-up, unlock (passkey, wallet signature over the site's SIWS text, recovery code), managing ways in and the card's pure state.
import {
  keyringPda, decodeKeyring, initKeyringIx, startSetup, enrollPasskey, confirmRecoveryCode, finishSetup, wipeSetup, unlockOrder,
  unlockWithPasskey, unlockWithRecoveryCode, lock, recordUse, passkeyEnvelopeId,
  addPasskey, countOpenedByPrevious, startNewRecoveryCode, confirmNewRecoveryCode, newRecoveryEnvelope, checkRemoval, dropPrevious, readLastUse,
  addWalletWayIn, unlockWithWallet, canGoPasskeyOnly, isSiwsDomain, type SignMessage,
  putKeyringEnvelopeIx, removeKeyringEnvelopeIx, setKeyringSecretsIx, ENVELOPE_KIND_BYTE, UNLOCK_ERROR_COPY, type NewCodeDraft, type EnvelopeKind, PasskeyError, SetupError, UnlockError, SETUP_ERROR_COPY, MEMO_KEY_V1,
  type KeyringAccount, type SetupDraft, type SetupResult, type Unlocked, type MemoKeyVersion, type StorageLike, type MemoKey, type ZkKeys,
} from "../../src/zk/index";
import { initialKeyringPanel, passkeyGate, reduceKeyring, walletSignInAllowed, KEYRING_COPY, type KeyringEvent, type KeyringPanel } from "../../src/zk/page/keyring";
import { listWaysIn, idFromHex, reduceManage, initialManage, MANAGE_COPY, type ManageEvent, type ManagePanel, type WayIn } from "../../src/zk/page/manage";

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

let state: State = initialState({ ok: configured, missing: [...new Set(missing)], markets: startMarkets(socialBase, fallback) });
/** The coin the social service knows the selected market by, or null (a market only found on chain): no feed or thesis call is made for it. */
const currentCoin = (): string | null => socialCoin(state);
// Off unless the build names a watchtower: without one the page says nothing about it (docs/watchtower.md section 10).
// @ts-ignore Vite replaces this literal expression at build time
const watchtowerConfigured = ((import.meta.env.VITE_ZK_WATCHTOWER ?? "") as string).trim() === "1";
const render = mount(document.getElementById("app")!, watchtowerConfigured);
let walletLabel = "";
let social: SocialState = initialSocial();
const dispatch = (e: PageEvent) => { state = reduce(state, e); paint(); };
const sdispatch = (e: SocialEvent) => { social = reduceSocial(social, e); paint(); };
let faucet: FaucetView = { enabled: faucetBase !== "", remaining: null, busy: false, notice: null, error: null };
const paint = () => render(state, handlers, walletLabel, { enabled: socialBase !== "" && configured, state: social, coin: currentCoin() }, faucet, keyringView());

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
type KeyMaterial = ZkKeys & { /** Only to recognise pre-upgrade positions; keys of a passkey keyring's own root have none. */ legacyMasterSecret?: bigint };
let keys: KeyMaterial | null = null;
const signedIn = (): KeyMaterial => { if (!keys) throw new Error("Sign in again to use this position."); return keys; };
// The memo key version `keys` writes and reads: v1 for wallet sign-in keys, v2 for keys from a passkey keyring (memo.ts).
let memoVersion: MemoKeyVersion = MEMO_KEY_V1;
// Every key set this wallet's positions may use, `keys` (new positions) first. After a move to a passkey the second is the
// wallet sign-in key, which still opens, refreshes and settles the positions opened before. `keyFor` is which set opened each account.
let keySets: { keys: KeyMaterial; memo: MemoKey }[] = [];
const keyFor = new Map<string, number>();
/** The keys of the set that opened this position (the current set for anything not scanned yet). */
const keysOf = (account: string | PublicKey): KeyMaterial => keySets[keyFor.get(typeof account === "string" ? account : account.toBase58()) ?? 0]?.keys ?? signedIn();
// Migration only: the legacy seed of this wallet's sign-in, held in memory from a wallet sign-in until it is sealed into a keyring or the wallet disconnects.
let legacy: Uint8Array | null = null;
const dropLegacy = () => { legacy?.fill(0); legacy = null; };

// ---- passkey keys -------------------------------------------------------------------------------------------------------------
// Off unless the build names the passkey domain (VITE_ZK_PASSKEY_RP_ID; Ringside's is its root domain, ringsideperps.com) and the
// page is served from that domain or a subdomain of it, on devnet, on the host this build signs for.
// @ts-ignore Vite replaces this literal expression at build time
const passkeySite = passkeyGate({ setting: (import.meta.env.VITE_ZK_PASSKEY_RP_ID ?? "") as string, hostname: location.hostname, cluster: CLUSTER, siteOk: siteDomain.ok, configured });
const passkeysOn = passkeySite.on;
/** The wallet-signature way in names this page's host in its SIWS text, so it is offered only where the host can go in one. */
const walletWayInSite = isSiwsDomain(location.host);
const rpId = passkeySite.rpId;
const keyringDisc = ((idl as { accounts?: { name: string; discriminator: number[] }[] }).accounts ?? []).find((a) => a.name === "ZkKeyring")?.discriminator;
let keyringPanel: KeyringPanel = initialKeyringPanel;
let keyringData: KeyringAccount | null = null;
// Secrets, memory only: the set-up draft (until saved or cancelled), its sealed result (kept so a retried save sends the same bytes) and the opened keyring.
let setupDraft: SetupDraft | null = null;
let setupResult: SetupResult | null = null;
let unlocked: Unlocked | null = null;
const kdispatch = (e: KeyringEvent) => { keyringPanel = reduceKeyring(keyringPanel, e); paint(); };
/** What the view needs: the card's state, and the recovery code only while the set-up shows it. */
// Managing ways in, once the keyring is open in this tab. A new recovery code (memory only) and its sealed envelope, kept so a retried save sends the same bytes.
let manage: ManagePanel = initialManage;
let newCode: NewCodeDraft | null = null;
let newCodeEnvelope: Uint8Array | null = null;
const mdispatch = (e: ManageEvent) => { manage = reduceManage(manage, e); paint(); };
/** Positions this wallet still has on the key from wallet sign-in (any status: a closed one still needs it to settle). */
const oldKeyCount = () => state.positions.filter((p) => p.oldKey).length;
function keyringView(): { panel: KeyringPanel; code: string | null; manage: { panel: ManagePanel; ways: WayIn[]; canDropOld: boolean; canAddWallet: boolean; passkeyOnly: boolean; code: string | null } | null } {
  const showing = keyringPanel.mode === "setup" && keyringPanel.setup.step === "show-code";
  const open = keyringPanel.mode === "unlocked" || (keyringPanel.mode === "setup" && keyringPanel.setup.step === "done");
  const used = storage();
  const m = open && unlocked && keyringData && external ? {
    panel: manage,
    ways: listWaysIn(keyringData.envelopes, used ? readLastUse(used, kctx()) : {}),
    canDropOld: unlocked.payload.prev !== null && state.step === "ready" && oldKeyCount() === 0,
    canAddWallet: walletWayInSite && !unlockOrder(keyringData.envelopes).includes("wallet"),
    passkeyOnly: canGoPasskeyOnly(keyringData.envelopes),
    code: manage.view === "new-code" && manage.step === "show" && newCode ? newCode.code : null,
  } : null;
  return { panel: keyringPanel, code: showing && setupDraft ? setupDraft.recovery.code : null, manage: m };
}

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
// SHA-256 of each proving file this build was made with (vite.config.ts).
declare const __ZK_PROVING_HASHES__: Record<string, string>;
async function files(c: Circuit): Promise<ProverFiles> {
  const hit = fileCache.get(c);
  if (hit) return hit;
  const get = (n: string) => fetchProvingFile(n, __ZK_PROVING_HASHES__, (url, init) => fetch(url, init));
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
  refreshSlackSecs: Number(m.refreshSlackSecs ?? 0),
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
const openings = new Map<string, Opening>(); // "set:account" -> what its commitment matches under that key set (checked once each)
const forgetOpening = (account: string) => { for (const k of [...openings.keys()]) if (k.endsWith(`:${account}`)) openings.delete(k); };
const refundChecks = newRefundChecks(); // account -> the program's answer about a refund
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
    // Its proof version or keys differ from this page's IDL: the page makes no proof for it, and the program is asked whether it is outdated
    // (the IDL may be the stale one). Sorted out before the memo, which neither a refund nor a close needs.
    if (proofOutdated(account, proofOfIdl(p.idl))) {
      const refundCheck = chain.status === "done" ? "unknown" : await refundChecks.get(chain.account, refundProbe(marketId, publicKey));
      out.push({ chain, memo: null, outdated: true, refundCheck, marketId });
      continue;
    }
    const k = publicKey.toBase58();
    const bytes = Uint8Array.from(account.memo);
    let preUpgrade = false;
    // The first key set whose memo key opens the memo and whose keys made the on-chain commitment; a memo that decrypts but
    // matches neither commitment is not a position these keys made.
    const found = await findKeySet(keySets, publicKey, bytes, async (ks, memo) => {
      const ck = `${keySets.findIndex((x) => x.keys === ks)}:${k}`;
      if (!openings.has(ck)) openings.set(ck, await classifyOpening(ks, publicKey, memo, bytes, Uint8Array.from(account.commitment)));
      const o = openings.get(ck)!;
      preUpgrade = o === "preUpgrade";
      return o !== "foreign";
    });
    if (found) keyFor.set(k, found.index); else keyFor.delete(k);
    out.push({ chain, memo: found?.plain ?? null, preUpgrade: !!found && preUpgrade, marketId, oldKey: (found?.index ?? 0) > 0 });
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
  } catch (e) { if (state.step === "scanning") dispatch({ type: "error", message: msg(e) }); }
}

// ---- actions --------------------------------------------------------------------------------------------------------------------
/** A message safe to show: never a secret (secrets are never put into errors), and trimmed. */
const PRICE_CODES = priceErrorCodes(idl as unknown as { errors?: { code: number; name: string }[] });
const UNAVAILABLE_CODES = priceUnavailableCodes(idl as unknown as { errors?: { code: number; name: string }[] });
const REFUSED_CODES = proofRefusedCodes(idl as unknown as { errors?: { code: number; name: string }[] });
const OUTDATED_CODES = outdatedCodes(idl as unknown as { errors?: { code: number; name: string }[] });
const msg = (e: unknown) => friendlyError(String((e as Error)?.message ?? e).split("\n")[0].slice(0, 240), PRICE_CODES, UNAVAILABLE_CODES, REFUSED_CODES, OUTDATED_CODES);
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
  if (!openOffered(state, !!socialBase)) return;
  await run("Preparing your position", async () => {
    const { program: p, connection: conn } = chainSetup();
    const owner = external!.owner;
    // Recovery code before the first open: re-read the keyring now, since another device may have changed it since unlock.
    const keyringKeys = memoVersion !== MEMO_KEY_V1;
    const gate = openGate({ passkeysOn, keyringKeys, firstOpen: keyringPanel.mode === "choose" && keyringPanel.canSetUp, envelopes: keyringKeys ? (await readKeyring())?.envelopes ?? null : null });
    if (!gate.ok) throw new Error(OPEN_GATE_COPY[gate.reason]);
    const m0 = await readMarket(marketId);
    // Before anything is deposited: only a market run by the key this build trusts (VITE_ZK_AUTHORITY).
    if (!marketOwnerOk((m0.raw.authority as PublicKey).toBase58(), expectedAuthority)) throw new Error(COPY.wrongOwner);
    const mint0 = new PublicKey(m0.raw.usdcMint);
    const usdc = ownerUsdc(mint0);
    if (!(await conn.getAccountInfo(usdc))) throw new Error("This wallet has no devnet USDC account for this market's mint.");
    // A fresh random account id (never highest+1: a reused id is a reused address and position secret). Retry while the address is taken.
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
    const side = state.form.side, tierIndex = state.form.tierIndex;
    const band = rangeAround(m.view.markQ64, m.view.bandBps);
    const range = rangeAround(m.view.markQ64, o.widthBps);
    const fmax = fmaxFor(big(m.raw.maxRatePerHour), big(m.raw.rangeLifetimeSecs));
    // The same check the circuit makes, before spending a minute proving: a failing witness would only give an opaque prover error.
    if (!openOk({ side, N: o.N, C: o.C, bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, Fmax: fmax, maintBps: BigInt(m.raw.maintBps), maxLev: BigInt(m.raw.maxLev), maxNotional: big(m.raw.maxNotional) }))
      throw new Error("The proof's safety check would refuse this position at the current price. Lower the leverage or pick a narrower range and try again.");
    // The memo is sealed first: the salt comes from its nonce. newOpening reads the memo back and throws if it is wrong, before any signature.
    const opening = await newOpening(signedIn(), account, { side, N: o.N, tierIndex, widthBps: o.widthBps }, { keyVersion: memoVersion });
    const w = await openWitness({
      posSecret: opening.posSecret, salt: opening.salt, side, N: o.N, C: o.C, account, owner, seq: 0n, paramsVersion: BigInt(m.raw.paramsVersion),
      bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, Fmax: fmax, maintBps: BigInt(m.raw.maintBps), maxLev: BigInt(m.raw.maxLev), maxNotional: big(m.raw.maxNotional),
    });
    dispatch({ type: "busy", label: COPY_PROVING });
    const proof = await prove("open", w, await files("open"));
    // The band and range were built around the mark we read. The program accepts them after a small move (band_near, range_on_grid);
    // if the price moved further while proving, it would refuse. Say so before asking the wallet.
    const m2 = priced(await readMarket(marketId));
    if (!bandNear(m2.view.bandBps, band.lo, band.hi, m2.view.markQ64) || !rangeOnGrid(m2.view.rangeWidthsBps, range.lo, range.hi, m2.view.markQ64))
      throw new Error(COPY.priceMoved);
    dispatch({ type: "busy", label: "Sending to the chain" });
    await send(await requestOpenIx(p, { marketId, owner, accountId, ownerUsdc: usdc, commitment: be32(opening.commitment), tierIndex, bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, proof, memo: opening.memo, remaining: priceRemaining(m.source) }));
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
    const { posSecret, salt } = await positionOpening(keysOf(pk), pk, Uint8Array.from(a.memo));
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
  // The close needs no proof or memo: also offered for a position this page or this sign-in cannot otherwise manage.
  const marketId = [...state.positions, ...state.outdated, ...state.closable].find((p) => p.account === account)?.marketId;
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
    const { posSecret, salt } = await positionOpening(keysOf(pk), pk, Uint8Array.from(a.memo));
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
 * "Fill it now" (OC-07): fills this wallet's own pending open on an Authority market, only from the button's click. The fill is simulated
 * first and the wallet is asked to sign only if it would succeed; a final answer (the price can no longer be shown, or the request is already
 * resolved) stops the offer. The outcome is fixed by the mark history, so this only saves waiting; the wallet pays the fee and any
 * claim-account rent.
 */
async function doSelfFill(account: string) {
  const pos = state.positions.find((p) => p.account === account);
  if (!pos) return;
  await run("Filling your request", async () => {
    const { program: p, connection: conn } = chainSetup();
    const m = await readMarket(pos.marketId);
    const a = await (p.account as any).zkAccount.fetch(new PublicKey(account));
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

/** What the refund of one position reads and simulates with. */
function refundProbe(marketId: number, pk: PublicKey) {
  const { program: p, connection: conn } = chainSetup();
  const owner = external!.owner;
  return {
    program: p, owner, marketId, account: pk,
    fetchAccount: () => (p.account as any).zkAccount.fetch(pk),
    fetchMarket: () => (p.account as any).zkMarket.fetch(marketKey(marketId)),
    simulate: async (ixs: TransactionInstruction[]) => {
      const bh = await conn.getLatestBlockhash("confirmed");
      const tx = new VersionedTransaction(new TransactionMessage({ payerKey: owner, recentBlockhash: bh.blockhash, instructions: ixs }).compileToV0Message());
      return (await conn.simulateTransaction(tx, { sigVerify: false, commitment: "confirmed" })).value;
    },
  };
}

/** Takes back the collateral of a position the program confirmed as outdated. Only from its button's click; simulated before the wallet is asked. */
async function doRefundOutdated(account: string) {
  const pos = state.outdated.find((p) => p.account === account);
  if (!pos || !external) return;
  await run("Refunding your position", async () => {
    try { await refundOutdatedPosition({ ...refundProbe(pos.marketId, new PublicKey(account)), send }); }
    catch (e) { refundChecks.forget(account); throw e; }
  });
  await readClaims();
}

async function doReclaim(account: string) {
  const marketId = [...state.positions, ...state.preUpgrade, ...state.outdated, ...state.reclaimable].find((p) => p.account === account)?.marketId;
  if (marketId === undefined) return;
  await run("Reclaiming rent", async () => {
    const { program: p } = chainSetup();
    const a = await (p.account as any).zkAccount.fetch(new PublicKey(account));
    await send(await closeAccountIx(p, { marketId, owner: external!.owner, accountId: big(a.accountId) }));
    forgetOpening(account); keyFor.delete(account);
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
/** This one position's opening, rebuilt from the memo its account holds on chain. */
async function openingOf(account: string) {
  const pk = new PublicKey(account);
  const a = await (chainSetup().program.account as any).zkAccount.fetch(pk); // eslint-disable-line @typescript-eslint/no-explicit-any
  return positionOpening(keysOf(pk), pk, Uint8Array.from(a.memo));
}
/** Called only by the confirm button. Derives this one position's opening, signs the reveal message and sends it. */
async function doReveal(account: string) {
  const pos = state.positions.find((p) => p.account === account);
  if (!pos || !keys || !external || social.busy || social.confirm !== account) return;
  if (!marketListed(state, pos.marketId)) return; // a market the service does not list refuses the opening: sign nothing, send nothing
  sdispatch({ type: "busy", label: "Making it public…" });
  try {
    if (!(await socialSignIn())) { sdispatch({ type: "busy", label: null }); return; }
    const { posSecret, salt } = await openingOf(account);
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
      // Boxes shared before a move to a passkey were sealed to the old view key: try every set's.
      const plain = openShareAny(acct, me, keySets.map((x) => x.keys.viewSecret), r.box);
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
    sealed = { account: seal, hash: sealHash(seal, pos.side === 1 ? 1 : 0, thesisNonce(keysOf(seal).memoKey, seal)) };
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
    const { posSecret, salt } = await openingOf(account);
    await socialApi.proveThesis({ id, side: pos.side === 1 ? 1 : 0, nonce: thesisNonce(keysOf(account).memoKey, account), posSecret, N: pos.N, salt });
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
    if (passkeysOn) void checkKeyring();
  } catch (e) { dispatch({ type: "disconnect" }); dispatch({ type: "error", message: msg(e) }); }
}

async function signIn() {
  if (!external || !programId || !state.markets.length || !walletSignInAllowed(keyringPanel)) return; // the Sign in button waits for the market list too
  if (!siteDomain.ok) { dispatch({ type: "error", message: RINGSIDE_DOMAIN_ERROR }); return; } // nothing is asked of the wallet on another site
  viewKeys.reset(); sdispatch({ type: "viewing", status: "unknown", error: null });
  dispatch({ type: "signing" });
  try {
    const f = external.wallet.features["solana:signMessage"];
    const message = signInMessageV2(programId, CLUSTER, siteDomain.domain, external.account.address);
    const [{ signature }] = await f.signMessage({ account: external.account, message });
    // Keys come from this signature, so it must be the same every time. A wallet with randomised signing would give new keys at every sign-in and lock the
    // user out of their own collateral: ask twice, and refuse before anything is opened if the two differ.
    const [{ signature: again }] = await f.signMessage({ account: external.account, message });
    if (!sameSignature(signature as Uint8Array, again as Uint8Array)) {
      keys = null;
      // With passkeys on, a wallet with no positions yet has another way in (plan PR 9): point it at set-up instead of shutting the page.
      if (passkeysOn && keyringPanel.mode === "choose" && keyringPanel.canSetUp) { dispatch({ type: "connected", address: external.account.address }); dispatch({ type: "error", message: KEYRING_COPY.unstableUseSetup }); return; }
      dispatch({ type: "unstable-wallet" });
      return;
    }
    // Memory only: never stored, logged or sent. The spread keeps the memo key itself, so newOpening still knows which master secret it belongs to.
    keys = { ...(await deriveKeys(signature as Uint8Array)), legacyMasterSecret: legacyMasterSecret(signature as Uint8Array) };
    memoVersion = MEMO_KEY_V1;
    keySets = [{ keys, memo: { memoKey: keys.memoKey, keyVersion: MEMO_KEY_V1 } }];
    keyFor.clear(); openings.clear();
    // A wallet that already has positions can now move to a passkey: keep the seed (memory only) to seal beside the new key.
    if (passkeysOn && keyringPanel.mode === "choose" && !keyringPanel.canSetUp) { dropLegacy(); legacy = legacySeed(signature as Uint8Array); kdispatch({ type: "legacy-ready" }); }
    dispatch({ type: "keys-ready" });
    await readMarkets();
    dispatch({ type: "scanned", entries: await scan() });
  } catch (e) { keys = null; dispatch({ type: "connected", address: external.account.address }); dispatch({ type: "error", message: msg(e) }); }
}

// ---- passkey keys: check, set-up, unlock -------------------------------------------------------------------------------------
const kctx = () => ({ program: programId!, cluster: CLUSTER, owner: external!.owner });
const storage = (): StorageLike | null => { try { return window.localStorage; } catch { return null; } };
const keyMsg = (e: unknown) => (e instanceof PasskeyError || e instanceof SetupError || e instanceof UnlockError ? e.message : msg(e));

/** Reads the wallet's keyring account: unlock if there is one; otherwise offer set-up, but only to a wallet with no private positions yet. */
async function checkKeyring() {
  if (!external || !programId) return;
  const owner = external.owner;
  kdispatch({ type: "checking" });
  try {
    const { connection: conn, program: p } = chainSetup();
    const info = await conn.getAccountInfo(keyringPda(programId, owner), "confirmed");
    if (external?.owner !== owner) return;
    if (info && info.owner.equals(programId)) {
      const k = decodeKeyring(new Uint8Array(info.data), keyringDisc);
      if (!k.owner.equals(owner)) throw new Error("This keyring belongs to another wallet.");
      keyringData = k;
      // The wallet-signature way in needs plan PR 9; until then only the passkey and the recovery code are offered.
      kdispatch({ type: "has-keyring", order: unlockOrder(k.envelopes).filter((w) => w !== "wallet") });
    } else {
      const mine = await (p.account as any).zkAccount.all([{ memcmp: { offset: 8 + 32, bytes: owner.toBase58() } }]); // eslint-disable-line @typescript-eslint/no-explicit-any
      if (external?.owner !== owner) return;
      kdispatch({ type: "no-keyring", hasPositions: mine.length > 0 });
    }
  } catch (e) { kdispatch({ type: "check-failed", message: msg(e) }); }
}

async function setupBegin(migrate = false) {
  if (!external || !programId || keyringPanel.mode !== "choose") return;
  if (migrate ? !keyringPanel.canMove || !legacy : !keyringPanel.canSetUp) return;
  setupDraft = startSetup(kctx(), migrate && legacy ? { legacySeed: legacy } : {});
  setupResult = null;
  kdispatch({ type: "setup-begin", typeBackGroup: setupDraft.typeBackGroup, migrate });
  await setupPasskey();
}

async function setupPasskey() {
  if (!setupDraft) return;
  kdispatch({ type: "setup", action: { type: "start-passkey" } });
  try {
    await enrollPasskey(setupDraft, { rpId, userAgent: navigator.userAgent });
    kdispatch({ type: "setup", action: { type: "passkey-ok" } });
  } catch (e) { kdispatch({ type: "setup", action: { type: "failed", message: keyMsg(e) } }); }
}

function setupTypeBack(text: string) {
  if (!setupDraft) return;
  const r = confirmRecoveryCode(setupDraft, text);
  if (r.ok) kdispatch({ type: "setup", action: { type: "typed-back-ok" } });
  else kdispatch({ type: "setup", action: { type: "failed", message: SETUP_ERROR_COPY["type-back"] } });
}

/** True if the keyring on chain is the one this set-up sealed (a save whose confirmation was lost). */
async function setupLanded(r: SetupResult): Promise<boolean> {
  try {
    const info = await chainSetup().connection.getAccountInfo(keyringPda(programId!, external!.owner), "confirmed");
    if (!info) return false;
    const k = decodeKeyring(new Uint8Array(info.data), keyringDisc);
    return k.secrets.length === r.onChain.secrets.length && k.secrets.every((b, i) => b === r.onChain.secrets[i]);
  } catch { return false; }
}

/** Seals the keyring, has the wallet sign init_keyring, then opens positions with the new keys. */
async function setupSave() {
  if (!setupDraft || !external || keyringPanel.mode !== "setup" || keyringPanel.setup.step !== "saving" || keyringPanel.setup.busy) return;
  const draft = setupDraft;
  kdispatch({ type: "setup", action: { type: "save" } });
  try {
    setupResult ??= finishSetup(draft);
    const r = setupResult;
    try {
      await send(await initKeyringIx(chainSetup().program, { owner: external.owner, ...r.onChain }));
    } catch (e) {
      if (!(await setupLanded(r))) throw e;
    }
    adoptKeySets(r.keySets, draft.legacy);
    dropLegacy();
    const used = storage();
    if (used && draft.passkey) recordUse(used, kctx(), { kind: "passkey", id: passkeyEnvelopeId(draft.passkey.rawId) }, Date.now());
    // Read the saved keyring back and open it with the code still in memory, so ways in can be managed right away.
    try {
      keyringData = await readKeyring();
      if (keyringData) unlocked = unlockWithRecoveryCode(kctx(), keyringData, draft.recovery.code);
    } catch { /* managing waits for the next unlock */ }
    wipeSetup(draft);
    setupDraft = null; setupResult = null;
    kdispatch({ type: "setup", action: { type: "saved" } });
    dispatch({ type: "keys-ready" });
    await readMarkets();
    dispatch({ type: "scanned", entries: await scan() });
  } catch (e) { kdispatch({ type: "setup", action: { type: "failed", message: keyMsg(e) } }); }
}

function setupCancel() {
  if (keyringPanel.mode !== "setup" || (keyringPanel.setup.step === "saving" && keyringPanel.setup.busy)) return;
  if (setupDraft) wipeSetup(setupDraft);
  setupDraft = null; setupResult = null;
  kdispatch({ type: "setup-cancel" });
}

/** The wallet's keyring account as it is on chain now, or null. */
async function readKeyring(): Promise<KeyringAccount | null> {
  const info = await chainSetup().connection.getAccountInfo(keyringPda(programId!, external!.owner), "confirmed");
  if (!info || !info.owner.equals(programId!)) return null;
  const k = decodeKeyring(new Uint8Array(info.data), keyringDisc);
  if (!k.owner.equals(external!.owner)) throw new Error("This keyring belongs to another wallet.");
  return k;
}

// ---- managing ways in (each change is one transaction the wallet signs) ----------------------------------------------------
const canManage = () => !!(unlocked && keyringData && external && programId) && !manage.busy;

async function manageAddPasskey() {
  if (!canManage() || manage.view !== "list") return;
  mdispatch({ type: "busy", label: MANAGE_COPY.addPasskeyBusy });
  try {
    const { envelope, replaces } = await addPasskey(kctx(), keyringData!, unlocked!, { rpId, userAgent: navigator.userAgent });
    mdispatch({ type: "relabel", label: MANAGE_COPY.signing });
    await send(await putKeyringEnvelopeIx(chainSetup().program, { owner: external!.owner, expectedVersion: keyringData!.version, envelope }));
    keyringData = (await readKeyring()) ?? keyringData;
    mdispatch({ type: "done", notice: replaces ? MANAGE_COPY.replaced : MANAGE_COPY.added });
  } catch (e) { mdispatch({ type: "failed", message: keyMsg(e) }); }
}

/** Adds the wallet-signature way in: two signatures over the SIWS text, then the transaction that stores the envelope. */
async function manageAddWallet() {
  if (!canManage() || manage.view !== "list" || !walletWayInSite) return;
  mdispatch({ type: "busy", label: MANAGE_COPY.addWalletBusy });
  try {
    const { envelope, replaces } = await addWalletWayIn(kctx(), keyringData!, unlocked!, { domain: location.host, signMessage: walletSigner() });
    mdispatch({ type: "relabel", label: MANAGE_COPY.signing });
    await send(await putKeyringEnvelopeIx(chainSetup().program, { owner: external!.owner, expectedVersion: keyringData!.version, envelope }));
    keyringData = (await readKeyring()) ?? keyringData;
    mdispatch({ type: "done", notice: replaces ? MANAGE_COPY.walletReplaced : MANAGE_COPY.walletAdded });
  } catch (e) { mdispatch({ type: "failed", message: keyMsg(e) }); }
}

function manageNewCode() {
  if (!canManage() || manage.view !== "list") return;
  wipeNewCode();
  newCode = startNewRecoveryCode();
  mdispatch({ type: "new-code", typeBackGroup: newCode.typeBackGroup });
}
function wipeNewCode() { newCode?.secret.fill(0); newCode = null; newCodeEnvelope = null; }

/** Checks the four typed characters, then has the wallet sign the new recovery envelope into the keyring. */
async function manageSaveCode(typed: string) {
  if (!canManage() || manage.view !== "new-code" || manage.step !== "type-back" || !newCode) return;
  if (!newCodeEnvelope) {
    if (!confirmNewRecoveryCode(newCode, typed).ok) { mdispatch({ type: "failed", message: SETUP_ERROR_COPY["type-back"] }); return; }
    try { newCodeEnvelope = newRecoveryEnvelope(kctx(), keyringData!, unlocked!, newCode); }
    catch (e) { mdispatch({ type: "failed", message: keyMsg(e) }); return; }
  }
  mdispatch({ type: "busy", label: MANAGE_COPY.signing });
  try {
    await send(await putKeyringEnvelopeIx(chainSetup().program, { owner: external!.owner, expectedVersion: keyringData!.version, envelope: newCodeEnvelope }));
    keyringData = (await readKeyring()) ?? keyringData;
    wipeNewCode();
    mdispatch({ type: "done", notice: MANAGE_COPY.codeReplaced });
  } catch (e) { mdispatch({ type: "failed", message: keyMsg(e) }); }
}

function manageAskRemove(kind: EnvelopeKind, idHex: string) {
  if (!canManage() || manage.view !== "list") return;
  try {
    const c = checkRemoval(keyringData!, kind, idFromHex(idHex));
    if (!c.ok) { mdispatch({ type: "failed", message: UNLOCK_ERROR_COPY[c.code] }); return; }
    mdispatch({ type: "ask-remove", kind, idHex, warn: c.warn });
  } catch (e) { mdispatch({ type: "failed", message: keyMsg(e) }); }
}

/** Called only by the in-page confirm button. Checks the removal again against the keyring as read now. */
async function manageRemove() {
  if (!canManage() || manage.view !== "list" || !manage.confirm) return;
  const { kind, idHex } = manage.confirm;
  mdispatch({ type: "busy", label: MANAGE_COPY.signing });
  try {
    keyringData = (await readKeyring()) ?? keyringData;
    const id = idFromHex(idHex);
    const c = checkRemoval(keyringData!, kind, id);
    if (!c.ok) { mdispatch({ type: "failed", message: UNLOCK_ERROR_COPY[c.code] }); return; }
    await send(await removeKeyringEnvelopeIx(chainSetup().program, { owner: external!.owner, expectedVersion: keyringData!.version, kind: ENVELOPE_KIND_BYTE[kind], id }));
    keyringData = (await readKeyring()) ?? keyringData;
    mdispatch({ type: "done", notice: MANAGE_COPY.removed });
  } catch (e) { mdispatch({ type: "failed", message: keyMsg(e) }); }
}

/** Drops the wallet sign-in key from the keyring once no position of this wallet uses it. */
async function manageDropOld() {
  if (!canManage() || manage.view !== "list" || state.step !== "ready") return;
  mdispatch({ type: "busy", label: MANAGE_COPY.signing });
  try {
    keyringData = (await readKeyring()) ?? keyringData;
    // Decided from every account of this wallet as read now, not from the lists on screen.
    const mine = await (chainSetup().program.account as any).zkAccount.all([{ memcmp: { offset: 8 + 32, bytes: external!.owner.toBase58() } }]); // eslint-disable-line @typescript-eslint/no-explicit-any
    const out = dropPrevious(kctx(), keyringData!, unlocked!, countOpenedByPrevious(keySets, mine.map(({ publicKey, account }: any) => // eslint-disable-line @typescript-eslint/no-explicit-any
      ({ account: publicKey, status: Object.keys(account.status)[0], memo: Uint8Array.from(account.memo) }))));
    await send(await setKeyringSecretsIx(chainSetup().program, { owner: external!.owner, expectedVersion: out.expectedVersion, secrets: out.secrets }));
    unlocked!.payload.prev?.secret.fill(0);
    unlocked!.payload = out.payload;
    unlocked!.secretsSeen = out.secrets;
    keySets = keySets.slice(0, 1);
    keyringData = (await readKeyring()) ?? keyringData;
    mdispatch({ type: "done", notice: MANAGE_COPY.droppedOld });
  } catch (e) { mdispatch({ type: "failed", message: keyMsg(e) }); }
}

function manageCancel() {
  if (manage.busy) return;
  wipeNewCode();
  mdispatch({ type: "cancel" });
}

/**
 * Takes the key sets of a keyring as this tab's keys, the current key first. A previous key that came from wallet sign-in
 * also gets the master secret of the old proof curve, so its pre-upgrade positions are still recognised.
 */
function adoptKeySets(sets: { keys: ZkKeys; memo: MemoKey }[], seed: Uint8Array | null) {
  keySets = sets.map((x) => (seed && x.memo.keyVersion === MEMO_KEY_V1 ? { ...x, keys: Object.assign(x.keys, { legacyMasterSecret: legacyMasterFromSeed(seed) }) } : x));
  keys = keySets[0].keys;
  memoVersion = keySets[0].memo.keyVersion;
  keyFor.clear(); openings.clear();
  // The view key is now the new key's: publish it again.
  viewKeys.reset(); sdispatch({ type: "viewing", status: "unknown", error: null });
}

async function useUnlocked(u: Unlocked) {
  // The keyring may also carry the key of positions opened before (a move from wallet sign-in, or a change of key): scan uses every set.
  unlocked = u;
  adoptKeySets(u.keySets, u.payload.prev?.kind === "v1-seed" ? u.payload.prev.secret : null);
  const used = storage();
  if (used) recordUse(used, kctx(), u, Date.now());
  kdispatch({ type: "unlocked", via: u.kind });
  dispatch({ type: "keys-ready" });
  try {
    await readMarkets();
    dispatch({ type: "scanned", entries: await scan() });
  } catch (e) { dispatch({ type: "error", message: msg(e) }); }
}

async function unlockPasskey() {
  if (!keyringData || !external || keyringPanel.mode !== "unlock" || keyringPanel.busy) return;
  kdispatch({ type: "unlock-busy", via: "passkey" });
  try { await useUnlocked(await unlockWithPasskey(kctx(), keyringData, { rpId })); }
  catch (e) { kdispatch({ type: "unlock-failed", message: keyMsg(e) }); }
}

/** The connected wallet's signMessage, for the SIWS text of the wallet-signature way in. */
const walletSigner = (): SignMessage => {
  const ext = external!;
  return async (message) => {
    const [{ signature }] = await ext.wallet.features["solana:signMessage"].signMessage({ account: ext.account, message });
    return signature as Uint8Array;
  };
};

async function unlockWallet() {
  if (!keyringData || !external || keyringPanel.mode !== "unlock" || keyringPanel.busy) return;
  kdispatch({ type: "unlock-busy", via: "wallet" });
  try { await useUnlocked(await unlockWithWallet(kctx(), keyringData, { domain: location.host, signMessage: walletSigner() })); }
  catch (e) { kdispatch({ type: "unlock-failed", message: keyMsg(e) }); }
}

async function unlockCode(text: string) {
  if (!keyringData || !external || keyringPanel.mode !== "unlock" || keyringPanel.busy) return;
  kdispatch({ type: "unlock-busy", via: "code" });
  try { await useUnlocked(unlockWithRecoveryCode(kctx(), keyringData, text)); }
  catch (e) { kdispatch({ type: "unlock-failed", message: keyMsg(e) }); }
}

/** Picks a market: the form, the feed and the open button follow it; positions of every market stay listed. */
function selectMarket(id: number) {
  dispatch({ type: "select-market", id });
  void refreshFeed();
  void poll();
}

function disconnect() {
  if (unlocked) lock(unlocked);
  if (setupDraft) wipeSetup(setupDraft);
  unlocked = null; setupDraft = null; setupResult = null; keyringData = null; memoVersion = MEMO_KEY_V1; keyringPanel = initialKeyringPanel;
  dropLegacy(); keySets = []; keyFor.clear(); wipeNewCode(); manage = initialManage;
  external = null; keys = null; program = null; connection = null; walletLabel = ""; viewKeys.reset();
  openings.clear(); refundChecks.clear(); fileCache.clear(); tried.clear();
  socialApi.signOut(); social = reduceSocial(social, { type: "reset" });
  void terminateProver();
  dispatch({ type: "disconnect" });
}

const handlers = {
  connect: () => void connect(),
  disconnect,
  signIn: () => void signIn(),
  keyring: {
    setup: () => void setupBegin(),
    move: () => void setupBegin(true),
    retryPasskey: () => void setupPasskey(),
    codeSaved: () => kdispatch({ type: "setup", action: { type: "code-saved" } }),
    backToCode: () => kdispatch({ type: "setup", action: { type: "back-to-code" } }),
    typeBack: (text: string) => setupTypeBack(text),
    save: () => void setupSave(),
    cancel: () => setupCancel(),
    unlockPasskey: () => void unlockPasskey(),
    unlockWallet: () => void unlockWallet(),
    openCode: () => kdispatch({ type: "open-code" }),
    unlockCode: (text: string) => void unlockCode(text),
    retryCheck: () => void checkKeyring(),
    manageAddPasskey: () => void manageAddPasskey(),
    manageAddWallet: () => void manageAddWallet(),
    manageNewCode: () => manageNewCode(),
    manageCodeSaved: () => mdispatch({ type: "code-saved" }),
    manageBackToCode: () => mdispatch({ type: "back-to-code" }),
    manageSaveCode: (text: string) => void manageSaveCode(text),
    manageAskRemove: (kind: EnvelopeKind, idHex: string) => manageAskRemove(kind, idHex),
    manageRemove: () => void manageRemove(),
    manageCancel: () => manageCancel(),
    manageDropOld: () => void manageDropOld(),
  },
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
  refundOutdated: (a: string) => void doRefundOutdated(a),
  /** Only from a pending open's "Fill it now" button. */
  fillNow: (a: string) => void doSelfFill(a),
  withdrawClaim: (id: number) => void doWithdrawClaim(id),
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
