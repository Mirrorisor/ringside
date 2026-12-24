/**
 * Pure state for the pilot page's passkey card (passkey plan PRs 6 and 7 on the page). No DOM, no network, no secrets:
 * the recovery code shown at set-up is passed to the view separately, never kept here.
 *
 * The card is off unless the build names the passkey domain (VITE_ZK_PASSKEY_RP_ID, app.ringsideperps.com in production) and it covers
 * the page's host, on devnet only (passkeyGate). With
 * it on, after the wallet connects the page reads the wallet's keyring account:
 * - a keyring exists: the card offers its ways in (passkey, then a wallet signature over the SIWS text if the keyring has
 *   one, then recovery code) and the old wallet sign-in is hidden,
 *   because positions opened with the keyring's keys don't open with the wallet-signature keys;
 * - no keyring and no private positions yet: set-up is offered beside wallet sign-in;
 * - no keyring but positions opened with wallet sign-in: wallet sign-in first; once signed in, the card offers to move to a
 *   passkey (plan PR 8), which seals the sign-in seed beside the new key so those positions keep opening.
 *
 * A keyring's card also links to wallet sign-in, only to manage positions opened before the move (the open rule in
 * opengate.ts refuses opens with those keys). A build with set-ups switched off offers none but still unlocks, and a build
 * with passkeys off still shows that a keyring exists, with the ways in that need no passkey.
 */
import { checkPasskeySite, initialSetupState, RINGSIDE_PASSKEY_RP_ID, setupReducer, type SetupAction, type SetupState } from "../setup.js";
import type { EnvelopeKind } from "../keyring.js";

export type KeyringPanel =
  | { mode: "off" }
  | { mode: "checking" }
  | { mode: "choose"; canSetUp: boolean; canMove: boolean; paused?: true }
  | { mode: "setup"; setup: SetupState; typeBackGroup: number; migrate: boolean }
  | { mode: "unlock"; order: EnvelopeKind[]; busy: "passkey" | "code" | "wallet" | null; codeOpen: boolean; error: string | null; noPasskeys?: true }
  | { mode: "unlocked"; via: EnvelopeKind };

export type KeyringEvent =
  | { type: "off" }
  | { type: "checking" }
  | { type: "no-keyring"; hasPositions: boolean; setupsPaused?: boolean }
  | { type: "has-keyring"; order: EnvelopeKind[]; noPasskeys?: boolean }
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
    case "no-keyring": return { mode: "choose", canSetUp: !e.hasPositions, canMove: false, ...(e.setupsPaused ? { paused: true as const } : {}) };
    case "legacy-ready": return p.mode === "choose" && !p.canSetUp && !p.paused ? { ...p, canMove: true } : p;
    case "has-keyring": {
      const order = e.noPasskeys ? e.order.filter((w) => w !== "passkey") : e.order;
      return { mode: "unlock", order, busy: null, codeOpen: !order.includes("passkey"), error: null, ...(e.noPasskeys ? { noPasskeys: true as const } : {}) };
    }
    case "check-failed": return p.mode === "checking" ? { mode: "unlock", order: [], busy: null, codeOpen: false, error: e.message } : p;
    case "setup-begin": {
      const migrate = e.migrate === true;
      return p.mode === "choose" && !p.paused && (migrate ? p.canMove : p.canSetUp) ? { mode: "setup", setup: initialSetupState, typeBackGroup: e.typeBackGroup, migrate } : p;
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
  olderKeyring: "The network served an older copy of your keyring than this device has seen. If you replaced your keys recently, don't open positions now: reload in a few minutes.",
  oldKeyBadge: "Opened with your old key",
  oldKeyBannerRotated: "Some positions still use your previous key. Anyone who had it can still read them. Close and reopen them when it suits you.",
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
  oldSignIn: "Sign in with your wallet to manage positions opened before the move",
  passkeysOff: "This wallet's trading key is kept in a passkey keyring, and passkeys are switched off on this page, so it can't open new positions here. You can still close and refund your positions after signing in. Settling needs the key that opened the position: your wallet for positions from wallet sign-in, your recovery code or wallet signature for the others.",
  paused: "New passkey set-ups are paused. Wallets that already have a keyring unlock as usual.",
  leaked: "Think your keys leaked (your recovery code, a passkey or a wallet signature)? Changing the ways in does not lock out anyone who already has one, and they can still read your positions. Close your open positions, unlock, and use Replace my keys so that new positions get keys they don't have. It can't hide what they could already read. If your wallet itself is compromised, use a new wallet.",
  cancel: "Cancel",
  typeBackLabel: "Four characters",
} as const;

/** Whether the pilot page offers passkeys at all, and the passkey domain it asks for. */
export function passkeyGate(o: { setting: string | undefined; hostname: string; cluster: "devnet" | "mainnet"; siteOk: boolean; configured: boolean }): { on: boolean; rpId: string } {
  const site = checkPasskeySite(o.setting, o.hostname);
  const pinned = site.ok && (site.rpId === RINGSIDE_PASSKEY_RP_ID || site.rpId === "localhost");
  return site.ok && pinned && o.configured && o.siteOk && o.cluster === "devnet" ? { on: true, rpId: site.rpId } : { on: false, rpId: "" };
}

/** The build's switch for new set-ups (VITE_ZK_PASSKEY_SETUP). Off stops set-up and the move; unlocking keeps working. */
export const passkeySetupsOn = (setting: string | undefined): boolean => !/^(off|0|false|no)$/i.test((setting ?? "").trim());
