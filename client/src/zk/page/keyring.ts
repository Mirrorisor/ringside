/**
 * Pure state for the pilot page's passkey card (passkey plan PRs 6 and 7 on the page). No DOM, no network, no secrets:
 * the recovery code shown at set-up is passed to the view separately, never kept here.
 *
 * The card is on where the passkey domain (ringsideperps.com, or VITE_ZK_PASSKEY_RP_ID; "off" turns it off) covers the page's host. With
 * it on, after the wallet connects the page reads the wallet's keyring account:
 * - a keyring exists: the card offers its ways in (passkey first, then recovery code) and wallet sign-in is hidden,
 *   because positions opened with the keyring's keys don't open with the wallet-signature keys;
 * - no keyring and no private positions yet: set-up is offered beside wallet sign-in;
 * - no keyring but positions opened with wallet sign-in: only wallet sign-in, until migration (plan PR 8) exists, so
 *   nobody is moved to keys that can't open their open positions.
 */
import { initialSetupState, setupReducer, type SetupAction, type SetupState } from "../setup.js";
import type { EnvelopeKind } from "../keyring.js";

export type KeyringPanel =
  | { mode: "off" }
  | { mode: "checking" }
  | { mode: "choose"; canSetUp: boolean }
  | { mode: "setup"; setup: SetupState; typeBackGroup: number }
  | { mode: "unlock"; order: EnvelopeKind[]; busy: "passkey" | "code" | null; codeOpen: boolean; error: string | null }
  | { mode: "unlocked"; via: EnvelopeKind };

export type KeyringEvent =
  | { type: "off" }
  | { type: "checking" }
  | { type: "no-keyring"; hasPositions: boolean }
  | { type: "has-keyring"; order: EnvelopeKind[] }
  | { type: "setup-begin"; typeBackGroup: number }
  | { type: "setup"; action: SetupAction }
  | { type: "setup-cancel" }
  | { type: "unlock-busy"; via: "passkey" | "code" }
  | { type: "unlock-failed"; message: string }
  | { type: "open-code" }
  | { type: "unlocked"; via: EnvelopeKind }
  | { type: "check-failed"; message: string };

export const initialKeyringPanel: KeyringPanel = { mode: "off" };

export function reduceKeyring(p: KeyringPanel, e: KeyringEvent): KeyringPanel {
  switch (e.type) {
    case "off": return initialKeyringPanel;
    case "checking": return { mode: "checking" };
    case "no-keyring": return { mode: "choose", canSetUp: !e.hasPositions };
    case "has-keyring": return { mode: "unlock", order: e.order, busy: null, codeOpen: !e.order.includes("passkey"), error: null };
    case "check-failed": return p.mode === "checking" ? { mode: "unlock", order: [], busy: null, codeOpen: false, error: e.message } : p;
    case "setup-begin": return p.mode === "choose" && p.canSetUp ? { mode: "setup", setup: initialSetupState, typeBackGroup: e.typeBackGroup } : p;
    case "setup": {
      if (p.mode !== "setup") return p;
      const setup = setupReducer(p.setup, e.action);
      return setup === p.setup ? p : { ...p, setup };
    }
    case "setup-cancel": return p.mode === "setup" && !(p.setup.step === "saving" && p.setup.busy) && p.setup.step !== "done" ? { mode: "choose", canSetUp: true } : p;
    case "unlock-busy": return p.mode === "unlock" && !p.busy ? { ...p, busy: e.via, error: null } : p;
    case "unlock-failed": return p.mode === "unlock" ? { ...p, busy: null, error: e.message } : p;
    case "open-code": return p.mode === "unlock" && !p.busy ? { ...p, codeOpen: true, error: null } : p;
    case "unlocked": return { mode: "unlocked", via: e.via };
  }
}

/** Whether the wallet's own "Sign in" (signature-derived keys) may be shown. */
export const walletSignInAllowed = (p: KeyringPanel): boolean => p.mode === "off" || p.mode === "choose";

/** Plain copy for the card. */
export const KEYRING_COPY = {
  checking: "Checking how this wallet unlocks…",
  offer: "New here? Protect your trading key with a passkey and a recovery code instead of a wallet signature. A look-alike site can't get a passkey's key, and one tap unlocks next time.",
  offerButton: "Set up a passkey",
  hasPositions: "This wallet already has private positions opened with wallet sign-in. Keep using wallet sign-in for now; moving them to a passkey comes later.",
  unlockTitle: "Unlock your positions",
  unlockBody: "This wallet's trading key is protected by a passkey and a recovery code. Your keys stay in this tab's memory.",
  passkeyButton: "Unlock with passkey",
  codeLink: "Use your recovery code instead",
  codeLabel: "Recovery code",
  codeButton: "Unlock",
  noWays: "This wallet's keyring couldn't be read. Try reloading the page.",
  cancel: "Cancel",
  typeBackLabel: "Four characters",
  olderKey: "This wallet's keyring also carries an older key, which this page can't use yet. Your positions are safe on chain; use a newer version of the page to manage them.",
} as const;
