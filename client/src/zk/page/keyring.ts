/**
 * Pure state for the pilot page's passkey card (passkey plan PRs 6 and 7 on the page). No DOM, no network, no secrets:
 * the recovery code shown at set-up is passed to the view separately, never kept here.
 *
 * The card is off unless the build names the passkey domain (VITE_ZK_PASSKEY_RP_ID, ringsideperps.com in production) and it covers
 * the page's host, on devnet only (passkeyGate). With
 * it on, after the wallet connects the page reads the wallet's keyring account:
 * - a keyring exists: the card offers its ways in (passkey, then a wallet signature over the SIWS text if the keyring has
 *   one, then recovery code) and the old wallet sign-in is hidden,
 *   because positions opened with the keyring's keys don't open with the wallet-signature keys;
 * - no keyring and no private positions yet: set-up is offered beside wallet sign-in;
 * - no keyring but positions opened with wallet sign-in: wallet sign-in first; once signed in, the card offers to move to a
 *   passkey (plan PR 8), which seals the sign-in seed beside the new key so those positions keep opening.
 */
import { checkPasskeySite, initialSetupState, setupReducer, type SetupAction, type SetupState } from "../setup.js";
import type { EnvelopeKind } from "../keyring.js";

export type KeyringPanel =
  | { mode: "off" }
  | { mode: "checking" }
  | { mode: "choose"; canSetUp: boolean; canMove: boolean }
  | { mode: "setup"; setup: SetupState; typeBackGroup: number; migrate: boolean }
  | { mode: "unlock"; order: EnvelopeKind[]; busy: "passkey" | "code" | "wallet" | null; codeOpen: boolean; error: string | null }
  | { mode: "unlocked"; via: EnvelopeKind };

export type KeyringEvent =
  | { type: "off" }
  | { type: "checking" }
  | { type: "no-keyring"; hasPositions: boolean }
  | { type: "has-keyring"; order: EnvelopeKind[] }
  | { type: "legacy-ready" }
  | { type: "setup-begin"; typeBackGroup: number; migrate?: boolean }
  | { type: "setup"; action: SetupAction }
  | { type: "setup-cancel" }
  | { type: "unlock-busy"; via: "passkey" | "code" | "wallet" }
  | { type: "unlock-failed"; message: string }
  | { type: "open-code" }
  | { type: "unlocked"; via: EnvelopeKind }
  | { type: "check-failed"; message: string };

export const initialKeyringPanel: KeyringPanel = { mode: "off" };

export function reduceKeyring(p: KeyringPanel, e: KeyringEvent): KeyringPanel {
  switch (e.type) {
    case "off": return initialKeyringPanel;
    case "checking": return { mode: "checking" };
    case "no-keyring": return { mode: "choose", canSetUp: !e.hasPositions, canMove: false };
    case "legacy-ready": return p.mode === "choose" && !p.canSetUp ? { ...p, canMove: true } : p;
    case "has-keyring": return { mode: "unlock", order: e.order, busy: null, codeOpen: !e.order.includes("passkey"), error: null };
    case "check-failed": return p.mode === "checking" ? { mode: "unlock", order: [], busy: null, codeOpen: false, error: e.message } : p;
    case "setup-begin": {
      const migrate = e.migrate === true;
      return p.mode === "choose" && (migrate ? p.canMove : p.canSetUp) ? { mode: "setup", setup: initialSetupState, typeBackGroup: e.typeBackGroup, migrate } : p;
    }
    case "setup": {
      if (p.mode !== "setup") return p;
      const setup = setupReducer(p.setup, e.action);
      return setup === p.setup ? p : { ...p, setup };
    }
    case "setup-cancel": return p.mode === "setup" && !(p.setup.step === "saving" && p.setup.busy) && p.setup.step !== "done" ? { mode: "choose", canSetUp: !p.migrate, canMove: p.migrate } : p;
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
  hasPositions: "This wallet already has private positions opened with wallet sign-in. Sign in with your wallet first; then you can move to a passkey.",
  moveOffer: "Move to a passkey: one tap unlocks next time, and new positions get a key a look-alike site can't get. Your open positions keep their old key until they close, and the passkey opens them too.",
  moveButton: "Move to a passkey",
  oldKeyBadge: "Opened with your old key",
  oldKeyBanner: "Some positions still use the key from wallet sign-in, which a look-alike site could ask you to sign for. Close and reopen them when it suits you.",
  unlockTitle: "Unlock your positions",
  unlockBody: "This wallet's trading key is protected by a passkey and a recovery code. Your keys stay in this tab's memory.",
  passkeyButton: "Unlock with passkey",
  walletButton: "Sign with your wallet",
  walletNote: "Your wallet will ask you to sign a sign-in message for this site. It doesn't send a transaction.",
  unstableUseSetup: "This wallet signs differently each time, so wallet sign-in can't hold your key. Set up a passkey instead: it doesn't need the wallet to sign the same way twice.",
  codeLink: "Use your recovery code instead",
  codeLabel: "Recovery code",
  codeButton: "Unlock",
  noWays: "This wallet's keyring couldn't be read. Try reloading the page.",
  cancel: "Cancel",
  typeBackLabel: "Four characters",
} as const;

/** Whether the pilot page offers passkeys at all, and the passkey domain it asks for. */
export function passkeyGate(o: { setting: string | undefined; hostname: string; cluster: "devnet" | "mainnet"; siteOk: boolean; configured: boolean }): { on: boolean; rpId: string } {
  const site = checkPasskeySite(o.setting, o.hostname);
  return site.ok && o.configured && o.siteOk && o.cluster === "devnet" ? { on: true, rpId: site.rpId } : { on: false, rpId: "" };
}
