/**
 * Pool decoders for the three venues added after PumpSwap and Raydium CP-Swap: Raydium AMM v4, Meteora DAMM v2 and Meteora DLMM. Pure functions on
 * account bytes (no I/O); the caller (external.ts) checks that the account is OWNED by the venue's program before it believes any of this.
 * Layouts and program ids come from the venues' own npm packages, read from the published tarballs (never a runtime dependency):
 *
 *   Raydium AMM v4   @raydium-io/raydium-sdk-v2 0.2.87-alpha, src/common/programId.ts (AMM_V4 = 675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8) and
 *                    src/raydium/liquidity/layout.ts `liquidityStateV4Layout` (752 bytes, no discriminator, every field u64 / u128 / 32-byte key):
 *                      status @0 | nonce @8 | ... | baseDecimal @32 | quoteDecimal @40 | ... | baseNeedTakePnl @192 | quoteNeedTakePnl @200 | ... |
 *                      baseVault @336 | quoteVault @368 | baseMint @400 | quoteMint @432 | lpMint @464 | openOrders @496 | marketId @528 | ...
 *                    "base" is the pool's coin and "quote" its pc. Reserves are as the SDK computes them (src/raydium/liquidity/liquidity.ts
 *                    `getRpcPoolInfos`): baseReserve = baseVault balance - baseNeedTakePnl, quoteReserve = quoteVault balance - quoteNeedTakePnl.
 *                    The SDK has no swap-enabled helper. The status values are the AMM program's `AmmStatus` (raydium-amm state.rs, NOT checked against
 *                    a package here): 0 Uninitialized, 1 Initialized, 2 Disabled, 3 WithdrawOnly, 4 LiquidityOnly, 5 OrderBookOnly, 6 SwapOnly,
 *                    7 WaitingTrade; the program allows swaps in 1, 6 and 7 only, so any other status is refused as swap_disabled.
 *
 *   Meteora DAMM v2  @meteora-ag/cp-amm-sdk 1.5.1, `CpAmmIdl` (program cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG, account "Pool", discriminator
 *                    [241,154,109,4,17,177,109,188] (the SAME 8 bytes as PumpSwap's Pool: only the owner tells them apart), bytemuck repr(C), 1112 bytes).
 *                    Offsets computed from the IDL with repr(C) alignment (they match the SDK's POOL_TOKEN_A_MINT_OFFSET 168 / POOL_TOKEN_B_MINT_OFFSET 200):
 *                      token_a_mint @168 | token_b_mint @200 | token_a_vault @232 | token_b_vault @264 | protocol_a_fee u64 @392 | protocol_b_fee u64 @400 |
 *                      sqrt_min_price u128 @424 | sqrt_max_price @440 | sqrt_price u128 @456 | activation_point u64 @472 | activation_type @480 |
 *                      pool_status @481 (0 enabled, 1 disabled) | collect_fee_mode @484 (0 both, 1 only B, 2 compounding) | token_a_amount u64 @680 |
 *                      token_b_amount u64 @688 | layout_version @696.
 *                    Price as the SDK: `getPriceFromSqrtPrice` = sqrt_price^2 / 2^128 (token B per token A, raw units; sqrt_price is Q64.64). A
 *                    COMPOUNDING pool (collect_fee_mode 2) has no price range: the SDK's `getSqrtPriceFromAmountsForCompoundingLiquidity` derives the
 *                    price from the tracked amounts, tokenB / tokenA (pool.token_a_amount / token_b_amount, valid when layout_version is 1).
 *                    Swaps are enabled when pool_status is 0 (`isSwapEnabled`; its second condition, activation_point reached, is not checked here).
 *
 *   Meteora DLMM     @meteora-ag/dlmm 1.9.14, IDL (`IDL`, `LBCLMM_PROGRAM_IDS["mainnet-beta"]` = LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo), account "LbPair",
 *                    discriminator [33,11,49,98,181,101,177,13], bytemuck repr(C), 904 bytes. Offsets computed from the IDL:
 *                      active_id i32 @76 | bin_step u16 @80 | status @82 (PairStatus: 0 Enabled, 1 Disabled) | token_x_mint @88 | token_y_mint @120 |
 *                      reserve_x @152 | reserve_y @184 | protocol_fee.amount_x u64 @216 | protocol_fee.amount_y u64 @224.
 *                    Price as the SDK's `getPriceOfBinByBinId(binId, binStep)` = (1 + binStep / BASIS_POINT_MAX (10000)) ^ binId: raw token Y per raw
 *                    token X (the SDK's `fromPricePerLamport` then scales by the decimals; our engine prices raw units so the decimals cancel).
 *                    Liquidity is the SOL-side reserve vault balance less the protocol fee held in it.
 */
import { PoolReject, WSOL, hasDisc, keyAt, dv, u128At, type DecodedPool } from "./poolbase.js";

export const RAYDIUM_AMM_V4_PROGRAM = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
export const METEORA_DAMM_V2_PROGRAM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
export const METEORA_DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
export const DAMM_V2_POOL_DISC = new Uint8Array([241, 154, 109, 4, 17, 177, 109, 188]);
export const DLMM_LBPAIR_DISC = new Uint8Array([33, 11, 49, 98, 181, 101, 177, 13]);

export const AMM_V4_SIZE = 752, DAMM_V2_SIZE = 1112, DLMM_SIZE = 904;

/** Raydium AMM v4 statuses in which the program allows swaps (AmmStatus::swap_permission). */
const AMM_V4_SWAP_STATUSES = new Set([1n, 6n, 7n]);

/** Decodes a Raydium AMM v4 pool and orients it so the wrapped-SOL side is the quote. */
export function decodeRaydiumAmmV4Pool(d: Uint8Array): DecodedPool {
  if (d.length !== AMM_V4_SIZE) throw new PoolReject("bad_pool_data", "not a Raydium AMM v4 pool account");
  const v = dv(d);
  const status = v.getBigUint64(0, true);
  if (status === 0n || status > 7n) throw new PoolReject("bad_pool_data", "implausible AMM status");
  const baseDec = v.getBigUint64(32, true), quoteDec = v.getBigUint64(40, true);
  if (baseDec > 18n || quoteDec > 18n) throw new PoolReject("bad_pool_data", "implausible decimals");
  const baseVault = keyAt(d, 336, "baseVault"), quoteVault = keyAt(d, 368, "quoteVault"), baseMint = keyAt(d, 400, "baseMint"), quoteMint = keyAt(d, 432, "quoteMint");
  if (!AMM_V4_SWAP_STATUSES.has(status)) throw new PoolReject("swap_disabled", `pool status ${status} does not allow swaps`);
  const basePnl = v.getBigUint64(192, true), quotePnl = v.getBigUint64(200, true);
  const bd = Number(baseDec), qd = Number(quoteDec);
  if (quoteMint === WSOL && baseMint !== WSOL) return { venue: "raydium-amm", baseMint, quoteMint, baseVault, quoteVault, baseDecimals: bd, quoteDecimals: qd, baseFees: basePnl, quoteFees: quotePnl, quotePriceAdjust: 0n };
  if (baseMint === WSOL && quoteMint !== WSOL) return { venue: "raydium-amm", baseMint: quoteMint, quoteMint: baseMint, baseVault: quoteVault, quoteVault: baseVault, baseDecimals: qd, quoteDecimals: bd, baseFees: quotePnl, quoteFees: basePnl, quotePriceAdjust: 0n };
  throw new PoolReject("quote_not_sol", "neither side of the pool is wrapped SOL");
}

/** `num / den` as Q64, rounded down; null when either is zero or the result is out of range. */
const ratioQ64 = (num: bigint, den: bigint): bigint | null => { if (num <= 0n || den <= 0n) return null; const q = (num << 64n) / den; return q > 0n && q < 1n << 120n ? q : null; };

/** Decodes a Meteora DAMM v2 pool, oriented so the wrapped-SOL side is the quote, with its own price in `spotQ64`. */
export function decodeDammV2Pool(d: Uint8Array): DecodedPool {
  if (d.length !== DAMM_V2_SIZE || !hasDisc(d, DAMM_V2_POOL_DISC)) throw new PoolReject("bad_pool_data", "not a Meteora DAMM v2 pool account");
  const aMint = keyAt(d, 168, "token_a_mint"), bMint = keyAt(d, 200, "token_b_mint"), aVault = keyAt(d, 232, "token_a_vault"), bVault = keyAt(d, 264, "token_b_vault");
  if (d[481] !== 0) throw new PoolReject("swap_disabled", "pool_status disables the pool");
  const v = dv(d), protA = v.getBigUint64(392, true), protB = v.getBigUint64(400, true), mode = d[484];
  if (mode > 2) throw new PoolReject("bad_pool_data", "unknown collect_fee_mode");
  // price: B raw per A raw as Q64
  let pBperA: bigint | null;
  if (mode === 2) { // compounding: constant product on the pool's tracked amounts (SDK getSqrtPriceFromAmountsForCompoundingLiquidity)
    if (d[696] < 1) throw new PoolReject("bad_pool_data", "compounding pool without tracked reserves (layout_version 0)");
    pBperA = ratioQ64(v.getBigUint64(688, true), v.getBigUint64(680, true));
  } else { // concentrated: sqrt_price is Q64.64; price = sqrt^2 / 2^128, as Q64 = sqrt^2 >> 64 (SDK getPriceFromSqrtPrice)
    const sqrt = u128At(d, 456);
    if (sqrt === 0n) throw new PoolReject("empty_pool", "sqrt_price is zero");
    const q = (sqrt * sqrt) >> 64n;
    pBperA = q > 0n && q < 1n << 120n ? q : null;
  }
  if (pBperA === null) throw new PoolReject("empty_pool", "the pool has no usable price");
  if (bMint === WSOL && aMint !== WSOL) return { venue: "meteora-damm2", baseMint: aMint, quoteMint: bMint, baseVault: aVault, quoteVault: bVault, baseDecimals: null, quoteDecimals: null, baseFees: protA, quoteFees: protB, quotePriceAdjust: 0n, spotQ64: pBperA };
  if (aMint === WSOL && bMint !== WSOL) { // lamports per token = A per B = 1 / (B per A)
    const inv = (1n << 128n) / pBperA;
    if (inv <= 0n || inv >= 1n << 120n) throw new PoolReject("empty_pool", "the pool has no usable price");
    return { venue: "meteora-damm2", baseMint: bMint, quoteMint: aMint, baseVault: bVault, quoteVault: aVault, baseDecimals: null, quoteDecimals: null, baseFees: protB, quoteFees: protA, quotePriceAdjust: 0n, spotQ64: inv };
  }
  throw new PoolReject("quote_not_sol", "neither side of the pool is wrapped SOL");
}

/** Q128 fixed-point `(1 + binStep / 10000) ^ binId` for |binId| <= 443636 (the DLMM's bin id range), by squaring with 128 fractional bits. */
export function dlmmPriceQ128(binId: number, binStep: number): bigint {
  const one = 1n << 128n;
  let base = ((10_000n + BigInt(binStep)) << 128n) / 10_000n, e = Math.abs(binId), r = one;
  while (e > 0) { if (e & 1) r = (r * base) >> 128n; e = Math.floor(e / 2); if (e > 0) base = (base * base) >> 128n; }
  return binId >= 0 ? r : (one << 128n) / r;
}
/** Raw token Y per raw token X of the active bin, as Q64 (null when out of range). */
export function dlmmPriceQ64(activeId: number, binStep: number): bigint | null {
  const q = dlmmPriceQ128(activeId, binStep) >> 64n;
  return q > 0n && q < 1n << 120n ? q : null;
}

/** Decodes a Meteora DLMM pair (LbPair), oriented so the wrapped-SOL side is the quote, with the active bin's price in `spotQ64`. */
export function decodeDlmmPool(d: Uint8Array): DecodedPool {
  if (d.length !== DLMM_SIZE || !hasDisc(d, DLMM_LBPAIR_DISC)) throw new PoolReject("bad_pool_data", "not a Meteora DLMM pair account");
  const v = dv(d), activeId = v.getInt32(76, true), binStep = v.getUint16(80, true);
  if (binStep < 1 || binStep > 10_000 || Math.abs(activeId) > 443_636) throw new PoolReject("bad_pool_data", "implausible bin step or active bin");
  const xMint = keyAt(d, 88, "token_x_mint"), yMint = keyAt(d, 120, "token_y_mint"), xVault = keyAt(d, 152, "reserve_x"), yVault = keyAt(d, 184, "reserve_y");
  if (d[82] !== 0) throw new PoolReject("swap_disabled", "pair status is disabled");
  const protX = v.getBigUint64(216, true), protY = v.getBigUint64(224, true);
  if (yMint === WSOL && xMint !== WSOL) {
    const p = dlmmPriceQ64(activeId, binStep);
    if (p === null) throw new PoolReject("empty_pool", "the pair has no usable price");
    return { venue: "meteora-dlmm", baseMint: xMint, quoteMint: yMint, baseVault: xVault, quoteVault: yVault, baseDecimals: null, quoteDecimals: null, baseFees: protX, quoteFees: protY, quotePriceAdjust: 0n, spotQ64: p };
  }
  if (xMint === WSOL && yMint !== WSOL) { // SOL is X: lamports per token = X per Y = (1 + step)^-activeId
    const p = dlmmPriceQ64(-activeId, binStep);
    if (p === null) throw new PoolReject("empty_pool", "the pair has no usable price");
    return { venue: "meteora-dlmm", baseMint: yMint, quoteMint: xMint, baseVault: yVault, quoteVault: xVault, baseDecimals: null, quoteDecimals: null, baseFees: protY, quoteFees: protX, quotePriceAdjust: 0n, spotQ64: p };
  }
  throw new PoolReject("quote_not_sol", "neither side of the pair is wrapped SOL");
}
