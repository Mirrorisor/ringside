// Checks the keeper's decoders and discriminators against bytes serialized by the Rust program.
import { readFileSync } from "node:fs";
import { decodeMarket, decodePosition, decodeOrder } from "../dist/keeper.js";
import { decodeCurve } from "../dist/graduation.js";
import { createHash } from "node:crypto";
import { getAddressDecoder } from "@solana/kit";
const fx = Object.fromEntries(readFileSync(process.argv[2], "utf8").trim().split("\n").map((l) => l.split(" ")));
const bytes = (h) => new Uint8Array(Buffer.from(h, "hex"));
const disc = (n) => createHash("sha256").update(`account:${n}`).digest().subarray(0, 8).toString("hex");
const eq = (a, b, m) => { if (a !== b) { console.error("FAIL", m, a, b); process.exitCode = 1; } };
eq(fx.MARKET.slice(0, 16), disc("Market"), "market disc");
eq(fx.POSITION.slice(0, 16), disc("Position"), "position disc");
eq(fx.ORDER.slice(0, 16), disc("OrderRequest"), "order disc");
const m = decodeMarket("m", bytes(fx.MARKET));
eq(m.creatorFeesLocked, 20n, "market creator_fees_locked");
eq(m.pool, getAddressDecoder().decode(new Uint8Array(32).fill(21)), "market pool");
eq(m.hasOi, true, "hasOi (fixture oi_long/oi_short are non-zero)"); eq(m.tier, 1, "tier"); eq(m.reduceOnly, true, "reduceOnly"); eq(m.adlMode, true, "adl"); eq(m.bandAnchorQ64, 15n << 64n, "anchor");
if (fx.VAULT) { // the keeper reads the checkpoint fields at fixed offsets
  const vb = Buffer.from(bytes(fx.VAULT));
  eq(vb.length, 222, "vault length"); eq(vb.readBigUInt64LE(214), 20n, "lp_needed_epoch"); eq(vb.readBigUInt64LE(178), 15n, "checkpoint_epoch_slot"); eq(vb.readBigUInt64LE(190), 17n, "upnl_checked_slot");
  eq(vb.readBigUInt64LE(128), 7n, "protocol_fees"); eq(vb.readBigInt64LE(144), 9n, "sol_usd_ts");
}
const p = decodePosition("p", bytes(fx.POSITION));
eq(p.side, 1, "side"); eq(p.collateral, 6n, "col"); eq(p.sizeUsd, 7n, "size"); eq(p.entryQ64, (8n << 64n) + 3n, "entry");
const o = decodeOrder("o", bytes(fx.ORDER));
eq(o.kind, 1, "kind"); eq(o.requestSlot, 12345n, "slot"); eq(o.rentPayer, "YMN9Qj5jPNp7j14VPcML1B6xGgcPWVZUGLFU3Mnyfaf", "rentPayer");
eq(o.opening, true, "order opening"); eq(decodeOrder("o", bytes(fx.ORDER).subarray(0, bytes(fx.ORDER).length - 1)).opening, false, "an order from before the opening flag");
if (fx.CURVE) {
  const c = decodeCurve("c", bytes(fx.CURVE));
  eq(c.migrated, true, "curve migrated"); eq(c.complete, false, "curve complete"); eq(c.createdTs, 1700000000n, "curve created_ts");
  eq(c.creatorFeesLocked, 424242n, "curve creator_fees_locked");
  eq(c.openingStatus, 1, "curve opening_status"); eq(c.windowEndSlot, 4242n, "curve window_end_slot");
  // An account from before the opening fields keeps creator_fees_locked and reads as no window.
  const preOpening = decodeCurve("c", bytes(fx.CURVE).subarray(0, bytes(fx.CURVE).length - 65 - 8 * 32)); // window_end_slot .. dev_deposit_lamports (8 x u64), opening_status, batch_step_lamports
  eq(preOpening.creatorFeesLocked, 424242n, "pre-opening curve"); eq(preOpening.openingStatus, 0, "pre-opening status");
  // An account too short to hold creator_fees_locked (not resized) reads as 0.
  eq(decodeCurve("c", bytes(fx.CURVE).subarray(0, bytes(fx.CURVE).length - 65 - 8 * 32 - 8)).creatorFeesLocked, 0n, "short curve");
  eq(decodeMarket("m", bytes(fx.MARKET).subarray(0, 220)).creatorFeesLocked, 0n, "short market");
  eq(decodeMarket("m", bytes(fx.MARKET).subarray(0, 228)).pool, null, "market from before the pool field has none");
}
console.log(process.exitCode ? "layout mismatch" : "keeper decoders match the Rust layout");
