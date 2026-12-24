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
  findKeySet, sessionKeySets, sessionOpeners, openersOrLast, openerFor, openerOf, type AccountOpener, liveSessions, SESSION_LIVE_COPY, legacySeed, openShareAny, payout, rangeAround, accruedFundingIndex, bandNear, rangeOnGrid, openOk, zkProgram, marketPda, marketExtPda, accountPda, requestOpenIx, refreshIx, requestCloseIx, settleIx, settleAndCloseIx, closeAccountIx, parsePriorityFee, fillOpenIx, fillCloseIx, withdrawClaimIx, claimPda, proofOfIdl, proofOutdated, type ZkProgram, type ProverFiles, type Circuit,
} from "../../src/zk/index";
import { sealHash, thesisNonce } from "../../src/zk/thesisseal";
import idl from "../../../target/idl/ringside_zk_perps.json";
import { SELF_FILL_FINAL_ERRORS, initialState, marketIdsToRead, marketListed, openOffered, openPreview, openRefusal, marketLayout, positionView, randomAccountId, reduce, sameSignature, socialCoin, type ChainAccount, type ConfirmKind, type Event as PageEvent, type MarketView, type ScanEntry, type State, type Status } from "./state";
import { mount, type FaucetView } from "./view";
import { COPY } from "../../src/zk/page/copy";
import { refundChecks as newRefundChecks, refundOutdatedPosition } from "../../src/zk/page/outdated";
import { friendlyError, outdatedCodes, priceErrorCodes, priceUnavailableCodes, proofRefusedCodes } from "../../src/zk/page/errors";
import { classifyOpening, legacyMasterFromSeed, legacyMasterSecret, type Opening } from "../../src/zk/legacy";
import { cacheStorageFiles, fetchProvingFile, prefetchProving, pruneProvingCache } from "../../src/zk/page/provingfiles";
import { createPageProver } from "../../src/zk/page/proving";
import type { WorkerLike } from "../../src/zk/prover-worker-core";
import ProverWorker from "../../src/zk/prover-worker?worker&inline";
import { createSocialApi, createViewKeyPublisher, initialSocial, parseShareTarget, reduceSocial, type ReceivedShare, type SocialEvent, type SocialState } from "../../src/zk/page/social";
import { resolveDomain } from "../../src/zk/page/domain";
import { resolveCluster } from "../../src/zk/page/cluster";
import { endpointGuard, fallbackMarkets, listUpdate, loadMarketsInfo, marketOwnerOk, resolveMarketId, startMarkets } from "../../src/zk/page/markets";
import { pageMark, pagePriceSource, priceAccounts, priceRemaining, closePriceAccess, type PageMark, type PagePriceSource } from "../../src/zk/page/price";
import { programIds } from "../../src/programids";
import { lateOpenFromHistory, forgetLateOpen } from "../../src/zk/page/lateopen";
import { isLateOpen, lifeKey, listedLife, selfFillOffer } from "../../src/zk/page/state";
import { PythSolanaReceiver } from "@pythnetwork/pyth-solana-receiver";
import { requestTime } from "../../src/zk/filltarget";
import { proxyHermes, pythSelfFill, type FillChain, type ReceiverLike } from "../../src/zk/page/pythfill";
import { liveLeftovers, recoverLeftovers, rpcFillChain } from "../../src/zk/page/pythleftovers";
// The faucet client (and the claim message from src/zk/faucet.ts) is imported here, in the pilot entry only: the paper-only app never loads this file.
import { createFaucetClient, FaucetClientError, resolveFaucetBase } from "../../src/zk/page/faucet";
import { openGate, OPEN_GATE_COPY } from "../../src/zk/page/opengate";
import { lacksSol, markFate, resolveChange, sendFate, type Fate, type Outcome } from "../../src/zk/page/outcome";
import { firstSeenHeight, type Seen } from "../../src/zk/page/seen";
// Passkey keys (passkey plan PRs 6 to 9): set-up, unlock (passkey, wallet signature over the site's SIWS text, recovery code), managing ways in and the card's pure state.
import {
  keyringPda, decodeKeyring, initKeyringIx, startSetup, sameBytes, enrollPasskey, confirmRecoveryCode, finishSetup, wipeSetup, unlockOrder,
  unlockWithPasskey, unlockWithRecoveryCode, lock, recordUse, passkeyEnvelopeId,
  addPasskey, countOpenedByPrevious, countUnopened, startNewRecoveryCode, confirmNewRecoveryCode, newRecoveryEnvelope, checkRemoval, dropPrevious, readLastUse,
  addWalletWayIn, unlockWithWallet, canGoPasskeyOnly, isSiwsDomain, type SignMessage,
  putKeyringEnvelopeIx, removeKeyringEnvelopeIx, setKeyringSecretsIx, rekeyKeyringIx, ENVELOPE_KIND_BYTE,
  startRekey, rekeyPasskey, rekeyWallet, dropRekeyWallet, rekeyProgress, sealRekey, wipeRekey, type RekeyDraft, type SealedRekey, type RekeyProgress, MAX_ENVELOPES, parseEnvelope, UNLOCK_ERROR_COPY, type NewCodeDraft, type EnvelopeKind, PasskeyError, SetupError, UnlockError, SETUP_ERROR_COPY, MEMO_KEY_V1,
  type KeyringAccount, type SetupDraft, type SetupResult, type Unlocked, type MemoKeyVersion, type StorageLike, type MemoKey, type ZkKeys,
} from "../../src/zk/index";
import { initialKeyringPanel, passkeyGate, passkeySetupsOn, reduceKeyring, walletSignInAllowed, KEYRING_COPY, type KeyringEvent, type KeyringPanel } from "../../src/zk/page/keyring";
import { listWaysIn, idFromHex, reduceManage, initialManage, MANAGE_COPY, type ManageEvent, type ManagePanel, type WayIn } from "../../src/zk/page/manage";
import { sendSettle, settleCloseDecision, sharedAccounts } from "../../src/zk/page/settleclose";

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
// Optional priority fee for proof transactions, in micro-lamports per compute unit (src/zk/program.ts). Unset on devnet.
// @ts-ignore Vite replaces this literal expression at build time
const priorityMicroLamports = parsePriorityFee(import.meta.env.VITE_ZK_PRIORITY_FEE as string | undefined);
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

// Pyth self-fill: off unless the build says this site serves the Hermes proxy at /hermes (compose service zk-hermes-proxy). Without it the page
// offers no Pyth fill and reads nothing for one.
// VITE_ZK_HERMES_PROXY=1, read once in vite.config.ts, which also leaves the receiver SDK out of the build without it.
declare const __ZK_PYTH_FILLS__: boolean;
const PYTH_FILLS = __ZK_PYTH_FILLS__;
let state: State = initialState({ ok: configured, missing: [...new Set(missing)], markets: startMarkets(socialBase, fallback), pythFills: PYTH_FILLS });
/** The coin the social service knows the selected market by, or null (a market only found on chain): no feed or thesis call is made for it. */
const currentCoin = (): string | null => socialCoin(state);
// Off unless the build names a watchtower: without one the page says nothing about it (docs/watchtower.md section 10).
// @ts-ignore Vite replaces this literal expression at build time
const watchtowerConfigured = ((import.meta.env.VITE_ZK_WATCHTOWER ?? "") as string).trim() === "1";
// A link to the page of the program used before a restart, served at /private-old/ (docs/zk-bls12381-cutover.md). Off unless the build asks for it.
// @ts-ignore Vite replaces this literal expression at build time
const oldPageLink = ((import.meta.env.VITE_ZK_OLD_PAGE ?? "") as string).trim() === "1";
const render = mount(document.getElementById("app")!, watchtowerConfigured, oldPageLink);
let walletLabel = "";
let social: SocialState = initialSocial();
// A scan can end after the tab locked: with no keys its result would list every position as not openable.
const dispatch = (e: PageEvent) => { if (e.type === "scanned" && !keys) return; state = reduce(state, e); paint(); };
const sdispatch = (e: SocialEvent) => { social = reduceSocial(social, e); paint(); };
let faucet: FaucetView = { enabled: faucetBase !== "", remaining: null, busy: false, notice: null, error: null };
const paint = () => render(state, handlers, walletLabel, { enabled: socialBase !== "" && configured, state: social, coin: currentCoin() }, faucet, keyringView());

// ---- wallet (Wallet Standard, as in paperonly.ts / main.ts) -------------------------------------------------------------------
type StdAccount = { address: string; publicKey: Uint8Array };
type StdWallet = { name: string; features: Record<string, any>; chains: string[]; accounts?: readonly { address: string }[] }; // eslint-disable-line @typescript-eslint/no-explicit-any
const registered: StdWallet[] = [];
const register = (...ws: StdWallet[]) => { for (const w of ws) if (!registered.includes(w)) registered.push(w); return () => {}; };
window.addEventListener("wallet-standard:register-wallet", (e: Event) => (e as CustomEvent).detail?.({ register }));
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));
const usable = () => registered.filter((w) => "standard:connect" in w.features && "solana:signMessage" in w.features && "solana:signTransaction" in w.features && w.chains.some((c) => c.startsWith("solana:")));

let external: { wallet: StdWallet; account: StdAccount; owner: PublicKey } | null = null;
// Counts wallet sessions. Anything that awaits (a prompt, the wallet, the chain) checks that its session is still the one
// before it takes keys or asks the wallet for anything more.
let session = 0;
/** A check that the connected wallet is still the one connected now. */
function sameSession(): () => boolean {
  const s = session, address = external?.account.address;
  return () => session === s && external !== null && external.account.address === address && !walletSwitched();
}
/** `sameSession` as a guard: throws once the wallet is no longer the one connected when this was called. */
function walletStill(): () => void {
  const same = sameSession();
  return () => { if (!same()) throw new Error(COPY.fillWalletChanged); };
}
/** True once the wallet no longer lists the connected account (the user switched accounts inside the wallet). */
function walletSwitched(): boolean {
  const list = external?.wallet.accounts;
  return !!list && list.length > 0 && !list.some((a) => a.address === external!.account.address);
}
// Whose keys `keys` are, and for keyring keys the sealed secrets they were opened from (null: wallet sign-in keys).
let keysFor: { owner: string; secrets: Uint8Array | null } | null = null;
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
// Counts key sets taken (adoptKeySets). A scan that started under an earlier one must not write what it found: after a
// rekey the same index names another key.
let keyGeneration = 0;
// A position a session opened has keys of its own, derived from one of those sets and the session's address (sessionkeys.ts).
const sessionKeysFor = new Map<string, KeyMaterial>();
let lastOpeners = new Map<string, AccountOpener>(); // kept for a scan whose lookup fails
/**
 * The account's address, as long as its key set can be told: one that is listed but not yet matched under the keys now
 * held is refused, since the current set may be the wrong one.
 */
function matched(account: string | PublicKey): string {
  const k = String(account);
  if (!sessionKeysFor.has(k) && !keyFor.has(k) && [...state.positions, ...state.preUpgrade].some((p) => p.account === k)) throw new Error("Still reading your positions. Try again in a moment.");
  return k;
}
/** The keys of the set that opened this position (the current set for an account that is not listed yet). */
const keysOf = (account: string | PublicKey): KeyMaterial => sessionKeysFor.get(matched(account)) ?? keySets[keyFor.get(String(account)) ?? 0]?.keys ?? signedIn();
// Migration only: the legacy seed of this wallet's sign-in, held in memory from a wallet sign-in until it is sealed into a keyring or the wallet disconnects.
let legacy: Uint8Array | null = null;
const dropLegacy = () => { legacy?.fill(0); legacy = null; };

// ---- passkey keys -------------------------------------------------------------------------------------------------------------
// Off unless the build names the passkey domain (VITE_ZK_PASSKEY_RP_ID; Ringside's is the app's host, app.ringsideperps.com) and the
// page is served from that host or one under it, on devnet, on the host this build signs for.
// @ts-ignore Vite replaces this literal expression at build time
const passkeySite = passkeyGate({ setting: (import.meta.env.VITE_ZK_PASSKEY_RP_ID ?? "") as string, hostname: location.hostname, cluster: CLUSTER, siteOk: siteDomain.ok, configured });
const passkeysOn = passkeySite.on;
// The separate switch for no new set-ups (VITE_ZK_PASSKEY_SETUP=off): unlocking and managing keep working.
// @ts-ignore Vite replaces this literal expression at build time
const setupsOn = passkeySetupsOn((import.meta.env.VITE_ZK_PASSKEY_SETUP ?? "") as string);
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
// A send whose reply was lost and whose result the chain doesn't show yet: what was sent may still be live.
type Pending = { fate: Fate; expectedVersion: bigint | null; applied: (k: KeyringAccount) => boolean };
let pendingCode: Pending | null = null;
let pendingSetup: Pending | null = null;
// Replacing the keys (rekey.ts), memory only: what is being put together, the bytes once sealed (a retry sends the same ones)
// and a send of them that may be live. `pendingChange` is a way-in change sent from this tab whose result isn't known.
let rekeyDraft: RekeyDraft | null = null;
let rekeySealed: SealedRekey | null = null;
let pendingRekey: Pending | null = null;
let pendingChange: Pending | null = null;
let rekeySent = false; // a rekey was handed to the wallet to sign and send, and isn't known to be dead
function wipeRekeyDraft() { if (rekeyDraft) wipeRekey(rekeyDraft); rekeyDraft = null; rekeySealed = null; pendingRekey = null; rekeySent = false; }
const mdispatch = (e: ManageEvent) => { manage = reduceManage(manage, e); paint(); };
/** Positions this wallet still has on the key from wallet sign-in (any status: a closed one still needs it to settle). */
const oldKeyCount = () => state.positions.filter((p) => p.oldKey && p.chain.status !== "done").length;
function keyringView(): { panel: KeyringPanel; code: string | null; manage: { panel: ManagePanel; ways: WayIn[]; canDropOld: boolean; rotated: boolean; canAddWallet: boolean; canKeepWallet: boolean; passkeyOnly: boolean; code: string | null; rekey: RekeyProgress | null } | null } {
  const showing = keyringPanel.mode === "setup" && keyringPanel.setup.step === "show-code";
  const open = keyringPanel.mode === "unlocked" || (keyringPanel.mode === "setup" && keyringPanel.setup.step === "done");
  const used = storage();
  const m = open && passkeysOn && unlocked && keyringData && external ? {
    panel: manage,
    ways: listWaysIn(keyringData.envelopes, used ? readLastUse(used, kctx()) : {}),
    canDropOld: unlocked.payload.prev !== null && state.step === "ready" && oldKeyCount() === 0,
    rotated: unlocked.payload.prev?.kind === "v2-root",
    canKeepWallet: walletWayInSite,
    rekey: manage.view === "rekey" && rekeyDraft ? rekeyProgress(rekeyDraft) : null,
    canAddWallet: walletWayInSite && !unlockOrder(keyringData.envelopes).includes("wallet"),
    passkeyOnly: canGoPasskeyOnly(keyringData.envelopes),
    code: manage.view === "new-code" && manage.step === "show" && newCode ? newCode.code
      : manage.view === "rekey" && manage.step === "show" && rekeyDraft ? rekeyDraft.code.code : null,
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
/**
 * Signs and sends for the wallet connected now; nothing is signed once it changed. `check` runs right before the wallet
 * signs and again before the signed transaction is sent. A thrown error records whether it may still land (outcome.ts).
 */
async function send(ixs: TransactionInstruction[], check?: () => Promise<void>): Promise<string> {
  const same = sameSession();
  let fate: Fate = { mayLand: false, lastValidBlockHeight: 0 };
  try {
    const { connection: conn } = chainSetup();
    const tx = new Transaction().add(...ixs);
    tx.feePayer = external!.owner;
    const bh = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = bh.blockhash;
    const stillSame = async () => { await check?.(); if (!same()) throw new Error(OPEN_GATE_COPY["wallet-changed"]); };
    await stillSame();
    const signed = await signTx(tx);
    await stillSame();
    fate = { mayLand: true, lastValidBlockHeight: bh.lastValidBlockHeight };
    // From here on no reply says it can't land: an error from the RPC may follow a transaction it passed on (outcome.ts).
    const sig = await conn.sendRawTransaction(signed.serialize(), { skipPreflight: false });
    const res = await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
    if (res.value.err) throw new Error("The transaction failed on chain.");
    return sig;
  } catch (e) { throw markFate(e, fate); }
}
/** What became of a change to the keyring whose transaction threw. */
const outcomeOf = (p: Pending): Promise<Outcome> => resolveChange({
  ...p, read: () => readKeyring(),
  final: async () => {
    const { blockHeight, absoluteSlot } = await chainSetup().connection.getEpochInfo("finalized");
    if (blockHeight === undefined) throw new Error("the node gave no block height");
    return { height: blockHeight, k: await readKeyring(external!.owner, { commitment: "finalized", minContextSlot: absoluteSlot }) };
  },
});

// ---- proving files (kept in Cache Storage, held as bytes in memory, hashed on every load) -----------------------------------
const fileCache = new Map<Circuit, Promise<ProverFiles>>(); // the promise: a proof asked for during the prefetch waits for it
const provingCache = cacheStorageFiles(typeof caches === "undefined" ? undefined : caches, location.href);
// SHA-256 of each proving file this build was made with (vite.config.ts).
declare const __ZK_PROVING_HASHES__: Record<string, string>;
function files(c: Circuit): Promise<ProverFiles> {
  const hit = fileCache.get(c);
  if (hit) return hit;
  const get = (n: string) => fetchProvingFile(n, __ZK_PROVING_HASHES__, (url, init) => fetch(url, init), provingCache);
  const f = (async () => ({ wasm: await get(`${c}.wasm`), zkey: await get(`${c}_final.zkey`) }))();
  fileCache.set(c, f);
  f.catch(() => { if (fileCache.get(c) === f) fileCache.delete(c); });
  return f;
}
// Proofs are made in a Web Worker so the page does not freeze (src/zk/page/proving.ts). The worker's code is inside this bundle: it
// takes the page's CSP and is always from the same build.
const prover = createPageProver({ spawn: typeof Worker === "undefined" ? null : () => new ProverWorker() as unknown as WorkerLike, files: (c) => files(c) as Promise<{ wasm: Uint8Array; zkey: Uint8Array }>, inThread: prove, resetInThread: () => void terminateProver() });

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
  requestSlot: big(a.requestSlot), createdSlot: big(a.createdSlot), rangeLifetimeSecs: Number(a.rangeLifetimeSecs), seq: big(a.seq),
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
const openings = new Map<string, Opening>(); // "set:account:createdSlot" -> what its commitment matches under that key set (checked once each)
const forgetOpening = (account: string) => { for (const k of [...openings.keys()]) if (k.includes(`:${account}:`)) openings.delete(k); };
const refundChecks = newRefundChecks(); // account and createdSlot -> the program's answer about a refund
/** Recover this wallet's positions from the chain alone: every account the wallet owns in this program (one scan, all markets), memo opened with the memo key. */
async function scan(): Promise<{ entries: ScanEntry[]; sessionsUnread: boolean }> {
  const { program: p } = chainSetup();
  const ids = new Map<string, number>(state.markets.map((m) => [marketKey(m.id).toBase58(), m.id] as const));
  const all = await (p.account as any).zkAccount.all([{ memcmp: { offset: 8 + 32, bytes: external!.owner.toBase58() } }]);
  const out: ScanEntry[] = [];
  const generation = keyGeneration;
  const { openers, unread } = await openersOrLast(() => sessionOpeners(chainSetup().connection, programId!, external!.owner), lastOpeners);
  lastOpeners = openers;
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
      const late = await lateOpenFromHistory(chainSetup().connection, publicKey, chain.createdSlot);
      if (late !== null) chain.lateOpenEvent = late;
    }
    // Its proof version or keys differ from this page's IDL: the page makes no proof for it, and the program is asked whether it is outdated
    // (the IDL may be the stale one). Sorted out before the memo, which neither a refund nor a close needs.
    if (proofOutdated(account, proofOfIdl(p.idl))) {
      const refundCheck = chain.status === "done" ? "unknown" : await refundChecks.get(chain.account, refundProbe(marketId, publicKey), chain.createdSlot);
      out.push({ chain, memo: null, outdated: true, refundCheck, marketId });
      continue;
    }
    const k = publicKey.toBase58(), life = chain.createdSlot;
    const bytes = Uint8Array.from(account.memo);
    let preUpgrade = false;
    // The first key set whose memo key opens the memo and whose keys made the on-chain commitment; a memo that decrypts but
    // matches neither commitment is not a position these keys made.
    const among = (sets: typeof keySets, tag: string) => findKeySet(sets, publicKey, bytes, async (ks, memo) => {
      const ck = `${generation}:${tag}${sets.findIndex((x) => x.keys === ks)}:${k}:${life}`;
      if (!openings.has(ck)) openings.set(ck, await classifyOpening(ks, publicKey, memo, bytes, Uint8Array.from(account.commitment)));
      const o = openings.get(ck)!;
      preUpgrade = o === "preUpgrade";
      return o !== "foreign";
    });
    // For an account a session opened, the keys that session was given come first.
    const session = openerFor(openers, k, account.createdSlot);
    const own = session ? sessionKeySets(keySets, session) : [];
    const bySession = session ? await among(own, "s") : null;
    const found = bySession ?? await among(keySets, "");
    if (generation !== keyGeneration) return scan();
    if (bySession) sessionKeysFor.set(k, own[bySession.index].keys); else sessionKeysFor.delete(k);
    if (found) keyFor.set(k, found.index); else keyFor.delete(k);
    out.push({ chain, memo: found?.plain ?? null, preUpgrade: !!found && preUpgrade, marketId, oldKey: (found?.index ?? 0) > 0 });
  }
  if (generation !== keyGeneration) return scan();
  return { entries: out, sessionsUnread: unread };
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

const confirmed = new Set<number>(); // markets whose extension had the size this page's IDL gives it
/**
 * Whether something may be opened on this market: its extension has the size the IDL says. Asked before anything is decoded,
 * of every listed market not yet confirmed. Another size is a mismatch of page and program, final for this page. No account,
 * or a read that fails, holds back opens on that market only and is asked again next time. Never throws.
 */
async function programConfirmed(marketId: number = state.marketId): Promise<boolean> {
  const listed = marketIdsToRead(state);
  const ids = listed.filter((id) => !confirmed.has(id));
  if (!state.programMismatch && ids.length) {
    let datas: (Uint8Array | null)[] = [];
    let size = 0, marketSize = 0;
    try {
      const { connection: conn, program: p } = chainSetup();
      size = p.coder.accounts.size("zkMarketExt");
      marketSize = p.coder.accounts.size("zkMarket");
      const at = [...ids.map((id) => marketKey(id)), ...ids.map((id) => marketExtPda(p.programId, marketKey(id)))];
      datas = (await conn.getMultipleAccountsInfo(at, "confirmed")).map((i) => i?.data ?? null);
    } catch { /* unconfirmed: read again next time */ }
    ids.forEach((id, i) => {
      const found = marketLayout(datas[i] ?? null, marketSize, datas[ids.length + i] ?? null, size);
      if (found === "mismatch") { dispatch({ type: "program-mismatch" }); return; }
      if (found === "ok") confirmed.add(id);
      dispatch({ type: "layout", marketId: id, ok: found === "ok" });
    });
  }
  return !state.programMismatch && (confirmed.has(marketId) || !listed.length);
}

/**
 * Before a set-up or a keyring write: refused only for a real mismatch. `beforePrompt`: some browsers open a passkey prompt
 * only right after a tap, so what was read ahead (at connect) counts and a new read runs beside the prompt. The write that
 * follows asks again and waits.
 */
async function layoutRefused(beforePrompt = false): Promise<boolean> {
  const read = programConfirmed();
  if (!beforePrompt) await read;
  return !!state.programMismatch;
}

/** What to show for a failed read: under a mismatch the decoder's own words say nothing useful. */
const readError = (e: unknown) => (state.programMismatch ? COPY.programMismatch : msg(e));

/** The first read with a set of keys. A market that can't be read does not stop the scan: positions elsewhere keep their ways out. */
async function loadPositions() {
  await programConfirmed();
  let failed: unknown;
  await readMarkets().catch((e) => { failed = e; });
  try { dispatch({ type: "scanned", ...await scan() }); }
  catch (e) { if (!state.programMismatch) throw e; failed = e; }
  if (failed !== undefined) dispatch({ type: "scan-failed", message: readError(failed) });
}

async function poll() {
  if (!external || !keys || state.step === "signing" || state.step === "needs-signin") return;
  void readLeftovers(); // the rent of an earlier fill does not wait for the reads below to work
  try {
    await programConfirmed();
    let failed: unknown;
    await readMarkets().catch((e) => { failed = e; });
    dispatch({ type: "scanned", ...await scan() });
    if (failed !== undefined) dispatch({ type: "scan-failed", message: readError(failed) });
    void autoRefresh();
    void readClaims();
  } catch (e) { dispatch({ type: "scan-failed", message: readError(e) }); }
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
    const job = prover.session();
    const { program: p, connection: conn } = chainSetup();
    const owner = external!.owner;
    if (!await programConfirmed(marketId)) throw new Error(openRefusal(state) ?? COPY.openUnconfirmed);
    const used = signedIn();
    const same = sameSession();
    /** The open rule (opengate.ts), on the chain as read now. */
    const allowed = async () => {
      const keyring = await readKeyring(owner);
      const firstOpen = passkeysOn && !keyring && (await accountsOf(owner)).length === 0;
      const held = keysFor;
      const gate = openGate({
        passkeysOn, keyringKeys: !!held?.secrets, firstOpen, envelopes: keyring?.envelopes ?? null, setupsPaused: !setupsOn,
        walletChanged: !same() || keys !== used || held?.owner !== owner.toBase58(), setupPending: setupDraft !== null,
        keysStale: !!(keyring && held?.secrets && !sameBytes(keyring.secrets, held.secrets)),
      });
      if (!gate.ok) throw new Error(OPEN_GATE_COPY[gate.reason]);
    };
    await allowed();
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
    const opening = await newOpening(used, account, { side, N: o.N, tierIndex, widthBps: o.widthBps }, { keyVersion: memoVersion });
    const w = await openWitness({
      posSecret: opening.posSecret, salt: opening.salt, side, N: o.N, C: o.C, account, owner, seq: 0n, paramsVersion: BigInt(m.raw.paramsVersion),
      bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, Fmax: fmax, maintBps: BigInt(m.raw.maintBps), maxLev: BigInt(m.raw.maxLev), maxNotional: big(m.raw.maxNotional),
    });
    dispatch({ type: "busy", label: COPY_PROVING });
    const proof = await job.prove("open", w);
    // The band and range were built around the mark we read. The program accepts them after a small move (band_near, range_on_grid);
    // if the price moved further while proving, it would refuse. Say so before asking the wallet.
    const m2 = priced(await readMarket(marketId));
    if (!bandNear(m2.view.bandBps, band.lo, band.hi, m2.view.markQ64) || !rangeOnGrid(m2.view.rangeWidthsBps, range.lo, range.hi, m2.view.markQ64))
      throw new Error(COPY.priceMoved);
    dispatch({ type: "busy", label: "Sending to the chain" });
    await send(await requestOpenIx(p, { marketId, owner, accountId, ownerUsdc: usdc, commitment: be32(opening.commitment), tierIndex, bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, proof, memo: opening.memo, remaining: priceRemaining(m.source), priceKind: m.view.priceKind, priorityMicroLamports }), allowed);
  });
}
const COPY_PROVING = COPY.proving;

const tried = new Map<string, number>(); // account and createdSlot -> last auto-refresh attempt (ms), so a failing refresh does not spin
async function doRefresh(account: string, manual: boolean) {
  const pos = state.positions.find((p) => p.account === account);
  if (!pos) return;
  if (!manual) tried.set(lifeKey(pos.chain), Date.now());
  await run("Refreshing your range", async () => {
    const job = prover.session();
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
    const proof = await job.prove("refresh", w);
    dispatch({ type: "busy", label: "Sending to the chain" });
    await send(await refreshIx(p, { marketId, owner, accountId: big(a.accountId), lo: range.lo, hi: range.hi, iProof, proof, remaining: priceRemaining(m.source), priceKind: m.view.priceKind, priorityMicroLamports }));
  });
}
function autoRefresh() {
  if (state.busy || !keys) return;
  for (const p of state.positions) {
    if (!positionView(state, p).refreshDue) continue;
    if (Date.now() - (tried.get(lifeKey(p.chain)) ?? 0) < RETRY_AFTER_MS) continue;
    void doRefresh(p.account, false);
    return;
  }
}

async function doClose(account: string) {
  // The close needs no proof or memo: also offered for a position this page or this sign-in cannot otherwise manage.
  const marketId = [...state.positions, ...state.outdated, ...state.closable].find((p) => p.account === account)?.marketId;
  const life = listedLife(state, account);
  if (marketId === undefined || life === undefined) return;
  await run("Requesting close", async () => {
    const { program: p } = chainSetup();
    const a = await (p.account as any).zkAccount.fetch(new PublicKey(account));
    // The program reads the market's price at the request (a close asked for late must start the out-of-range clock), so a Pyth market needs its
    // feed and a launch market needs its perps market, with the perps crank in front of the request so the anchor is current.
    const raw = await (p.account as any).zkMarket.fetch(marketKey(marketId));
    const { connection: conn } = chainSetup();
    const { remaining, pre } = await closePriceAccess(raw, new PublicKey(programIds(CLUSTER).perps), async (k) => (await conn.getAccountInfo(k, "confirmed"))?.data ?? null);
    await send([...pre, ...(await requestCloseIx(p, { marketId, owner: external!.owner, accountId: big(a.accountId), accountCreatedSlot: life, remaining }))]);
  });
}

async function doSettle(account: string) {
  const pos = state.positions.find((p) => p.account === account);
  if (!pos) return;
  await run("Preparing your settlement", async () => {
    const job = prover.session();
    const { program: p } = chainSetup();
    const owner = external!.owner;
    const same = sameSession();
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
    const proof = await job.prove("settle", w);
    dispatch({ type: "busy", label: "Sending to the chain" });
    const ata = createAssociatedTokenAccountIdempotentInstruction(owner, dest, owner, mint);
    const args = { marketId, owner, accountId: big(a.accountId), accountCreatedSlot: big(a.createdSlot), dest, p: P, proof, priceKind: m.view.priceKind, priorityMicroLamports };
    // Settle and reclaim the rent in one transaction, unless something on the social service may still read this account (src/zk/page/settleclose.ts).
    const { close } = settleCloseDecision(account, { socialOn: socialBase !== "", feed: await feedFor(marketId), revealed: social.revealed, given: await sharedAccounts(socialBase ? socialApi : null) });
    const done = await sendSettle({
      close, send,
      still: () => { if (!same()) throw new Error("The connected wallet changed, so nothing was sent. Try again."); },
      alone: async () => [ata, ...(await settleIx(p, args))],
      combined: async () => [ata, ...(await settleAndCloseIx(p, args))],
      simulate: (ixs) => simulate(owner, ixs),
    });
    if (done === "closed") { forgetOpening(account); keyFor.delete(account); sessionKeysFor.delete(account); }
  });
}
/** The social feed of a market's coin, read now; null when the social service is off, the coin is unknown or the read fails. */
async function feedFor(marketId: number) {
  const coin = state.markets.find((m) => m.id === marketId)?.coin;
  if (!socialBase || !coin || coin.startsWith("#")) return null;
  try { return await socialApi.feed(coin); } catch { return null; }
}
/** Simulates what the wallet would be asked to sign. */
async function simulate(payer: PublicKey, ixs: TransactionInstruction[]) {
  const { connection: conn } = chainSetup();
  const bh = await conn.getLatestBlockhash("confirmed");
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: bh.blockhash, instructions: ixs }).compileToV0Message());
  return (await conn.simulateTransaction(tx, { sigVerify: false, commitment: "confirmed" })).value;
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
    const still = walletStill();
    const { program: p, connection: conn } = chainSetup();
    const m = await readMarket(pos.marketId);
    const a = await (p.account as any).zkAccount.fetch(new PublicKey(account));
    // The address can hold another account than the one listed: that one was not offered a fill.
    if (big(a.createdSlot) !== pos.chain.createdSlot) throw new Error(COPY.selfFillChanged);
    if (PYTH_FILLS && m.source.kind === "pyth" && !selfFillOffer(state, pos)) return;
    if (PYTH_FILLS && m.source.kind === "pyth") return doPythSelfFill(pos.marketId, m.raw, m.source, a, still);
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
    await send(ixs, async () => still());
  });
}

/**
 * A Pyth market: the fill price is one historical Pyth update, fetched through this site's Hermes proxy, posted and used by this wallet
 * (src/zk/page/pythfill.ts, the keeper's fill-target rule). The accounts the post creates are closed afterwards.
 */
async function doPythSelfFill(marketId: number, raw: any, source: Extract<PagePriceSource, { kind: "pyth" }>, a: any, still: () => void) {
  still(); // the account was read for the wallet that pressed the button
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
    chain: fillChain(), still, store: window.localStorage,
    consumer: async (priceUpdate) => (kind === "open"
      ? await fillOpenIx(p, { ...acct, remaining: [priceUpdate], filler: owner, usdcMint: raw.usdcMint, ownerUsdc: getAssociatedTokenAddressSync(raw.usdcMint, owner) })
      : await fillCloseIx(p, { ...acct, remaining: [priceUpdate, source.account] }))[0],
  });
  await readLeftovers();
  if (!done.closed) throw new Error(COPY.pythRentLeft);
}

const fillChain = (): FillChain => rpcFillChain(chainSetup().connection);

/** How many of this wallet's earlier Pyth fills left accounts open (noted in this browser; only public addresses). Asks the wallet nothing. */
async function readLeftovers() {
  if (!PYTH_FILLS || !external) return;
  const same = sameSession(), wallet = external.owner;
  try {
    const count = (await liveLeftovers({ store: window.localStorage, wallet, chain: fillChain() })).length;
    if (same() && count !== (state.pythLeftovers ?? 0)) dispatch({ type: "pyth-leftovers", count });
  } catch { /* asked again on the next poll */ }
}

/** Only from the "Recover temporary rent" button: closes those accounts, rent back to this wallet. */
async function doRecoverRent() {
  if (!PYTH_FILLS || !external) return;
  const still = walletStill(), wallet = external.owner;
  await run("Recovering temporary rent", async () => {
    const left = await recoverLeftovers({ store: window.localStorage, wallet, chain: fillChain(), sign: signTx, still });
    still();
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
  const life = listedLife(state, account);
  if (marketId === undefined || life === undefined) return;
  await run("Reclaiming rent", async () => {
    const { program: p } = chainSetup();
    const a = await (p.account as any).zkAccount.fetch(new PublicKey(account));
    await send(await closeAccountIx(p, { marketId, owner: external!.owner, accountId: big(a.accountId), accountCreatedSlot: life }));
    forgetOpening(account); keyFor.delete(account); sessionKeysFor.delete(account);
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
  if (seal) try {
    // Sealed here: only the hash of (account, side, nonce) leaves this device. The nonce is rebuilt from the memo key, so nothing is stored.
    const pos = state.positions.find((p) => p.account === seal);
    if (!pos || !keys || pos.chain.status !== "open") { sdispatch({ type: "error", message: "That position is not open any more." }); return; }
    if (!marketListed(state, pos.marketId)) return; // only a position in a service-listed market can back a thesis
    sealed = { account: seal, hash: sealHash(seal, pos.side === 1 ? 1 : 0, thesisNonce(keysOf(seal).memoKey, seal)) };
  } catch (e) { sdispatch({ type: "error", message: socialMsg(e) }); return; }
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
    watchAccounts(w);
    walletLabel = w.name;
    dispatch({ type: "connected", address: account.address });
    void prefetchProving(files, (navigator as { connection?: { saveData?: boolean } }).connection); // not before: a visitor who never connects downloads nothing
    if (!siteDomain.ok) dispatch({ type: "error", message: RINGSIDE_DOMAIN_ERROR });
    void checkKeyring();
  } catch (e) { dispatch({ type: "disconnect" }); dispatch({ type: "error", message: msg(e) }); }
}

const watched = new WeakSet<StdWallet>();
/** An account switch inside the wallet ends the session: these keys belong to the account that was connected. */
function watchAccounts(w: StdWallet) {
  if (watched.has(w) || !w.features["standard:events"]) return;
  watched.add(w);
  w.features["standard:events"].on("change", () => {
    if (external?.wallet !== w || !walletSwitched()) return;
    const left = disconnect();
    dispatch({ type: "error", message: ["Your wallet switched accounts, so this page forgot its keys. Connect again.", left].filter(Boolean).join(" ") });
  });
}

/** `old`: asked from a keyring's card, to manage positions opened before the move. The open rule refuses opens with these keys. */
async function signIn(old = false) {
  if (!external || !programId || !state.markets.length || !(walletSignInAllowed(keyringPanel) || (old && keyringPanel.mode === "unlock"))) return; // the Sign in button waits for the market list too
  const same = sameSession();
  if (!siteDomain.ok) { dispatch({ type: "error", message: RINGSIDE_DOMAIN_ERROR }); return; } // nothing is asked of the wallet on another site
  viewKeys.reset(); sdispatch({ type: "viewing", status: "unknown", error: null });
  dispatch({ type: "signing" });
  try {
    await programConfirmed();
    if (!same()) return;
    const f = external.wallet.features["solana:signMessage"];
    const message = signInMessageV2(programId, CLUSTER, siteDomain.domain, external.account.address);
    const [{ signature }] = await f.signMessage({ account: external.account, message });
    // Keys come from this signature, so it must be the same every time. A wallet with randomised signing would give new keys at every sign-in and lock the
    // user out of their own collateral: ask twice, and refuse before anything is opened if the two differ.
    if (!same()) return;
    const [{ signature: again }] = await f.signMessage({ account: external.account, message });
    if (!same()) return;
    if (!sameSignature(signature as Uint8Array, again as Uint8Array)) {
      keys = null;
      // With passkeys on, a wallet with no positions yet has another way in (plan PR 9): point it at set-up instead of shutting the page.
      if (passkeysOn && keyringPanel.mode === "choose" && keyringPanel.canSetUp) { dispatch({ type: "connected", address: external.account.address }); dispatch({ type: "error", message: KEYRING_COPY.unstableUseSetup }); return; }
      // A keyring's card stays usable: its passkey and code don't need this wallet to sign the same way twice.
      if (old) { dispatch({ type: "connected", address: external.account.address }); dispatch({ type: "error", message: UNLOCK_ERROR_COPY["wallet-unstable"] }); return; }
      dispatch({ type: "unstable-wallet" });
      return;
    }
    // Memory only: never stored, logged or sent. The spread keeps the memo key itself, so newOpening still knows which master secret it belongs to.
    const derived = { ...(await deriveKeys(signature as Uint8Array)), legacyMasterSecret: legacyMasterSecret(signature as Uint8Array) };
    if (!same()) return;
    keys = derived;
    keysFor = { owner: external.owner.toBase58(), secrets: null };
    memoVersion = MEMO_KEY_V1;
    keySets = [{ keys, memo: { memoKey: keys.memoKey, keyVersion: MEMO_KEY_V1 } }];
    keyFor.clear(); sessionKeysFor.clear(); openings.clear();
    // A wallet that already has positions can now move to a passkey: keep the seed (memory only) to seal beside the new key.
    if (passkeysOn && keyringPanel.mode === "choose" && !keyringPanel.canSetUp) { dropLegacy(); legacy = legacySeed(signature as Uint8Array); kdispatch({ type: "legacy-ready" }); }
    dispatch({ type: "keys-ready" });
    await loadPositions();
  } catch (e) { if (!same()) return; keys = null; dispatch({ type: "connected", address: external.account.address }); dispatch({ type: "error", message: msg(e) }); }
}

// ---- passkey keys: check, set-up, unlock -------------------------------------------------------------------------------------
const kctx = () => ({ program: programId!, cluster: CLUSTER, owner: external!.owner });
const storage = (): StorageLike | null => { try { return window.localStorage; } catch { return null; } };
/** A message of this page's own, shown whole (msg() keeps one short line). */
class Told extends Error {}
const keyMsg = (e: unknown) => (e instanceof PasskeyError || e instanceof SetupError || e instanceof UnlockError || e instanceof Told ? e.message : msg(e));
/** Why a keyring transaction failed: web3's own message starts with a line that says nothing, so take the node's. */
const sendWhy = (e: unknown) => (lacksSol(e) ? MANAGE_COPY.noSol : keyMsg((e as { transactionMessage?: string } | null)?.transactionMessage ?? e));

/** This wallet's position accounts, read now. */
const accountsOf = async (owner: PublicKey): Promise<unknown[]> => (chainSetup().program.account as any).zkAccount.all([{ memcmp: { offset: 8 + 32, bytes: owner.toBase58() } }]); // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Reads the wallet's keyring account: unlock if there is one; otherwise offer set-up, but only to a wallet with no private
 * positions yet. With passkeys off the card shows only for a wallet that has a keyring.
 */
async function checkKeyring() {
  if (!external || !programId || !configured || !siteDomain.ok) return;
  const same = sameSession(), owner = external.owner;
  if (passkeysOn) kdispatch({ type: "checking" });
  try {
    await programConfirmed();
    const k = await readKeyring(owner);
    if (!same()) return;
    if (k) {
      keyringData = k;
      kdispatch({ type: "has-keyring", order: unlockOrder(k.envelopes).filter((w) => w !== "wallet" || walletWayInSite), noPasskeys: !passkeysOn });
      if (olderThanSeen(k)) dispatch({ type: "error", message: KEYRING_COPY.olderKeyring });
    } else if (passkeysOn) {
      const mine = await accountsOf(owner);
      if (!same()) return;
      kdispatch({ type: "no-keyring", hasPositions: mine.length > 0, setupsPaused: !setupsOn });
    }
  } catch (e) { if (same() && passkeysOn) kdispatch({ type: "check-failed", message: readError(e) }); }
}

async function setupBegin(migrate = false) {
  if (!external || !programId || keyringPanel.mode !== "choose") return;
  if (migrate ? !keyringPanel.canMove || !legacy : !keyringPanel.canSetUp) return;
  if (!setupsOn || keyringPanel.paused) return;
  if (await layoutRefused(true)) { dispatch({ type: "error", message: COPY.programMismatch }); return; }
  if (keyringPanel.mode !== "choose" || setupDraft) return; // gone, or begun, while that was read
  setupDraft = startSetup(kctx(), migrate && legacy ? { legacySeed: legacy } : {});
  setupResult = null; pendingSetup = null;
  kdispatch({ type: "setup-begin", typeBackGroup: setupDraft.typeBackGroup, migrate });
  await setupPasskey();
}

async function setupPasskey() {
  if (!setupDraft) return;
  const same = sameSession(), draft = setupDraft;
  kdispatch({ type: "setup", action: { type: "start-passkey" } });
  try {
    await enrollPasskey(draft, { rpId, userAgent: navigator.userAgent });
    if (!same() || setupDraft !== draft) return;
    kdispatch({ type: "setup", action: { type: "passkey-ok" } });
  } catch (e) { if (same() && setupDraft === draft) kdispatch({ type: "setup", action: { type: "failed", message: keyMsg(e) } }); }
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

/** Whether a trading session of this wallet can still open. */
async function sessionIsLive(connection: Connection = chainSetup().connection): Promise<boolean> {
  return (await liveSessions(connection, programId!, external!.owner, await connection.getSlot("confirmed"))).length > 0;
}

/** The wallet-changed-under-a-set-up cases, on the chain as read now. Null when the keyring may be written. */
async function setupBlocker(draft: SetupDraft): Promise<string | null> {
  if (await readKeyring()) return "This wallet now has a passkey keyring, set up elsewhere. Nothing was saved: unlock that one.";
  // Sessions first, accounts second: once none is live, no open can land between the two reads.
  const live = !draft.legacy && await sessionIsLive();
  // Positions opened with wallet sign-in since this set-up began: without the sign-in key sealed in, they would be stranded.
  if (!draft.legacy && (await accountsOf(external!.owner)).length > 0) return "This wallet now has positions opened with wallet sign-in. Nothing was saved: sign in with your wallet first, then move to a passkey.";
  // A trading session made with wallet sign-in keys can open later: without the sign-in key sealed in, those would be stranded too.
  if (live) return SESSION_LIVE_COPY;
  return null;
}
class SetupBlocked extends Error {}

/** Ends a set-up that must not be saved, forgets this tab's keys and reads the wallet again. */
async function abandonSetup(message: string) {
  if (setupDraft) wipeSetup(setupDraft);
  setupDraft = null; setupResult = null; pendingSetup = null;
  if (keys) { keys = null; keysFor = null; keySets = []; keyFor.clear(); sessionKeysFor.clear(); openings.clear(); }
  keyringPanel = initialKeyringPanel;
  dispatch({ type: "connected", address: external!.account.address });
  dispatch({ type: "error", message });
  await checkKeyring();
}

/** Takes the keys of the keyring that is now on chain. */
async function setupDone(draft: SetupDraft, r: SetupResult, same: () => boolean) {
  adoptKeySets(r.keySets, draft.legacy, r.onChain.secrets);
  dropLegacy();
  const used = storage();
  if (used && draft.passkey) recordUse(used, kctx(), { kind: "passkey", id: passkeyEnvelopeId(draft.passkey.rawId) }, Date.now());
  // Read the saved keyring back and open it with the code still in memory, so ways in can be managed right away.
  try {
    const k = await readKeyring();
    if (!same()) return;
    keyringData = k;
    if (keyringData) unlocked = unlockWithRecoveryCode(kctx(), keyringData, draft.recovery.code);
  } catch { /* managing waits for the next unlock */ }
  if (!same()) return;
  wipeSetup(draft);
  setupDraft = null; setupResult = null; pendingSetup = null;
  kdispatch({ type: "setup", action: { type: "saved" } });
  dispatch({ type: "keys-ready" });
  keyringChanged();
  await loadPositions();
}

/** Seals the keyring, has the wallet sign init_keyring, then opens positions with the new keys. */
async function setupSave() {
  if (!setupDraft || !external || keyringPanel.mode !== "setup" || keyringPanel.setup.step !== "saving" || keyringPanel.setup.busy) return;
  const draft = setupDraft, same = sameSession();
  const current = () => same() && setupDraft === draft;
  kdispatch({ type: "setup", action: { type: "save" } });
  try {
    if (await layoutRefused()) throw new Error(COPY.programMismatch);
    if (!current()) return;
    setupResult ??= finishSetup(draft);
    const r = setupResult;
    // An earlier send may have landed since.
    if (pendingSetup) {
      const before = await outcomeOf(pendingSetup);
      if (before === "landed") { if (current()) await setupDone(draft, r, same); return; }
      if (before === "not-landed") pendingSetup = null;
    }
    const check = async () => { const why = await setupBlocker(draft); if (why) throw new SetupBlocked(why); };
    const applied = (k: KeyringAccount) => sameBytes(k.secrets, r.onChain.secrets);
    let sending = false;
    try {
      await check();
      if (!current()) return;
      const ixs = await initKeyringIx(chainSetup().program, { owner: external.owner, ...r.onChain });
      if (!current()) return;
      sending = true;
      await send(ixs, check);
    } catch (e) {
      if (!current()) return;
      if (e instanceof SetupBlocked && !pendingSetup) { await abandonSetup(e.message); return; }
      // A failure before the wallet was asked sent nothing.
      let out: Outcome = "not-landed";
      if (sending) {
        const pending: Pending = { fate: sendFate(e), expectedVersion: null, applied };
        out = await outcomeOf(pending);
        if (!current()) return;
        if (out === "unknown") pendingSetup = pending;
      }
      if (out !== "landed") {
        // A send from before stays pending until it is known to be dead.
        if (pendingSetup) throw new Told(`We can't tell yet whether your keyring was saved: the network didn't confirm it. Keep your recovery code and this tab, and press Sign and save again in a minute. (${sendWhy(e)})`);
        throw new Told(`Nothing was saved to your wallet, and this passkey is not a way in until it is. ${sendWhy(e)}`);
      }
    }
    if (current()) await setupDone(draft, r, same);
  } catch (e) { if (current()) kdispatch({ type: "setup", action: { type: "failed", message: keyMsg(e) } }); }
}

/** Cancels a set-up. One whose save may have landed is only dropped once the chain shows it didn't. */
async function setupCancel() {
  if (keyringPanel.mode !== "setup" || (keyringPanel.setup.step === "saving" && keyringPanel.setup.busy)) return;
  const draft = setupDraft, r = setupResult, same = sameSession();
  if (draft && r && pendingSetup) {
    const out = await outcomeOf(pendingSetup);
    if (!same() || setupDraft !== draft) return;
    if (out === "landed") { kdispatch({ type: "setup", action: { type: "save" } }); await setupDone(draft, r, same); return; }
    if (out === "unknown") { kdispatch({ type: "setup", action: { type: "failed", message: "We can't tell yet whether your keyring was saved, so it isn't being discarded. Keep your recovery code and try again in a minute." } }); return; }
  }
  if (draft) wipeSetup(draft);
  setupDraft = null; setupResult = null; pendingSetup = null;
  kdispatch({ type: "setup-cancel" });
}

/** The wallet's keyring account as it is on chain now, or null. */
async function readKeyring(owner: PublicKey = external!.owner, at: { commitment: "confirmed" | "finalized"; minContextSlot?: number } = { commitment: "confirmed" }): Promise<KeyringAccount | null> {
  const { context, value: info } = await chainSetup().connection.getAccountInfoAndContext(keyringPda(programId!, owner), at);
  if (at.minContextSlot !== undefined && context.slot < at.minContextSlot) throw new Error("the node is behind");
  if (!info || !info.owner.equals(programId!)) return null;
  const k = decodeKeyring(new Uint8Array(info.data), keyringDisc);
  if (!k.owner.equals(owner)) throw new Error("This keyring belongs to another wallet.");
  return k;
}

const seenHeights = new Map<string, Seen>();
/** The finalized height at which this device first saw the keyring at `version`, recorded now if there is none. */
function firstSeen(version: bigint): Promise<number | null> {
  const { connection: conn } = chainSetup(), owner = external!.owner;
  return firstSeenHeight({
    name: `ringside:zk:keyring-seen:${CLUSTER}:${programId!.toBase58()}:${owner.toBase58()}`, version, memory: seenHeights, store: storage(),
    read: async () => {
      const { context, value } = await conn.getAccountInfoAndContext(keyringPda(programId!, owner), "finalized");
      return value && value.owner.equals(programId!) ? { version: decodeKeyring(new Uint8Array(value.data), keyringDisc).version, slot: context.slot } : null;
    },
    height: async (minContextSlot) => (await conn.getEpochInfo({ commitment: "finalized", minContextSlot })).blockHeight,
  });
}

/** The highest keyring version this device has seen for the wallet (a number, nothing secret): a lower one is an older copy. */
function olderThanSeen(k: KeyringAccount): boolean {
  void firstSeen(k.version).catch(() => {}); // starts the wait before a removal; asked again there if this fails
  try {
    const store = storage(), name = `ringside:zk:keyring-version:${CLUSTER}:${programId!.toBase58()}:${k.owner.toBase58()}`;
    const seen = BigInt(store?.getItem(name) ?? "0");
    if (k.version > seen) store?.setItem(name, String(k.version));
    return k.version < seen;
  } catch { return false; }
}

// Other tabs: a change to a wallet's keyring is announced so they read it again. Only a hint; the open rule reads the chain.
const changedKey = () => `ringside:zk:keyring-changed:${CLUSTER}:${programId!.toBase58()}:${external!.owner.toBase58()}`;
function keyringChanged() { try { storage()?.setItem(changedKey(), String(Date.now())); } catch { /* storage is optional */ } }
window.addEventListener("storage", (e) => {
  if (!external || !programId || e.key !== changedKey()) return;
  const same = sameSession();
  void readKeyring().then((k) => {
    if (!same() || !k) return;
    if (!keys && !setupDraft) { if (keyringPanel.mode !== "unlock" || !keyringPanel.busy) void checkKeyring(); return; }
    if (keys && !(keysFor?.secrets && sameBytes(keysFor.secrets, k.secrets))) dispatch({ type: "error", message: OPEN_GATE_COPY[keysFor?.secrets ? "keys-stale" : "keyring-here"] });
    keyringData = k;
    paint();
  }).catch(() => {});
});

// ---- managing ways in (each change is one transaction the wallet signs) ----------------------------------------------------
const canManage = () => !!(passkeysOn && unlocked && keyringData && external && programId) && !manage.busy;

/** The keyring as it is now, for building a change: refused if it no longer holds what this tab unlocked. */
async function freshKeyring(same: () => boolean, beforePrompt = false): Promise<KeyringAccount> {
  if (await layoutRefused(beforePrompt)) throw new Error(COPY.programMismatch);
  const k = await readKeyring();
  if (!same() || !unlocked) throw new Error(OPEN_GATE_COPY["wallet-changed"]);
  if (!k || !sameBytes(k.secrets, unlocked.secretsSeen)) throw new UnlockError("keyring-changed");
  olderThanSeen(k); // remembers the version
  return (keyringData = k);
}

/** After a change landed: read it back and tell other tabs. */
async function changed(same: () => boolean) {
  keyringChanged();
  try { const k = await readKeyring(); if (same() && k) { keyringData = k; olderThanSeen(k); } } catch { /* the next step reads it again */ }
}

/**
 * Sends one keyring change. Resolves once it is on chain, also when only the chain says so. Otherwise throws what to tell
 * the user: `unsure` while it may still land, else the error.
 */
async function sendChange(ixs: TransactionInstruction[], expectedVersion: bigint, applied: (k: KeyringAccount) => boolean, unsure: string): Promise<void> {
  try { await send(ixs); }
  catch (e) {
    const pending: Pending = { fate: sendFate(e), expectedVersion, applied };
    const out = await outcomeOf(pending);
    if (out === "landed") return;
    if (out === "unknown") pendingChange = pending;
    throw new Told(out === "unknown" ? `${unsure} (${sendWhy(e)})` : sendWhy(e));
  }
}
const holds = (envelope: Uint8Array) => (k: KeyringAccount) => k.envelopes.some((x) => sameBytes(x, envelope));

async function manageAddPasskey() {
  if (!canManage() || manage.view !== "list") return;
  const same = sameSession();
  mdispatch({ type: "busy", label: MANAGE_COPY.addPasskeyBusy });
  let made = false;
  try {
    const k = await freshKeyring(same, true);
    if (k.envelopes.length >= MAX_ENVELOPES) throw new UnlockError("keyring-full"); // before a passkey is made for nothing
    const { envelope, replaces } = await addPasskey(kctx(), k, unlocked!, { rpId, userAgent: navigator.userAgent });
    if (!same()) return;
    made = true;
    if (await layoutRefused()) throw new Error(COPY.programMismatch);
    mdispatch({ type: "relabel", label: MANAGE_COPY.signing });
    await sendChange(await putKeyringEnvelopeIx(chainSetup().program, { owner: external!.owner, expectedVersion: k.version, envelope }), k.version, holds(envelope), MANAGE_COPY.unsurePasskey);
    await changed(same);
    if (same()) mdispatch({ type: "done", notice: replaces ? MANAGE_COPY.replaced : MANAGE_COPY.added });
  } catch (e) {
    if (!same()) return;
    const why = keyMsg(e);
    mdispatch({ type: "failed", message: why.startsWith(MANAGE_COPY.unsurePasskey) ? why : `Passkey not added. ${why} ${made ? MANAGE_COPY.orphanPasskey : MANAGE_COPY.notAdded}` });
  }
}

/** Adds the wallet-signature way in: two signatures over the SIWS text, then the transaction that stores the envelope. */
async function manageAddWallet() {
  if (!canManage() || manage.view !== "list" || !walletWayInSite) return;
  const same = sameSession();
  mdispatch({ type: "busy", label: MANAGE_COPY.addWalletBusy });
  try {
    const k = await freshKeyring(same);
    const { envelope, replaces } = await addWalletWayIn(kctx(), k, unlocked!, { domain: location.host, signMessage: walletSigner() });
    if (!same()) return;
    mdispatch({ type: "relabel", label: MANAGE_COPY.signing });
    await sendChange(await putKeyringEnvelopeIx(chainSetup().program, { owner: external!.owner, expectedVersion: k.version, envelope }), k.version, holds(envelope), MANAGE_COPY.unsure);
    await changed(same);
    if (same()) mdispatch({ type: "done", notice: replaces ? MANAGE_COPY.walletReplaced : MANAGE_COPY.walletAdded });
  } catch (e) { if (same()) mdispatch({ type: "failed", message: keyMsg(e) }); }
}

function manageNewCode() {
  if (!canManage() || manage.view !== "list") return;
  wipeNewCode();
  newCode = startNewRecoveryCode();
  mdispatch({ type: "new-code", typeBackGroup: newCode.typeBackGroup });
}
function wipeNewCode() { newCode?.secret.fill(0); newCode = null; newCodeEnvelope = null; pendingCode = null; }

async function newCodeSaved(same: () => boolean) {
  await changed(same);
  if (!same()) return;
  wipeNewCode();
  mdispatch({ type: "done", notice: MANAGE_COPY.codeReplaced });
}

/** Checks the four typed characters, then has the wallet sign the new recovery envelope into the keyring. */
async function manageSaveCode(typed: string) {
  if (!canManage() || manage.view !== "new-code" || manage.step !== "type-back" || !newCode) return;
  const same = sameSession();
  if (!newCodeEnvelope) {
    if (!confirmNewRecoveryCode(newCode, typed).ok) { mdispatch({ type: "failed", message: SETUP_ERROR_COPY["type-back"] }); return; }
    try { newCodeEnvelope = newRecoveryEnvelope(kctx(), keyringData!, unlocked!, newCode); }
    catch (e) { mdispatch({ type: "failed", message: keyMsg(e) }); return; }
  }
  const envelope = newCodeEnvelope;
  mdispatch({ type: "busy", label: MANAGE_COPY.signing });
  try {
    if (pendingCode) {
      const before = await outcomeOf(pendingCode);
      if (before === "landed") { if (same()) await newCodeSaved(same); return; }
      if (before === "not-landed") pendingCode = null;
    }
    const k = await freshKeyring(same);
    const ixs = await putKeyringEnvelopeIx(chainSetup().program, { owner: external!.owner, expectedVersion: k.version, envelope });
    try { await send(ixs); }
    catch (e) {
      const pending: Pending = { fate: sendFate(e), expectedVersion: k.version, applied: holds(envelope) };
      const out = await outcomeOf(pending);
      if (out !== "landed") {
        if (out === "unknown") pendingCode = pending;
        throw new Told(pendingCode ? `${MANAGE_COPY.unsureCode} (${sendWhy(e)})` : sendWhy(e));
      }
    }
    if (same()) await newCodeSaved(same);
  } catch (e) { if (same()) mdispatch({ type: "failed", message: keyMsg(e) }); }
}

/** Leaving the new-code screen. A code whose save may have landed is only dropped once the chain shows it didn't. */
async function manageCancelCode() {
  if (!pendingCode) { wipeNewCode(); mdispatch({ type: "cancel" }); return; }
  const same = sameSession();
  mdispatch({ type: "busy", label: "Checking the chain…" });
  const out = await outcomeOf(pendingCode);
  if (!same()) return;
  if (out === "landed") await newCodeSaved(same);
  else if (out === "unknown") mdispatch({ type: "failed", message: MANAGE_COPY.unsureCode });
  else { wipeNewCode(); mdispatch({ type: "done", notice: MANAGE_COPY.codeNotSaved }); }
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
  const { kind, idHex } = manage.confirm, same = sameSession();
  mdispatch({ type: "busy", label: MANAGE_COPY.signing });
  try {
    const now = await freshKeyring(same);
    const id = idFromHex(idHex);
    const c = checkRemoval(now, kind, id);
    if (!c.ok) { mdispatch({ type: "failed", message: UNLOCK_ERROR_COPY[c.code] }); return; }
    const gone = (k: KeyringAccount) => !k.envelopes.some((e) => { const x = parseEnvelope(e); return x?.kind === kind && sameBytes(x.id, id); });
    await sendChange(await removeKeyringEnvelopeIx(chainSetup().program, { owner: external!.owner, expectedVersion: now.version, kind: ENVELOPE_KIND_BYTE[kind], id }), now.version, gone, MANAGE_COPY.unsure);
    await changed(same);
    if (same()) mdispatch({ type: "done", notice: MANAGE_COPY.removed });
  } catch (e) { if (same()) mdispatch({ type: "failed", message: keyMsg(e) }); }
}

/**
 * Refuses while an open signed before the keyring's last change could still land: it has expired 150 blocks past the height
 * this device first saw that version at. Returns the finalized slot the accounts and sessions must be read at or after.
 */
async function waitOutEarlierOpens(version: bigint): Promise<number> {
  const seen = await firstSeen(version);
  const { blockHeight, absoluteSlot } = await chainSetup().connection.getEpochInfo("finalized");
  if (seen === null || blockHeight === undefined || !(blockHeight > seen + 150)) throw new Error(MANAGE_COPY.dropOldWait);
  return absoluteSlot;
}
/** The chain read at `minContextSlot` or later: for the reads that decide whether the previous key is still needed. */
function pinnedAt(minContextSlot: number) {
  const { connection: conn } = chainSetup();
  const connection = Object.create(conn) as Connection;
  connection.getProgramAccounts = ((id: PublicKey, config?: object | string) =>
    conn.getProgramAccounts(id, { ...(typeof config === "string" ? { commitment: config } : config), minContextSlot } as never)) as Connection["getProgramAccounts"];
  return { connection, program: zkProgram(new AnchorProvider(connection, { publicKey: external!.owner } as never, { commitment: "confirmed" }), programId!, idl as unknown as Idl) };
}

/** Drops the wallet sign-in key from the keyring once no position of this wallet uses it. */
async function manageDropOld() {
  if (!canManage() || manage.view !== "list" || state.step !== "ready") return;
  const same = sameSession();
  mdispatch({ type: "busy", label: MANAGE_COPY.signing });
  try {
    const at = pinnedAt(await waitOutEarlierOpens((await freshKeyring(same)).version));
    // A live session may still open with keys derived from the previous key. Checked before the accounts are read: once
    // none is live, no open can land after that read.
    if (await sessionIsLive(at.connection)) throw new Error(SESSION_LIVE_COPY);
    // Decided from every account of this wallet as read now, not from the lists on screen.
    const mine = await (at.program.account as any).zkAccount.all([{ memcmp: { offset: 8 + 32, bytes: external!.owner.toBase58() } }]); // eslint-disable-line @typescript-eslint/no-explicit-any
    if (!same()) return;
    const read = mine.map(({ publicKey, account }: any) => // eslint-disable-line @typescript-eslint/no-explicit-any
      ({ account: publicKey, status: Object.keys(account.status)[0], memo: Uint8Array.from(account.memo), session: openerOf(account) }));
    // A live account no key here opens may still need the previous one.
    if (countUnopened(keySets, read) > 0) throw new Error(MANAGE_COPY.dropUnknown);
    const out = dropPrevious(kctx(), keyringData!, unlocked!, countOpenedByPrevious(keySets, read));
    await sendChange(await setKeyringSecretsIx(chainSetup().program, { owner: external!.owner, expectedVersion: out.expectedVersion, secrets: out.secrets }),
      out.expectedVersion, (now) => sameBytes(now.secrets, out.secrets), MANAGE_COPY.unsure);
    if (!same()) return;
    unlocked!.payload.prev?.secret.fill(0);
    unlocked!.payload = out.payload;
    unlocked!.secretsSeen = out.secrets;
    keysFor = { owner: external!.owner.toBase58(), secrets: out.secrets };
    keySets = keySets.slice(0, 1);
    await changed(same);
    if (same()) mdispatch({ type: "done", notice: MANAGE_COPY.droppedOld });
  } catch (e) { if (same()) mdispatch({ type: "failed", message: keyMsg(e) }); }
}

// ---- replacing the keys: a new root, keyring key, salt and code, each kept way in sealed again, one rekey_keyring ----------
/**
 * Why the keys may not be replaced now, on the chain as read now; else the keyring. Another change must be resolved first,
 * and no trading session may be live (it can still open with the current key). Sessions first, accounts second.
 */
async function rekeyGuard(same: () => boolean): Promise<KeyringAccount> {
  if (pendingChange) {
    if ((await outcomeOf(pendingChange)) === "unknown") throw new Error(MANAGE_COPY.rekeyPending);
    pendingChange = null;
  }
  if (await sessionIsLive()) throw new Error(SESSION_LIVE_COPY);
  return freshKeyring(same);
}

async function manageRekey() {
  if (!canManage() || manage.view !== "list") return;
  const same = sameSession();
  mdispatch({ type: "busy", label: MANAGE_COPY.rekeyChecking });
  try {
    const k = await rekeyGuard(same);
    wipeRekeyDraft();
    rekeyDraft = startRekey(kctx(), k, unlocked!);
    mdispatch({ type: "rekey", typeBackGroup: rekeyDraft.code.typeBackGroup });
  } catch (e) {
    if (same()) mdispatch({ type: "failed", message: e instanceof UnlockError && e.code === "has-previous" ? MANAGE_COPY.rekeyHasPrevious : keyMsg(e) });
  }
}

/** One step that keeps a way in (a passkey tap, or the wallet's two signatures). */
async function rekeyKeep(label: string, keep: (d: RekeyDraft) => Promise<void>) {
  if (!canManage() || manage.view !== "rekey" || manage.step !== "ways" || !rekeyDraft) return;
  const draft = rekeyDraft, same = sameSession();
  mdispatch({ type: "busy", label });
  try {
    await keep(draft);
    if (same() && rekeyDraft === draft) mdispatch({ type: "idle" });
  } catch (e) { if (same() && rekeyDraft === draft) mdispatch({ type: "failed", message: keyMsg(e) }); }
}
const manageRekeyPasskey = () => rekeyKeep(MANAGE_COPY.rekeyPasskeyBusy, (d) => rekeyPasskey(kctx(), d, { rpId, userAgent: navigator.userAgent }));
const manageRekeyWallet = () => (walletWayInSite ? rekeyKeep(MANAGE_COPY.addWalletBusy, (d) => rekeyWallet(kctx(), d, { domain: location.host, signMessage: walletSigner() })) : undefined);
function manageRekeyDropWallet() {
  if (!canManage() || manage.view !== "rekey" || manage.step !== "ways" || !rekeyDraft) return;
  dropRekeyWallet(rekeyDraft);
  paint();
}
function manageRekeyNext() {
  if (rekeyDraft && rekeyProgress(rekeyDraft).enough) mdispatch({ type: "rekey-code" });
}

/** The new keys are on chain: take them, from the bytes that were sent, and read the positions again. */
async function rekeyDone(s: SealedRekey, same: () => boolean) {
  const old = unlocked!;
  const sent = { version: s.expectedVersion + 1n, salt: s.salt, secrets: s.secrets, envelopes: s.envelopes };
  unlocked = unlockWithRecoveryCode(kctx(), sent, s.code);
  if (keyringData) keyringData = { ...keyringData, ...sent };
  adoptKeySets(unlocked.keySets, null, unlocked.secretsSeen);
  lock(old);
  wipeRekeyDraft();
  mdispatch({ type: "done", notice: MANAGE_COPY.rekeyDone });
  olderThanSeen({ ...keyringData!, ...sent });
  await changed(same);
  if (!same()) return;
  try {
    // Checked before the signature too; one made between then and now holds keys from before.
    if (await sessionIsLive()) dispatch({ type: "error", message: MANAGE_COPY.rekeySessionLive });
    await loadPositions();
  } catch (e) { dispatch({ type: "error", message: msg(e) }); }
}

/** This tab's keys are no longer the keyring's: forget them and offer to unlock what is there now. */
function lockKeyring(message: string) {
  if (unlocked) lock(unlocked);
  unlocked = null; keys = null; keysFor = null; keySets = []; keyGeneration++; keyFor.clear(); sessionKeysFor.clear(); openings.clear(); viewKeys.reset();
  keyringData = null; wipeNewCode(); manage = initialManage; keyringPanel = initialKeyringPanel;
  dispatch({ type: "connected", address: external!.account.address });
  dispatch({ type: "error", message });
  void checkKeyring();
}

/**
 * Ends a rekey of this tab that is known not to have landed (never broadcast, or settled by outcomeOf), after looking at what
 * else happened to the keyring. `shown`: the new code was on screen, so say that it is not in use.
 */
async function rekeyNotLanded(draft: RekeyDraft, shown: boolean, same: () => boolean) {
  let k: KeyringAccount | null = null;
  try { k = await readKeyring(); } catch { /* said below */ }
  if (!same() || rekeyDraft !== draft) return;
  const behind = !k || k.version < draft.expectedVersion;
  wipeRekeyDraft();
  if (!behind && !sameBytes(k!.salt, draft.replacedSalt)) { lockKeyring(MANAGE_COPY.rekeyByOther); return; }
  if (!shown) { mdispatch({ type: "done", notice: "" }); return; } // not "cancel": the card is busy here
  mdispatch({ type: "done", notice: behind ? MANAGE_COPY.rekeyNotSavedUnread : k!.version !== draft.expectedVersion ? MANAGE_COPY.rekeyElsewhere : MANAGE_COPY.rekeyNotSaved });
}

/** Checks the four typed characters, seals once, then has the wallet sign rekey_keyring for the version that was read. */
async function manageRekeySave(typed: string) {
  if (!canManage() || manage.view !== "rekey" || manage.step !== "type-back" || !rekeyDraft) return;
  const draft = rekeyDraft, same = sameSession();
  const current = () => same() && rekeyDraft === draft;
  if (!rekeySealed) {
    if (!confirmNewRecoveryCode(draft.code, typed).ok) { mdispatch({ type: "failed", message: SETUP_ERROR_COPY["type-back"] }); return; }
    try { rekeySealed = sealRekey(kctx(), draft); }
    catch (e) { mdispatch({ type: "failed", message: keyMsg(e) }); return; }
    mdispatch({ type: "sealed" });
  }
  const s = rekeySealed;
  // The salt is new with every rekey, so the keyring holds it exactly when this one landed.
  const applied = (k: KeyringAccount) => sameBytes(k.salt, s.salt);
  const check = async () => { if ((await rekeyGuard(same)).version !== s.expectedVersion) throw new UnlockError("keyring-changed"); };
  mdispatch({ type: "busy", label: MANAGE_COPY.signing });
  try {
    let sending = false;
    try {
      if (pendingRekey && (await outcomeOf(pendingRekey)) === "landed") { if (current()) await rekeyDone(s, same); return; }
      await check();
      const ixs = await rekeyKeyringIx(chainSetup().program, { owner: external!.owner, expectedVersion: s.expectedVersion, salt: s.salt, secrets: s.secrets, envelopes: s.envelopes });
      if (!current()) return;
      sending = true; rekeySent = true;
      await send(ixs, check);
    } catch (e) {
      if (!current()) return;
      if (sending) {
        const pending: Pending = { fate: sendFate(e), expectedVersion: s.expectedVersion, applied };
        const out = await outcomeOf(pending);
        if (out !== "not-landed") pendingRekey = pending; // "landed" is read once more below
      }
      // What may be said about the new code is decided by any send of it that could still be live.
      if (pendingRekey) {
        const out = await outcomeOf(pendingRekey);
        if (!current()) return;
        if (out === "landed") { await rekeyDone(s, same); return; }
        if (out === "unknown") throw new Told(`${MANAGE_COPY.rekeyUnsure} (${sendWhy(e)})`);
        pendingRekey = null;
      }
      rekeySent = false;
      if (e instanceof UnlockError && e.code === "keyring-changed") { await rekeyNotLanded(draft, true, same); return; }
      throw sending ? new Told(sendWhy(e)) : e;
    }
    if (current()) await rekeyDone(s, same);
  } catch (e) { if (current()) mdispatch({ type: "failed", message: keyMsg(e) }); }
}

/** Leaving the rekey. A new code whose save may have landed is only dropped once the chain shows it didn't. */
async function manageCancelRekey() {
  const draft = rekeyDraft, same = sameSession();
  if (!draft) { mdispatch({ type: "cancel" }); return; }
  // Once the new code was shown it may be written down.
  const shown = manage.view === "rekey" && manage.step !== "ways";
  mdispatch({ type: "busy", label: MANAGE_COPY.rekeyChecking });
  if (pendingRekey) {
    const out = await outcomeOf(pendingRekey);
    if (!same() || rekeyDraft !== draft) return;
    if (out === "landed") { await rekeyDone(rekeySealed!, same); return; }
    if (out === "unknown") { mdispatch({ type: "failed", message: MANAGE_COPY.rekeyUnsure }); return; }
    pendingRekey = null;
  }
  await rekeyNotLanded(draft, shown, same);
}

function manageCancel() {
  if (manage.busy) return;
  if (manage.view === "new-code") { void manageCancelCode(); return; }
  if (manage.view === "rekey") { void manageCancelRekey(); return; }
  mdispatch({ type: "cancel" });
}

/**
 * Takes the key sets of a keyring as this tab's keys, the current key first. A previous key that came from wallet sign-in
 * also gets the master secret of the old proof curve, so its pre-upgrade positions are still recognised.
 */
function adoptKeySets(sets: { keys: ZkKeys; memo: MemoKey }[], seed: Uint8Array | null, secrets: Uint8Array) {
  keysFor = { owner: external!.owner.toBase58(), secrets: secrets.slice() };
  keySets = sets.map((x) => (seed && x.memo.keyVersion === MEMO_KEY_V1 ? { ...x, keys: Object.assign(x.keys, { legacyMasterSecret: legacyMasterFromSeed(seed) }) } : x));
  keys = keySets[0].keys;
  memoVersion = keySets[0].memo.keyVersion;
  keyGeneration++;
  keyFor.clear(); sessionKeysFor.clear(); openings.clear();
  // The view key is now the new key's: publish it again.
  viewKeys.reset(); sdispatch({ type: "viewing", status: "unknown", error: null });
}

async function useUnlocked(u: Unlocked) {
  // The keyring may also carry the key of positions opened before (a move from wallet sign-in, or a change of key): scan uses every set.
  unlocked = u;
  adoptKeySets(u.keySets, u.payload.prev?.kind === "v1-seed" ? u.payload.prev.secret : null, u.secretsSeen);
  const used = storage();
  if (used) recordUse(used, kctx(), u, Date.now());
  kdispatch({ type: "unlocked", via: u.kind });
  dispatch({ type: "keys-ready" });
  try { await loadPositions(); }
  catch (e) { dispatch({ type: "error", message: msg(e) }); }
}

/** Runs one way of unlocking; what it opens is dropped if the wallet changed while it ran. */
async function unlockWith(via: "passkey" | "code" | "wallet", open: (k: KeyringAccount) => Unlocked | Promise<Unlocked>) {
  if (!keyringData || !external || keyringPanel.mode !== "unlock" || keyringPanel.busy) return;
  const same = sameSession();
  kdispatch({ type: "unlock-busy", via });
  try {
    const layout = programConfirmed(); // beside the passkey prompt, not before it (layoutRefused)
    const u = await open(keyringData);
    await layout;
    if (!same()) { lock(u); return; }
    await useUnlocked(u);
  } catch (e) { if (same()) kdispatch({ type: "unlock-failed", message: keyMsg(e) }); }
}
const unlockPasskey = () => (passkeysOn ? unlockWith("passkey", (k) => unlockWithPasskey(kctx(), k, { rpId })) : undefined);

/** The connected wallet's signMessage, for the SIWS text of the wallet-signature way in. */
const walletSigner = (): SignMessage => {
  const ext = external!;
  return async (message) => {
    const [{ signature }] = await ext.wallet.features["solana:signMessage"].signMessage({ account: ext.account, message });
    return signature as Uint8Array;
  };
};

const unlockWallet = () => unlockWith("wallet", (k) => unlockWithWallet(kctx(), k, { domain: location.host, signMessage: walletSigner() }));
const unlockCode = (text: string) => unlockWith("code", (k) => unlockWithRecoveryCode(kctx(), k, text));

/** Picks a market: the form, the feed and the open button follow it; positions of every market stay listed. */
function selectMarket(id: number) {
  dispatch({ type: "select-market", id });
  void refreshFeed();
  void poll();
}

function disconnect() {
  const left = rekeySent ? MANAGE_COPY.rekeyLeft : null;
  if (unlocked) lock(unlocked);
  if (setupDraft) wipeSetup(setupDraft);
  unlocked = null; setupDraft = null; setupResult = null; keyringData = null; memoVersion = MEMO_KEY_V1; keyringPanel = initialKeyringPanel;
  dropLegacy(); keySets = []; keyFor.clear(); sessionKeysFor.clear(); wipeNewCode(); wipeRekeyDraft(); pendingChange = null; manage = initialManage;
  session++; keysFor = null; pendingSetup = null;
  external = null; keys = null; program = null; connection = null; walletLabel = ""; viewKeys.reset();
  openings.clear(); refundChecks.clear(); fileCache.clear(); tried.clear();
  socialApi.signOut(); social = reduceSocial(social, { type: "reset" });
  prover.reset();
  void terminateProver();
  dispatch({ type: "disconnect" });
  if (left) dispatch({ type: "error", message: left });
  return left;
}

const handlers = {
  connect: () => void connect(),
  disconnect,
  signIn: () => void signIn(),
  signInOld: () => void signIn(true),
  keyring: {
    setup: () => void setupBegin(),
    move: () => void setupBegin(true),
    retryPasskey: () => void setupPasskey(),
    codeSaved: () => kdispatch({ type: "setup", action: { type: "code-saved" } }),
    backToCode: () => kdispatch({ type: "setup", action: { type: "back-to-code" } }),
    typeBack: (text: string) => setupTypeBack(text),
    save: () => void setupSave(),
    cancel: () => void setupCancel(),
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
    manageRekey: () => void manageRekey(),
    manageRekeyPasskey: () => void manageRekeyPasskey(),
    manageRekeyWallet: () => void manageRekeyWallet(),
    manageRekeyDropWallet: () => manageRekeyDropWallet(),
    manageRekeyNext: () => manageRekeyNext(),
    manageBackToWays: () => mdispatch({ type: "back-to-ways" }),
    manageRekeySave: (text: string) => void manageRekeySave(text),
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
  /** Only from a pending request's "Fill it now" button. */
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
if (configured) void pruneProvingCache(__ZK_PROVING_HASHES__, provingCache);
void refreshFaucet();
setInterval(() => void refreshFaucet(), 60_000);
setInterval(() => void poll(), POLL_MS);
setInterval(() => void refreshFeed(), 15_000);
setInterval(() => void syncSharing(), 30_000);
