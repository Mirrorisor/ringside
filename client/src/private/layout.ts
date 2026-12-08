/**
 * THE one module that encodes the private market program's interface. Everything else in src/private/ and
 * app/private/ reads layouts, seeds, units, visibility and config from here, so when INTERFACE.md changes (or the
 * real IDL lands) this is the only file to edit, plus its test.
 *
 * STATUS: PROVISIONAL. Driven by `INTERFACE.md` v1 "draft-stable" as found UNTRACKED in
 * /workspace/ringside-private/private/INTERFACE.md on 9 Dec 2026 ~07:35 AWST. `grok/private-market` did not yet exist
 * on origin, so there is no committed program id, IDL or Anchor discriminators. Rows marked `provisional` below are
 * either not stated in INTERFACE.md (guessed from field names) or invented by the UI for the stub (REVEAL).
 *
 * The earlier Arcium spike layout (liqcheck: 5 ciphertexts side/collateral/size/entry/funding_snapshot, client-supplied
 * entry and funding) is SUPERSEDED and was removed: the program now sets `basis = mark - index` itself.
 * No DOM or browser globals.
 */

export const LAYOUT = {
  source: "INTERFACE.md v1 (draft-stable), untracked draft, not committed on grok/private-market",
  provisional: true,
  version: 1,
} as const;

// ---------------------------------------------------------------------------------------------------------------
// Program id, seeds, units
// ---------------------------------------------------------------------------------------------------------------
/** PLACEHOLDER. INTERFACE.md: "see private/Anchor.toml [programs.localnet] (filled when the program keypair is generated)". Override with
 *  `?program=<base58>` on the screen. Never a real program: PDAs derived from it only exist inside the stub. */
export const PROVISIONAL_PROGRAM_ID = "PRVMKTpLaceHoLder11111111111111111111111111";
// (valid base58, 32 bytes after decode is checked by the unit test)

export const SEEDS = { market: "pmarket", vault: "pvault", account: "pacct", nonceGuard: "pnonce" } as const;

/** 1e9 scaled units = 1 micro-USDC. `mark`, `basis`, `index` and the circuit's i128 balances are in scaled units. */
export const S = 1_000_000_000n;
export const BPS = 10_000n;
export const MAX_QTY_LIMIT = 1n << 44n;

export const SIDE_LONG = 0, SIDE_SHORT = 1;

/** `kind` of OpQueued / OpDone. 0..7 from INTERFACE.md. 8 is the UI's PROVISIONAL id for the reveal-to-owner op. */
export const OP_KIND = { init_book: 0, open_account: 1, deposit: 2, withdraw: 3, open: 4, close: 5, liquidate: 6, lp_withdraw: 7, reveal: 8 } as const;
export type OpKind = keyof typeof OP_KIND;
export const MARKET_MODE = ["normal", "reduce-only", "escape"] as const;

// ---------------------------------------------------------------------------------------------------------------
// Account schemas (Borsh order, after the 8-byte Anchor discriminator). Types: u8 bool u32 u64 u128 i128 pubkey b32 ct<n>
// ---------------------------------------------------------------------------------------------------------------
export type FieldType = "u8" | "bool" | "u32" | "u64" | "u128" | "i128" | "pubkey" | "b32" | `ct${number}`;
export type Schema = readonly (readonly [string, FieldType])[];

/** PrivMarket. INTERFACE.md pins `book_nonce`/`book_ct` at offset 8..8+16+128 (MPC nodes read by byte offset). Types of n_* counters
 *  and the *_slots fields are not spelled out in the doc: provisional u64. */
export const PRIV_MARKET_SCHEMA: Schema = [
  ["bookNonce", "u128"], ["bookCt", "ct4"],
  ["version", "u8"], ["authority", "pubkey"], ["id", "u32"], ["mint", "pubkey"], ["vault", "pubkey"],
  ["maxLeverage", "u64"], ["maxQty", "u64"], ["maxOiQty", "u64"], ["maintenanceBps", "u64"], ["liqFee", "u64"], ["partialLiq", "bool"],
  ["mark", "u128"], ["index", "i128"], ["markSlot", "u64"], ["maxMarkAgeSlots", "u64"],
  ["vaultFree", "u64"], ["owedTotal", "u64"], ["lpCapital", "i128"], ["feesPaid", "u64"],
  ["mode", "u8"], ["busy", "bool"], ["pendingKind", "u8"], ["pendingComp", "pubkey"], ["pendingAccount", "pubkey"], ["pendingSinceSlot", "u64"],
  ["lastCallbackSlot", "u64"], ["stallSlots", "u64"], ["escapeAfterSlots", "u64"], ["escapeWindowSlots", "u64"],
  ["escapeStartSlot", "u64"], ["escapeMark", "u128"], ["escapeIndex", "i128"], ["totalClaims", "u128"], ["vaultAtEscapeClose", "u64"],
  ["bookReady", "bool"], ["nAccounts", "u64"], ["nOpen", "u64"], ["opsDone", "u64"], ["liquidations", "u64"], ["bump", "u8"],
];
/** PrivAccount. `nonce`/`ct` (Enc<Mxe>{free,pos,collateral}) at offset 8..8+16+96. */
export const PRIV_ACCOUNT_SCHEMA: Schema = [
  ["nonce", "u128"], ["ct", "ct3"], ["ctVersion", "u8"],
  ["owner", "pubkey"], ["market", "pubkey"], ["accountId", "u64"],
  ["viewPubkey", "b32"], ["viewNonce", "u128"], ["viewCt", "ct4"],
  ["commitment", "b32"], ["commitSeq", "u64"], ["basis", "i128"], ["seq", "u64"],
  ["pendingDeposit", "u64"], ["owed", "u64"], ["claim", "u64"], ["claimed", "bool"], ["escapePaid", "bool"], ["bump", "u8"],
];
export const MXE_STATE_OFFSET = { market: { start: 8, len: 16 + 4 * 32 }, account: { start: 8, len: 16 + 3 * 32 } } as const;

/** Anchor discriminators. NOT PUBLISHED yet (no IDL): decoders accept any until set. */
export const DISCRIMINATORS: { market: readonly number[] | null; account: readonly number[] | null } = { market: null, account: null };

// ---------------------------------------------------------------------------------------------------------------
// Ciphertext payloads
// ---------------------------------------------------------------------------------------------------------------
export interface PayloadField { name: string; bits: number; signed: boolean }
/** open_position order, `Enc<Shared>` under a fresh client x25519 key: INTERFACE.md "Order ciphertext (client side)". 4 ciphertexts. */
export const ORDER_FIELDS: readonly PayloadField[] = [
  { name: "side", bits: 8, signed: false }, { name: "qty", bits: 64, signed: false },
  { name: "collateral", bits: 64, signed: false }, { name: "binding", bits: 128, signed: false },
];
/** `PrivAccount.view_ct`: Enc<Shared>{free, pos, collateral, salt} to view_pubkey. Widths: free/pos/collateral are the circuit's i128
 *  (scaled units); salt "128-bit MPC-generated". Provisional: INTERFACE.md does not give the encoding of signed values. */
export const VIEW_FIELDS: readonly PayloadField[] = [
  { name: "free", bits: 128, signed: true }, { name: "pos", bits: 128, signed: true },
  { name: "collateral", bits: 128, signed: true }, { name: "salt", bits: 128, signed: false },
];
export const ORDER_CT_COUNT = ORDER_FIELDS.length, VIEW_CT_COUNT = VIEW_FIELDS.length;

/** Domain tags (program side, sha256). INTERFACE.md "Tags". The binding preimage is `BINDING_TAG ‖ program ‖ market ‖ account ‖ owner ‖ seq_le8`. */
export const TAGS = { binding: "ringside/open/v1", commit: "ringside/commit/v1", view: "ringside/view/v1" } as const;

// ---------------------------------------------------------------------------------------------------------------
// Reveal-to-owner (PROVISIONAL, UI-invented): INTERFACE.md v1 stores an owner copy `view_ct` but defines no reveal instruction; the
// private-market lead says an MPC step will re-encrypt the stored position to the owner's key. Names below are placeholders.
// ---------------------------------------------------------------------------------------------------------------
export const REVEAL = { provisional: true, instruction: "reveal_to_owner", opKind: OP_KIND.reveal } as const;

// ---------------------------------------------------------------------------------------------------------------
// Low-anonymity threshold. The program will set it; INTERFACE.md v1 has no such field. Resolution order (see `anonymityThreshold`):
// 1) a value the program exposes on PrivMarket (not in v1), 2) screen config `?minAnon=`, 3) this default.
// ---------------------------------------------------------------------------------------------------------------
export const DEFAULT_MIN_OPEN_POSITIONS = 8; // PROVISIONAL DEFAULT, not a program value
export function anonymityThreshold(opts: { fromProgram?: number | null; fromConfig?: number | null }): { value: number; source: "program" | "config" | "provisional-default" } {
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1;
  if (ok(opts.fromProgram)) return { value: opts.fromProgram, source: "program" };
  if (ok(opts.fromConfig)) return { value: opts.fromConfig, source: "config" };
  return { value: DEFAULT_MIN_OPEN_POSITIONS, source: "provisional-default" };
}

// ---------------------------------------------------------------------------------------------------------------
// Visibility. One table drives every badge and the test that no secret is called public.
// ---------------------------------------------------------------------------------------------------------------
export type Visibility = "public" | "hidden" | "local";
export interface FieldVisibility { key: string; label: string; vis: Visibility; note: string }

export const ACCOUNT_VISIBILITY: readonly FieldVisibility[] = [
  { key: "owner", label: "Owner wallet", vis: "public", note: "PrivAccount.owner, and the signer of every operation." },
  { key: "accountId", label: "Account / position id", vis: "public", note: "PDA [pacct, market, owner, account_id]. One account holds one position." },
  { key: "amounts", label: "Deposit and withdraw amounts", vis: "public", note: "Token transfers are ordinary transactions. Your starting balance is public." },
  { key: "ops", label: "Operation type and timing", vis: "public", note: "Every open, close and deposit is visible as an event. Only the outcome ok/not-ok is published." },
  { key: "basis", label: "Entry basis", vis: "public", note: "basis = mark − funding index at open, set by the program. It follows from the public open slot, so entry price is not private." },
  { key: "commitment", label: "State commitment", vis: "public", note: "SHA3-256 over balance, position, collateral and a hidden salt. Reveals nothing, binds the hidden state." },
  { key: "side", label: "Side (long/short)", vis: "hidden", note: "Inside pos. Ciphertext for the MPC cluster. A liquidation publishes only {liquidated, full, fee_paid}." },
  { key: "size", label: "Size", vis: "hidden", note: "Inside pos. Never published, not even on liquidation." },
  { key: "collateral", label: "Collateral", vis: "hidden", note: "Ciphertext for the MPC cluster." },
  { key: "free", label: "Free balance", vis: "hidden", note: "Ciphertext, but your deposit amounts were public, so it is only private once you trade." },
  { key: "order", label: "Order contents", vis: "hidden", note: "Sent as ciphertext in the transaction. It stays on chain, so a future break of the encryption would expose it (harvest now, decrypt later)." },
  { key: "liqPrice", label: "Liquidation price", vis: "local", note: "Never on chain. Computed in your browser from your revealed position." },
  { key: "pnl", label: "Unrealised PnL", vis: "local", note: "Computed in your browser only." },
];

export const MARKET_VISIBILITY: readonly FieldVisibility[] = [
  { key: "mark", label: "Mark price and funding index", vis: "public", note: "PrivMarket.mark, index." },
  { key: "params", label: "Max leverage, max size, maintenance", vis: "public", note: "Market parameters." },
  { key: "count", label: "Open positions and accounts (counts)", vis: "public", note: "n_open, n_accounts. With few traders the count itself identifies them." },
  { key: "vault", label: "Vault and LP totals", vis: "public", note: "vault_free, owed_total, lp_capital are plaintext." },
  { key: "status", label: "Mode and pending operation", vis: "public", note: "Normal, reduce-only or escape; which account has an MPC operation in flight." },
  { key: "book", label: "Long and short open interest, liabilities", vis: "hidden", note: "book_ct: ciphertext for the MPC cluster only." },
];
