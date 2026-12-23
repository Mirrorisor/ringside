/**
 * Graduation helpers: Raydium CPMM addresses for a Ringside token and the
 * permissionless `migrate` (launch program) and `graduate_market` (perps)
 * instructions the keeper sends once a curve sells out.
 *
 * Addresses follow `ringside_launch::raydium`; NETWORK=mainnet switches the
 * Raydium program and config to mainnet.
 */
import {
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  AccountRole,
  type Address,
  type Instruction,
} from "@solana/kit";
import { createHash } from "node:crypto";
import { networkFromEnv, programIdsFromEnv } from "./programids.js";

export const NETWORK = networkFromEnv();
const MAINNET = NETWORK === "mainnet";
const IDS = programIdsFromEnv();

export const LAUNCH_PROGRAM = address(IDS.launch);
export const PERPS_PROGRAM = address(IDS.perps);
export const CPMM_PROGRAM = address(MAINNET ? "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C" : "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb");
export const AMM_CONFIG = address(MAINNET ? "D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2" : "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy");
export const CREATE_POOL_FEE = address(MAINNET ? "DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8" : "3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy");
export const WSOL_MINT = address("So11111111111111111111111111111111111111112");
export const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
export const RENT_SYSVAR = address("SysvarRent111111111111111111111111111111111");

const enc = new TextEncoder();
const bytes = (a: Address) => new Uint8Array(getAddressEncoder().encode(a));
const pda = async (program: Address, seeds: Uint8Array[]) => (await getProgramDerivedAddress({ programAddress: program, seeds }))[0];
export const ixDisc = (name: string) => new Uint8Array(createHash("sha256").update(`global:${name}`).digest().subarray(0, 8));

/** Raydium orders the two mints by their bytes, like Pubkey's Ord in Rust. */
export function orderMints(a: Address, b: Address): [Address, Address] {
  const x = bytes(a), y = bytes(b);
  for (let i = 0; i < 32; i++) if (x[i] !== y[i]) return x[i] < y[i] ? [a, b] : [b, a];
  return [a, b];
}

export async function ata(owner: Address, mint: Address) {
  return pda(ATA_PROGRAM, [bytes(owner), bytes(TOKEN_PROGRAM), bytes(mint)]);
}

export interface PoolAccounts {
  pool: Address;
  observation: Address;
  authority: Address;
  lpMint: Address;
  tokenVault: Address;
  solVault: Address;
  token0: Address;
  token1: Address;
}

/**
 * Where `migrate` creates a token's Raydium pool: a PDA of the launch program (seeds `raydium_pool`, mint),
 * not Raydium's canonical pool address, which anyone could create first. Mirrors `launch_pool_address`.
 */
export const launchPoolAddress = (mint: Address) => pda(LAUNCH_PROGRAM, [enc.encode("raydium_pool"), bytes(mint)]);

/**
 * Raydium's canonical pool address for the mint. Only tokens that graduated before `launchPoolAddress`
 * existed live there (their markets have no stored pool); never use it for a new graduation.
 */
export async function canonicalPoolAddress(mint: Address): Promise<Address> {
  const [token0, token1] = orderMints(mint, WSOL_MINT);
  return pda(CPMM_PROGRAM, [enc.encode("pool"), bytes(AMM_CONFIG), bytes(token0), bytes(token1)]);
}

/**
 * The pool a market prices from: its stored key (`Market.pool`), or Raydium's canonical pool when none is stored
 * (a market that graduated before the field existed). `stored` is `Market.pool`, null when unset or not yet resized.
 */
export const marketPoolAddress = async (mint: Address, stored: Address | null): Promise<Address> => stored ?? canonicalPoolAddress(mint);

/** Every account of a token's pool. `pool` defaults to the launch program's pool PDA. */
export async function poolAccounts(mint: Address, poolAddress?: Address): Promise<PoolAccounts> {
  const [token0, token1] = orderMints(mint, WSOL_MINT);
  const pool = poolAddress ?? (await launchPoolAddress(mint));
  const vault = (m: Address) => pda(CPMM_PROGRAM, [enc.encode("pool_vault"), bytes(pool), bytes(m)]);
  return {
    pool,
    observation: await pda(CPMM_PROGRAM, [enc.encode("observation"), bytes(pool)]),
    authority: await pda(CPMM_PROGRAM, [enc.encode("vault_and_lp_mint_auth_seed")]),
    lpMint: await pda(CPMM_PROGRAM, [enc.encode("pool_lp_mint"), bytes(pool)]),
    tokenVault: await vault(mint),
    solVault: await vault(WSOL_MINT),
    token0,
    token1,
  };
}

/** The four accounts perps reads a graduated market's price from, in program order. */
export async function priceAccounts(mint: Address, pool?: Address) {
  const p = await poolAccounts(mint, pool);
  return [p.pool, p.observation, p.tokenVault, p.solVault].map((a) => ({ address: a, role: AccountRole.READONLY }));
}

const ro = (a: Address) => ({ address: a, role: AccountRole.READONLY });
const w = (a: Address) => ({ address: a, role: AccountRole.WRITABLE });

export async function migrateIx(payer: Address, mint: Address, feeRecipient: Address): Promise<Instruction> {
  const global = await pda(LAUNCH_PROGRAM, [enc.encode("global")]);
  const curve = await pda(LAUNCH_PROGRAM, [enc.encode("curve"), bytes(mint)]);
  const poolCreator = await pda(LAUNCH_PROGRAM, [enc.encode("pool_creator"), bytes(mint)]);
  const p = await poolAccounts(mint);
  const vault = (m: Address) => (m === mint ? p.tokenVault : p.solVault);
  return {
    programAddress: LAUNCH_PROGRAM,
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      ro(global), w(curve), w(mint), ro(WSOL_MINT), w(await ata(curve, mint)), w(feeRecipient), w(poolCreator),
      w(await ata(poolCreator, mint)), w(await ata(poolCreator, WSOL_MINT)),
      ro(CPMM_PROGRAM), ro(AMM_CONFIG), ro(p.authority), w(p.pool) /* the program signs for it */, w(p.lpMint), w(await ata(poolCreator, p.lpMint)),
      w(vault(p.token0)), w(vault(p.token1)), w(CREATE_POOL_FEE), w(p.observation),
      ro(TOKEN_PROGRAM), ro(ATA_PROGRAM), ro(SYSTEM_PROGRAM), ro(RENT_SYSVAR),
    ],
    data: ixDisc("migrate"),
  };
}

export const registryAddress = () => pda(PERPS_PROGRAM, [enc.encode("registry")]);
const retiredAddress = (market: Address) => pda(PERPS_PROGRAM, [enc.encode("retired"), bytes(market)]);

/**
 * `legacyPool`: the curve migrated before the launch program's own pool PDA existed, so its pool is Raydium's
 * canonical one. perps then also wants the (empty) launch pool address as a fifth pool account, to confirm it.
 */
export async function graduateMarketIx(market: Address, curve: Address, mint: Address, legacyPool = false): Promise<Instruction> {
  const tail = legacyPool
    ? [...(await priceAccounts(mint, await canonicalPoolAddress(mint))), ro(await launchPoolAddress(mint))]
    : await priceAccounts(mint);
  return {
    programAddress: PERPS_PROGRAM,
    accounts: [w(market), ro(curve), w(await registryAddress()), ro(await retiredAddress(market)), ...tail],
    data: ixDisc("graduate_market"),
  };
}

/** Frees the Tier 0 slot of a launch whose curve hasn't traded for ~7 days (the program checks). */
export async function retireMarketIx(payer: Address, market: Address, curve: Address): Promise<Instruction> {
  return {
    programAddress: PERPS_PROGRAM,
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      w(market), ro(curve), w(await registryAddress()), w(await retiredAddress(market)), ro(SYSTEM_PROGRAM),
    ],
    data: ixDisc("retire_market"),
  };
}

// --- Curve decoding -----------------------------------------------------------

export interface CurveState {
  key: Address; mint: Address; complete: boolean; migrated: boolean; virtualSol: bigint; virtualTokens: bigint; realSol: bigint;
  /** Unix seconds the curve was created (the forfeit clock starts here). */
  createdTs: bigint;
  /** The locked 80% of creator fees (lamports). 0 for an account too short to hold it. */
  creatorFeesLocked: bigint;
  /** Opening window state: 0 none, 1 window open, 2 crossed. 0 for an account too short to hold it. */
  openingStatus: number;
  /** Slot the opening window closes (0 when there is none). */
  windowEndSlot: bigint;
  /** Slot of the cross (0 before it and with no window). */
  openedSlot: bigint;
}

/**
 * Mirrors CREATOR_FEE_FORFEIT_SECONDS in programs/ringside_launch/src/lib.rs (30 days). After this long,
 * a curve that has not graduated lets anyone forfeit its locked creator fees. Keep the two in step.
 */
export const CREATOR_FEE_FORFEIT_SECONDS = 30n * 24n * 3600n;

/**
 * Curve: disc | mint | creator | name | symbol | uri (borsh strings) | virtual_sol | virtual_tokens | real_sol | real_tokens |
 * fees_owed | dev_locked | dev_unlock_ts | complete | migrated | created_slot | created_ts | price_cumulative u128 |
 * last_price u128 | last_slot | observations 32 x (u64 + u128) | obs_index | obs_count | bump | creator_fees_locked |
 * window_end_slot | batch_cap_tokens | batch_gross_lamports | batch_depositors | batch_tokens_out | batch_spent_lamports |
 * opened_slot | dev_deposit_lamports | opening_status u8.
 */
export function decodeCurve(key: Address, d: Uint8Array): CurveState {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const mint = addressAt(d, 8);
  let o = 8 + 64;
  for (let i = 0; i < 3; i++) o += 4 + v.getUint32(o, true);
  const virtualSol = v.getBigUint64(o, true), virtualTokens = v.getBigUint64(o + 8, true), realSol = v.getBigUint64(o + 16, true);
  o += 8 * 7;
  const createdTs = v.getBigInt64(o + 2 + 8, true);
  // complete, migrated, created_slot, created_ts, price_cumulative, last_price, last_slot, observations, obs_index, obs_count, bump
  const lockedAt = o + 2 + 8 + 8 + 16 + 16 + 8 + 32 * 24 + 3;
  // An account too short to hold the field (not yet resized) reads as 0.
  const creatorFeesLocked = lockedAt + 8 <= d.byteLength ? v.getBigUint64(lockedAt, true) : 0n;
  // The opening-window fields follow; an account from before them reads as "no window".
  const windowAt = lockedAt + 8, statusAt = windowAt + 8 * 8;
  const hasOpening = statusAt + 1 <= d.byteLength;
  const windowEndSlot = hasOpening ? v.getBigUint64(windowAt, true) : 0n;
  const openingStatus = hasOpening ? d[statusAt] : 0;
  const openedSlot = hasOpening ? v.getBigUint64(windowAt + 8 * 6, true) : 0n;
  return { key, mint, virtualSol, virtualTokens, realSol, complete: d[o] !== 0, migrated: d[o + 1] !== 0, createdTs, creatorFeesLocked, openingStatus, windowEndSlot, openedSlot };
}

/** Global: disc | authority | fee_recipient | … */
export const decodeFeeRecipient = (d: Uint8Array) => addressAt(d, 8 + 32);

function addressAt(d: Uint8Array, o: number): Address {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const b = d.subarray(o, o + 32);
  let n = BigInt("0x" + Buffer.from(b).toString("hex"));
  let s = "";
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const byte of b) { if (byte === 0) s = "1" + s; else break; }
  return address(s);
}
