/**
 * Pure state for managing a keyring's ways in on the pilot page (the page part of passkey plan PR 7): the list of ways in
 * with when each was last used on this device, adding a passkey, replacing the recovery code (shown once, then four
 * characters typed back), removing a way in after an in-page confirmation, and dropping the old key once no position uses
 * it, and (plan PR 9) adding a wallet signature as a way in, marked as the weaker one, with the offer to remove it again
 * so the wallet is passkey-only. No DOM, no network, no secrets: a new recovery code is passed to the view separately while it is shown.
 */
import { KEYRING_COPY } from "./keyring.js";
import { parseEnvelope, type EnvelopeKind } from "../keyring.js";
import { lastUseKey } from "../waysin.js";

export interface WayIn {
  kind: EnvelopeKind;
  /** Hex of the envelope id: the handle the page passes back to remove this way in. */
  idHex: string;
  /** When this device last unlocked with it (ms), or null. Kept on this device only. */
  lastUsed: number | null;
  /** The weaker way in: a wallet signature, which a look-alike site can ask for on a wallet that doesn't check SIWS domains. */
  weak: boolean;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** The keyring's ways in, passkeys first, then the recovery code, then a wallet signature; unreadable envelopes are skipped. */
export function listWaysIn(envelopes: Uint8Array[], lastUse: Record<string, number>): WayIn[] {
  const order: Record<EnvelopeKind, number> = { passkey: 0, recovery: 1, wallet: 2 };
  const out: WayIn[] = [];
  for (const e of envelopes) {
    const p = parseEnvelope(e);
    if (!p) continue;
    const used = lastUse[lastUseKey(p.kind, p.id)];
    out.push({ kind: p.kind, idHex: hex(p.id), lastUsed: typeof used === "number" ? used : null, weak: p.kind === "wallet" });
  }
  return out.sort((a, b) => order[a.kind] - order[b.kind]);
}

/** Bytes of an envelope id from `WayIn.idHex`. */
export function idFromHex(idHex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(idHex)) throw new Error("bad envelope id");
  return Uint8Array.from(idHex.match(/../g)!, (b) => parseInt(b, 16));
}

/** "Last used today", "yesterday", "N days ago", or "not used on this device". */
export function lastUsedText(at: number | null, now: number): string {
  if (at === null) return "Not used on this device";
  const days = Math.floor((startOfDay(now) - startOfDay(at)) / 86_400_000);
  if (days <= 0) return "Last used today";
  if (days === 1) return "Last used yesterday";
  return `Last used ${days} days ago`;
}
const startOfDay = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

export type ManagePanel =
  | { view: "list"; busy: string | null; error: string | null; notice: string | null; confirm: { kind: EnvelopeKind; idHex: string; warn: boolean } | null }
  | { view: "new-code"; step: "show" | "type-back"; typeBackGroup: number; busy: string | null; error: string | null }
  /** Replacing the keys (rekey.ts): the ways in to keep, the new code, the type-back. `sealed` once the bytes to send are fixed. */
  | { view: "rekey"; step: "ways" | "show" | "type-back"; typeBackGroup: number; busy: string | null; error: string | null; sealed: boolean };

export type ManageEvent =
  | { type: "busy"; label: string }
  | { type: "relabel"; label: string }
  | { type: "done"; notice: string }
  | { type: "failed"; message: string }
  | { type: "ask-remove"; kind: EnvelopeKind; idHex: string; warn: boolean }
  | { type: "cancel" }
  | { type: "new-code"; typeBackGroup: number }
  | { type: "code-saved" }
  | { type: "back-to-code" }
  | { type: "rekey"; typeBackGroup: number }
  | { type: "rekey-code" }
  | { type: "back-to-ways" }
  | { type: "sealed" }
  | { type: "idle" };

export const initialManage: ManagePanel = { view: "list", busy: null, error: null, notice: null, confirm: null };

export function reduceManage(p: ManagePanel, e: ManageEvent): ManagePanel {
  switch (e.type) {
    case "busy": return p.busy ? p : p.view === "list" ? { ...p, busy: e.label, error: null, notice: null } : { ...p, busy: e.label, error: null };
    case "relabel": return p.busy ? { ...p, busy: e.label } : p;
    case "done": return { view: "list", busy: null, error: null, notice: e.notice, confirm: null };
    case "failed": return { ...p, busy: null, error: e.message };
    case "ask-remove": return p.view === "list" && !p.busy ? { ...p, confirm: { kind: e.kind, idHex: e.idHex, warn: e.warn }, error: null, notice: null } : p;
    case "cancel": return p.busy ? p : initialManage;
    case "new-code": return p.view === "list" && !p.busy ? { view: "new-code", step: "show", typeBackGroup: e.typeBackGroup, busy: null, error: null } : p;
    case "code-saved": return p.view !== "list" && p.step === "show" ? { ...p, step: "type-back", error: null } : p;
    case "back-to-code": return p.view !== "list" && p.step === "type-back" && !p.busy ? { ...p, step: "show", error: null } : p;
    // Also from a busy list: the checks before a rekey run there.
    case "rekey": return p.view === "list" ? { view: "rekey", step: "ways", typeBackGroup: e.typeBackGroup, busy: null, error: null, sealed: false } : p;
    case "rekey-code": return p.view === "rekey" && p.step === "ways" && !p.busy ? { ...p, step: "show", error: null } : p;
    case "back-to-ways": return p.view === "rekey" && p.step === "show" && !p.busy && !p.sealed ? { ...p, step: "ways", error: null } : p;
    case "sealed": return p.view === "rekey" ? { ...p, sealed: true } : p;
    case "idle": return { ...p, busy: null };
  }
}

export const KIND_LABEL: Record<EnvelopeKind, string> = { passkey: "Passkey", recovery: "Recovery code", wallet: "Wallet signature" };

export const MANAGE_COPY = {
  title: "Ways to unlock",
  body: "Keep at least a recovery code and one other way in. Losing every way in means open positions can't be refreshed or settled.",
  addPasskey: "Add a passkey",
  addPasskeyBusy: "Waiting for your passkey…",
  added: "Passkey added.",
  replaced: "That passkey was already here; it has been updated.",
  newCode: "Make a new recovery code",
  newCodeTitle: "Your new recovery code",
  newCodeBody: "Write it down or save it in your password manager. Once it is saved on chain, this page takes it instead of your old code. That does not lock out anyone who already has the old code: they can still read your positions.",
  newCodeSaved: "I've saved it",
  newCodeCheck: "Type the {group} group of four characters from your new code.",
  newCodeSave: "Sign and save",
  codeReplaced: "New recovery code saved. This page no longer takes the old one, but anyone who already has it can still read your positions.",
  remove: "Remove",
  removeAsk: "Remove this way in? It does not lock out anyone who already has it. Your wallet will ask you to sign.",
  removeLastPasskey: "This is your last passkey. You'll need your recovery code to unlock until you add another.",
  removeConfirm: "Yes, remove it",
  removed: "Removed from your keyring. Anyone who already had it can still read your positions.",
  cancel: "Cancel",
  dropOld: "Remove the old key",
  dropUnknown: "One of your positions can't be opened with any key held here, so it may still need the old one. Nothing was changed: close or reclaim that position first.",
  dropOldBody: "No position uses the key from wallet sign-in any more, so you can take it out of your keyring. That does not lock out anyone who already has your sign-in signature: they can still read positions opened with it. Shares and theses sealed with the old key can no longer be opened or proven from this keyring.",
  droppedOld: "The old key is removed.",
  signing: "Waiting for your wallet…",
  addWallet: "Add a wallet signature",
  addWalletBody: "Lets your wallet unlock here by signing a sign-in message for this site, twice the first time. It's the weaker way in: a wallet that doesn't check which site is asking could sign it for a look-alike site.",
  addWalletBusy: "Waiting for your wallet to sign twice…",
  walletAdded: "Wallet signature added.",
  walletReplaced: "Wallet signature updated.",
  weak: "Weaker: a look-alike site could ask your wallet for this signature",
  passkeyOnly: "Make it passkey-only",
  passkeyOnlyBody: "Your passkey and recovery code are enough. Removing the wallet signature stops this page taking it. It does not lock out a site that already got your signature: it can still read your positions.",
  leaked: KEYRING_COPY.leaked,
  notAdded: "Your other ways in are unchanged.",
  orphanPasskey: "The new passkey was made on your device but not added to this wallet, so you can delete it in your passkey manager. Your other ways in are unchanged.",
  unsure: "We can't tell yet whether this was saved: the network didn't confirm it. Check again in a minute.",
  unsureCode: "We can't tell yet whether your new code was saved: the network didn't confirm it. Keep the new code and your old one. Try again in a minute.",
  unsurePasskey: "We can't tell yet whether the new passkey was added: the network didn't confirm it. Keep it, and reload in a minute to check.",
  codeNotSaved: "The new code was not saved, so it is not in use. This tab did not change your old one.",
  rekeyTitle: "Replace my keys",
  rekeyOffer: "Think a device, your recovery code or a wallet signature leaked? Replace your keys: new positions get a new trading key, you get a new recovery code, and each way in you keep is sealed again. Your old code and the ways in you leave out won't open the new keys.",
  rekeyLimits: "It does not fix what already happened: whoever had your old keys can still read positions opened under them, open or closed. And it doesn't help if your wallet itself is compromised; then use a new wallet.",
  rekeyChecking: "Checking the chain…",
  rekeyWaysBody: "Keep the ways in you still trust: add each passkey you keep, one at a time. Each one asks twice. To add a new device, cancel and add its passkey first.",
  rekeyPasskeys: "Passkeys kept: {done} of {total}.",
  rekeyTap: "Tap a passkey to keep",
  rekeyWallet: "Keep my wallet signature",
  rekeyWalletWarn: "Your wallet will sign a new message for your new keys, so a signature from before won't open them. It is still the weaker way in: a wallet that doesn't check which site is asking could sign the new one for a look-alike site. If that's how yours got out, don't keep it.",
  rekeyPasskeyBusy: "Waiting for your passkey. It asks twice…",
  rekeyWalletKept: "Your wallet signature will be a way in.",
  rekeyWalletDrop: "Don't keep it",
  rekeyNext: "Show my new recovery code",
  rekeyCodeBody: "Write it down or save it in your password manager. It takes effect only once it is saved on chain: until this page says your keys are replaced, keep your old code too.",
  rekeySave: "Sign and replace",
  rekeyDone: "Your keys are replaced. Use the new recovery code from now on. Positions opened before still use your previous key: manage them here as usual, and press Remove the old key once none is left. Whoever had your old keys can still read them. People may still share positions to your old viewing key until you sign in to the social features and publish the new one.",
  rekeyUnsure: "We can't tell yet whether your keys were replaced: the network didn't confirm it. Keep the new code and your old one, and try again in a minute. If you reload, one of the two codes unlocks.",
  rekeyNotSaved: "Your keys were not replaced: the new code is not in use. This tab changed nothing, so your old recovery code and ways in are as they were.",
  rekeyElsewhere: "This wallet's keyring was changed elsewhere while you were replacing your keys, so your keys were not replaced by this tab and its new code is not in use. Reload the page, unlock and start again.",
  rekeyHasPrevious: "Your keyring still holds a previous key for positions opened before. Close and settle those positions, press Remove the old key, then replace your keys. If your keys may have leaked, don't open new positions until then.",
  rekeyByOther: "Your keys were replaced elsewhere, in another tab or on another device, so this page locked. The new code shown here is not in use; the one that counts is the one shown there.",
  rekeyNotSavedUnread: "Your keys were not replaced by this tab, and the new code is not in use. The chain couldn't be read to look for changes made elsewhere, so keep every code you have.",
  rekeyLeft: "A replacement of your keys may have been sent and isn't confirmed. Keep the new code and your old one until you have unlocked again.",
  rekeySessionLive: "A trading session is live that may have been made while your keys were being replaced, with keys from before. Disable or revoke it.",
  dropOldWait: "An open sent just before your keyring last changed could still arrive. This device waits about two minutes from when it first sees a change. Try again shortly. Nothing was changed.",
  noSol: "Your wallet doesn't have enough SOL for the network fee and account rent. Add some SOL and try again.",
  rekeyPending: "An earlier change to your keyring isn't confirmed yet, so your keys weren't touched. Try again in a minute.",
  dropOldBodyRotated: "No position uses your previous key any more, so you can take it out of your keyring. That does not lock out anyone who already has it: they can still read positions opened with it. Shares and theses sealed with the old key can no longer be opened or proven from this keyring.",
} as const;
