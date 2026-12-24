/** Plain-language copy for the pilot page. Kept out of the DOM code so tests can pin the required statements. */
import type { Status } from "./state.js";

export const COPY = {
  title: "Private positions",
  selfFillFinal: "This request can't be filled from this page any more. The keeper or the market's authority will resolve it.",
  selfFillNotYet: "This request can't be filled yet. Try again in a few seconds.",
  selfFillChanged: "This account changed since it was shown, so nothing was sent. Check your positions and try again.",
  pythKeeperWillFill: "This request can't be filled from this page right now. The keeper will fill it.",
  pythCheckFailed: "The check before signing failed, so that step was not sent. Try again in a few seconds, or wait for the keeper.",
  pythRentLeft: "Filled. The temporary price accounts were not closed, so their rent (about 0.01 SOL) has not come back to your wallet. Use \"Recover temporary rent\" to get it.",
  fillWalletChanged: "The connected wallet changed, so nothing more was sent. Try again.",
  pythRentStillLeft: "Some temporary rent is still not recovered. Try again in a minute.",
  banner: "This is a devnet pilot. Nothing here is real money, and it may be reset at any time.",
  keys: "The proving keys are DEV keys from a single-contributor setup. Do not trust them with anything of value.",
  publicList: [
    "What is public: your collateral tier, the entry and exit times, your price range, and your settled PnL on chain.",
    "What stays private: your side and size, while the position is open and you do not make it public. Settling it reveals them too, unless the payout is 0 or reaches its cap. Proofs are made on this device only.",
    "If you make a position public, its side, size and entry become public permanently, and anyone can then work out its PnL, including after it closes.",
  ],
  lp: "Ringside's capital is the LP: you trade against it, not against other traders.",
  admin: "The admin controls the devnet price. It is set by a bot (Hyperliquid mid prices for SOL, BTC and ETH; see the memecoin note for memecoins) and is not an oracle.",
  memecoin: "This is a memecoin market. Compared with SOL it has lower leverage, a wider price band and a shorter grace period before an out-of-range position is forfeited, because memecoin prices move fast. The mark is the paper app's TWAP of mainnet pools, posted by Ringside's bot, so it is admin-controlled and not an oracle. Anyone willing to spend real money in a thin mainnet pool can move it (up to 15% per TWAP window, more if sustained). Paper-app trades do not move it. Only test USDC is at stake here.",
  watchtowerNoCover: "Ringside's watchtower, which keeps ranges fresh for you, could not cover this position at this leverage, side and range width. You would need to refresh it yourself before its range expires or the price nears an edge. Lower leverage lets the watchtower cover it.",
  leverageCap: "The most this range width and side allow. Higher leverage would not pass the proof's safety check, so it is not offered.",
  faucetIntro: "Need devnet USDC to try this? The faucet gives 1,000 test USDC and 0.05 SOL, once per wallet per day. Your wallet signs a free message; no transaction is sent from your wallet. The faucet keeps your wallet and IP address for 7 days to enforce its limits, and a faucet is cheap to farm with fresh wallets; the daily caps bound that. Your positions on chain were already linked to your wallet; side and size stay private.",
  openNotListed: "New positions are not offered on this market right now: it is not on the service's list. Positions you already have here can still be managed.",
  notYours: "This sign-in can't open these positions on this wallet. Each may belong to an earlier sign-in or to someone else, or the note stored with it may be damaged.",
  notYoursClose: "An open one can still be closed: that needs only this wallet's signature.",
  notYoursCloseWarning: "This sign-in cannot settle it afterwards. If no sign-in can open it before the settle window ends, the collateral cannot be collected.",
  notYoursReclaim: "A finished one holds only the account's rent, which this wallet can reclaim.",
  signIn: "Sign one message to unlock your private positions. It costs nothing and sends no transaction. Only sign it on a Ringside page.",
  keysMemory: "Your keys stay in this tab's memory. Closing the tab forgets them; signing in again brings your positions back from the chain.",
  graceWarning: "Out of range. If the mark is still outside your range when this countdown ends, the position is forfeited.",
  lateClaim: "Forfeited. You can still claim what is left before the window ends, but a penalty comes off the claim.",
  notConfigured: "The private pilot is not configured on this build. Set VITE_ZK_PROGRAM_ID, VITE_ZK_RPC and VITE_ZK_MARKET to enable it.",
  noWallet: "No Solana wallet found. Install one that supports message signing (Phantom, Backpack, Solflare), then reload.",
  proving: "Making your proof on this device…",
  socialNote: "Optional: make a position public and post a thesis. Making a position public is permanent.",
  socialSignIn: "Sign in to Ringside's social service to post or make a position public. This signature costs nothing and sends no transaction.",
  socialNotConfigured: "The social service is not reachable from this page, so public positions and theses are unavailable.",
  pnlToggle: "Show my settled PnL publicly",
  pnlToggleHelp: "Off by default. This only controls whether Ringside displays the PnL of your closed public positions. It does not hide it: a public position's side, size and entry are public, so anyone can compute its PnL, including after it closes. Open public positions always show a live PnL computed from the public mark.",
  revealWarning: "Making this position public is permanent and cannot be undone. Everyone will see its side, size, entry price and collateral tier, linked to your wallet, and anyone can compute its PnL from them, including after it closes. The \"Show PnL\" setting only controls whether Ringside displays that PnL, not whether others can work it out. To prove the position is yours, this device sends that one position's secret, side, size and salt to Ringside's server once; the server checks them against the chain and keeps only the public fields. Your other positions stay private.",
  revealConfirm: "Yes, make this position public forever",
  revealCancel: "Cancel, keep it private",
  shareTitle: "Share this position with one wallet?",
  shareBody: "That wallet will see this position's side, size and collateral tier while it is open. Nobody else will, and Ringside's server cannot read it: it is locked on this device to that wallet's own key. You can stop sharing later, but the wallet may keep what it already saw. Sharing again with another wallet replaces this one.",
  preUpgradeTitle: "Opened before the proof upgrade",
  preUpgradeBody: "These positions are yours, but this page can't manage them: they were made for the previous proof system. The upgraded program accepts no proof for them, so they cannot be refreshed or settled.",
  preUpgradeStatus: { pendingOpen: "Opening", open: "Open", pendingClose: "Closing", closed: "Closed, not settled", forfeited: "Forfeited, not claimed", done: "Done" },
  preUpgradeAdvice: {
    pendingOpen: "Not filled yet. You need not do anything now: a request made before the upgrade is normally refunded in full. If it shows as open instead, contact Ringside's team at once.",
    open: "Contact Ringside's team before the range expires. After that it can be forfeited. It can only be settled if they restore the previous version.",
    pendingClose: "Contact Ringside's team before the range expires. It can only be settled if they restore the previous version.",
    closed: "Contact Ringside's team before the settle window ends. After that the collateral can be moved to the pool. It can only be settled if they restore the previous version.",
    forfeited: "Contact Ringside's team before the claim window ends. After that the collateral can be moved to the pool. It can only be claimed if they restore the previous version.",
    done: "Nothing is owed on it. You can reclaim the account's rent.",
  },
  outdatedTitle: "Positions that can only be refunded",
  outdatedBody: "These were opened under a different version of the proof system from the one the program uses now, so it accepts no proof for them: they cannot be refreshed, closed or settled. You can take the collateral back, with no profit or loss: any profit you had not settled is not paid. Once a request has been filled, the open fee is not returned. Take it now: waiting gains nothing. The refund goes to this wallet's USDC account, and your wallet pays the network fee.",
  outdatedNote: {
    pendingOpen: "Never filled: the whole tier comes back, open fee included.",
    open: "The open fee is not returned, and there is no profit or loss.",
    pendingClose: "The open fee is not returned, and there is no profit or loss.",
    closed: "Not settled: a profit fixed at the close is not paid, and a loss is not taken. The open fee is not returned.",
    forfeited: "The collateral less the recorded late-claim penalty. No profit is paid, and the open fee is not returned.",
    done: "Nothing is owed on it. You can reclaim the account's rent.",
  },
  unconfirmedTitle: "Positions this page cannot manage right now",
  versionsDiffer: "This page and the program may be on different versions. Reload the page.",
  unconfirmedClose: "Closing needs no proof, so an open position can still be closed from here.",
  outdatedNoSol: "This wallet does not have enough SOL for the network fee and account rent, so the refund could not be checked or sent. Add some SOL and try again.",
  outdatedRefund: "Refund to this wallet",
  outdatedRefused: "The refund would not go through right now. Try again in a minute, or reload the page.",
  outdatedNotYours: "This position does not belong to the connected wallet.",
  proofOutdated: "The program was upgraded and no longer accepts proofs for this position. Reload the page: you can take its collateral back there.",
  reloadPage: "The proving files on the server don't match this page. Reload the page and try again.",
  proofRefused: "The program refused the proof. This page may be out of date: reload it and try again.",
  viewingButton: "Set up private viewing",
  viewingFailed: "Private viewing could not be set up. Use the button to try again.",
  viewKeyFingerprint: "View key fingerprint",
  viewKeyFingerprintNote: "Compare this with the other person out of band (a message or a call) to be sure you share with the right key.",
  shareNoViewKey: "That wallet has not set up private viewing yet. Ask its owner to open this page and unlock their private positions once, then share again.",
  sharedWithYou: "Shared with you",
  sharedWithYouNote: "Positions other wallets chose to show you. Only you can read them, and only on this device after you unlock your private positions.",
  programMismatch: "This page and the program do not match, so nothing new can be opened or set up from here. Positions listed here can still be closed, settled or reclaimed. Reload the page; if this stays, it has to be updated.",
  openUnconfirmed: "This market's setup could not be read from the chain, so nothing can be opened on it right now. Your positions and the other markets work as usual, and it is read again shortly.",
  unstableWallet: "This wallet signs differently each time, so it can't hold private positions. Use a standard wallet such as Phantom, Backpack or Solflare.",
  priceMoved: "The price moved while you were confirming. Try again.",
  priceUnavailable: "This market's price feed has no fresh price right now, so the page cannot price a trade. Try again in a minute.",
  wrongOwner: "This market is not run by Ringside's key, so this page will not open a position on it. Your existing positions there can still be refreshed, closed and settled.",
  closeConfirmTitle: "Close this position?",
  closeConfirmBody: "This asks the keeper to close the position at the current price. It cannot be undone once the keeper fills it.",
  closeConfirmYes: "Yes, close it",
  claimConfirmTitle: "Claim late?",
  claimConfirmBody: "This position was forfeited. Claiming now pays out what is left after the close fee and the late-claim penalty, and the penalty cannot be avoided.",
  claimConfirmYes: "Yes, claim with the penalty",
  confirmCancel: "Cancel",
  thesisNote: "Theses are public and show your wallet address. To post one you need at least one position made public, and you can post up to 10 a day. You can only cite a position that you have made public.",
  socialUnlisted: "This market is not in the social service's list, so public positions and theses are not available for it.",
  thesisSealNote: "Back it with one of your open private positions: readers see that you have a live position in this market, not its side. Once it closes, you can show which side it was, checked against the chain.",
  thesisSealed: "Backed by a live private position. Its side stays hidden until the position closes.",
  thesisProveNote: "Your position has closed, so its side follows from the public settle anyway. Showing it sends this one position's opening to Ringside's server once to check it; only the side is kept.",
  feedEmpty: "No public positions or theses for this market yet.",
  pnlHiddenByOwner: "PnL hidden by its owner",
} as const;

/** Every statement the page must make plainly (Global Constraints). */
export const REQUIRED_STATEMENTS: { id: string; re: RegExp }[] = [
  { id: "devnet-pilot", re: /devnet pilot/i },
  { id: "dev-keys", re: /DEV keys/ },
  { id: "public-tier", re: /collateral tier/i },
  { id: "public-times", re: /entry and exit times/i },
  { id: "public-range", re: /price range/i },
  { id: "public-pnl", re: /settled PnL on chain/i },
  { id: "lp", re: /Ringside's capital is the LP/ },
  { id: "admin-price", re: /admin controls the devnet price/i },
];

const LABELS: Record<Status, string> = {
  pendingOpen: "Opening",
  open: "Open",
  pendingClose: "Closing",
  closed: "Closed: settle to collect",
  forfeited: "Forfeited: late claim",
  done: "Done: reclaim rent",
};
export const statusLabel = (s: Status): string => LABELS[s];
/** OC-07: a late open is opened at its fill price after its window, with the close requested in the same step. */
export const LATE_OPEN_LABEL = "Late open: closing at the next price";
/** OC-07: why the fill does not depend on who fills it. */
export const FILL_PRICE_NOTE = "Your open fills at the first price posted after your request, whoever sends the fill. With no price in the open window, the whole tier comes back, fee included.";
/** Shown with the "Fill it now" button on a pending open nobody filled yet. */
export const SELF_FILL_NOTE = "Nobody has filled this request yet. You can fill it yourself: the price is the same whoever fills, and your wallet pays the network fee.";
export const SELF_FILL_BUTTON = "Fill it now";
/** Added under SELF_FILL_NOTE on a Pyth-priced market. */
export const PYTH_SELF_FILL_NOTE = "On this market your wallet posts the price itself, so it asks you to sign a few transactions. Most of the cost is temporary rent that comes back when the last one closes the accounts.";
/** ZKP-04: a refund the wallet's own token account could not take waits in its claim account. */
export const refundWaitingText = (usdc: string): string => `Refund waiting: ${usdc} USDC`;
export const REFUND_WAITING_NOTE = "A refund could not go to your USDC account, so it is held for you. Withdraw sends it to your USDC account (created if missing; your wallet pays the small rent).";

export const shortAddr = (a: string): string => (a.length > 9 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

/** m:ss */
export const graceText = (secs: number): string => `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, "0")}`;

/** Micro-USDC to "1,234.57" (rounded down). */
export function fmtUsdc(v: bigint): string {
  const cents = v / 10_000n;
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${whole}.${(cents % 100n).toString().padStart(2, "0")}`;
}

/** m:ss under an hour, else "3h 12m", else "2d 4h". */
export function durationText(secs: number): string {
  if (secs <= 0) return "0:00";
  if (secs < 3600) return graceText(secs);
  if (secs < 86_400) return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
  return `${Math.floor(secs / 86_400)}d ${Math.floor((secs % 86_400) / 3600)}h`;
}
/** Shown when this browser noted price accounts of this wallet that are still open. */
export const PYTH_TOO_OLD_NOTE = "This close has waited about 30 days, further back than this page can look up its price. The keeper can still fill it.";
export const PYTH_LEFTOVER_NOTE = "An earlier fill left temporary price accounts open. Closing them returns their rent to your wallet.";
export const PYTH_LEFTOVER_BUTTON = "Recover temporary rent";
