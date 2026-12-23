/**
 * The one rule that says whether the pilot page may start a private open. The page applies it to facts read just then,
 * once before the open is built and again around the wallet's signature.
 *
 * An open is allowed only when the keys in use are the ones the connected wallet's keyring on chain holds (or the
 * wallet's own sign-in keys when it has no keyring and passkeys were not set up), the wallet is the one they were made
 * for, and a recovery code exists where the passkey plan requires one: losing every way in forfeits the collateral.
 *  - keyring keys: the keyring must still hold the same sealed secrets, with a recovery code and one other way in;
 *  - a wallet with no keyring and no positions (a first open) must set up a passkey and confirm its recovery code;
 *  - a wallet with positions from wallet sign-in and no keyring keeps opening (the move to a passkey is offered);
 *  - nothing opens while a set-up is in progress, or with wallet keys once a keyring exists;
 *  - with passkeys off, a wallet with a keyring opens nothing here.
 */
import { hasEnoughWaysIn } from "../keyring.js";

export type OpenRefusal =
  | "wallet-changed" | "setup-pending" | "set-up-first" | "setups-paused" | "keyring-gone" | "keyring-weak" | "keyring-here" | "keyring-off" | "keys-stale";
export type OpenGate = { ok: true } | { ok: false; reason: OpenRefusal };

export const OPEN_GATE_COPY: Record<OpenRefusal, string> = {
  "wallet-changed": "The connected wallet or its keys changed, so nothing was opened. Try again.",
  "setup-pending": "Finish or cancel the passkey set-up first. Nothing was opened.",
  "set-up-first": "Before your first private position, set up a passkey and confirm your recovery code. Without them, losing this tab's keys would lose the collateral.",
  "setups-paused": "New passkey set-ups are paused, so a wallet with no positions yet can't open one right now.",
  "keyring-gone": "This wallet's passkey keyring can't be read right now, so nothing was opened. Reload the page and unlock again.",
  "keyring-weak": "This wallet's keyring no longer has a recovery code and another way in, so nothing was opened. Add the missing one under Ways in first.",
  "keyring-here": "This wallet now has a passkey keyring, so nothing was opened with your wallet sign-in keys. Reload the page and unlock the keyring.",
  "keyring-off": "This wallet has a passkey keyring and passkeys are switched off on this page, so it can't open new positions here.",
  "keys-stale": "This wallet's keyring was changed elsewhere, so nothing was opened. Reload the page and unlock again.",
};

export function openGate(o: {
  passkeysOn: boolean;
  /** True when this tab's keys came from a passkey keyring (memo key v2), false for wallet sign-in keys. */
  keyringKeys: boolean;
  /** True when the wallet has no keyring and no positions, as read from the chain just now. */
  firstOpen: boolean;
  /** The keyring's envelopes as read just now, or null if there is no keyring account. */
  envelopes: Uint8Array[] | null;
  /** The connected wallet, or the key set in use, is not the one the open was started with. */
  walletChanged: boolean;
  /** A set-up is in progress in this tab. */
  setupPending: boolean;
  /** The keyring as read just now no longer holds the secrets these keyring keys were opened from. */
  keysStale: boolean;
  /** This build takes no new set-ups. */
  setupsPaused: boolean;
}): OpenGate {
  const no = (reason: OpenRefusal): OpenGate => ({ ok: false, reason });
  if (o.walletChanged) return no("wallet-changed");
  if (!o.passkeysOn) return o.envelopes ? no("keyring-off") : { ok: true };
  if (o.setupPending) return no("setup-pending");
  if (o.keyringKeys) {
    if (!o.envelopes) return no("keyring-gone");
    if (o.keysStale) return no("keys-stale");
    return hasEnoughWaysIn(o.envelopes) ? { ok: true } : no("keyring-weak");
  }
  if (o.envelopes) return no("keyring-here");
  return o.firstOpen ? no(o.setupsPaused ? "setups-paused" : "set-up-first") : { ok: true };
}
