/**
 * Whether the pilot page may start a private open (passkey plan, decided change from the 13 Dec attack review: "Recovery code before the
 * first open"). Losing every way in forfeits the collateral, so with passkeys on:
 *  - keys from a passkey keyring may open only while the keyring as read now still holds a recovery code and one other way in;
 *  - a wallet with no keyring and no positions yet (a first open) must set up a passkey and confirm its recovery code first, rather than open
 *    with wallet sign-in keys that have no recovery code at all;
 *  - a wallet that already has positions from wallet sign-in keeps opening as before (the move to a passkey is offered, not forced).
 * With passkeys off (a build without a passkey site) nothing changes.
 */
import { hasEnoughWaysIn } from "../keyring.js";

export type OpenGate = { ok: true } | { ok: false; reason: "set-up-first" | "keyring-gone" | "keyring-weak" };

export const OPEN_GATE_COPY: Record<Exclude<OpenGate, { ok: true }>["reason"], string> = {
  "set-up-first": "Before your first private position, set up a passkey and confirm your recovery code. Without them, losing this tab's keys would lose the collateral.",
  "keyring-gone": "This wallet's passkey keyring can't be read right now, so nothing was opened. Reload the page and unlock again.",
  "keyring-weak": "This wallet's keyring no longer has a recovery code and another way in, so nothing was opened. Add the missing one under Ways in first.",
};

export function openGate(o: {
  passkeysOn: boolean;
  /** True when this tab's keys came from a passkey keyring (memo key v2), false for wallet sign-in keys. */
  keyringKeys: boolean;
  /** True when the wallet has no keyring and no positions (the page offers set-up). */
  firstOpen: boolean;
  /** The keyring's envelopes as read just now, or null if there is no keyring account. Only read when keyringKeys. */
  envelopes: Uint8Array[] | null;
}): OpenGate {
  if (!o.passkeysOn) return { ok: true };
  if (o.keyringKeys) {
    if (!o.envelopes) return { ok: false, reason: "keyring-gone" };
    return hasEnoughWaysIn(o.envelopes) ? { ok: true } : { ok: false, reason: "keyring-weak" };
  }
  return o.firstOpen ? { ok: false, reason: "set-up-first" } : { ok: true };
}
