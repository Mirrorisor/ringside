/**
 * Typed client for the private perps market.
 *
 * STATUS: the private-market program (branch grok/private-market) does not exist on origin yet. Until it does,
 * this targets the account/instruction layout of the Arcium spike (`liqcheck`, program id below, localnet only)
 * and ships an in-memory `StubPrivateMarketClient` for the screen. Everything marked STUB is a stand-in.
 * Decoders and arg builders follow the spike IDL byte for byte and are unit tested.
 */
import { PublicKey } from "@solana/web3.js";
import { POSITION_CT_COUNT, type PositionPlaintext } from "./fields.js";
import { checkShape, randomBytes, leToBigInt, type EncryptedOrder } from "./cipher.js";

/** Spike program id (liqcheck, declare_id!). LOCALNET ONLY. Replace with the private-market program id. */
export const SPIKE_PROGRAM_ID = "6XsT4Sja4FEJS9REZykmzytxX8Y1ivogHcbjEZ1RGL5e";
export const SEED_MARKET = "market", SEED_POSITION = "position";
/** Anchor discriminators from the spike IDL (target/idl/liqcheck.json). */
export const DISC = {
  EncPosition: [116, 58, 217, 31, 124, 0, 132, 45],
  Market: [219, 190, 213, 55, 0, 227, 198, 154],
} as const;

export type PositionState = "opening" | "open" | "rejected" | "liquidated";
const STATES: PositionState[] = ["opening", "open", "rejected", "liquidated"];

export interface PrivateMarketView {
  address: string; authority: string; id: number;
  maintenanceBps: bigint; maxLeverage: bigint; stallSlots: bigint;
  markQ64: bigint; fundingIndex: bigint; markSlot: bigint; reduceOnly: boolean;
  openPositions: number; pending: number; checksDone: bigint; liquidations: bigint; lastCallbackSlot: bigint;
}
/** An EncPosition as anyone sees it on chain: public fields plus opaque MXE ciphertext. */
export interface EncPositionView {
  address: string; owner: string; market: string; id: bigint; state: PositionState;
  /** Enc<Mxe> state: only the MPC cluster can decrypt it, not the owner. */
  mxeNonce: bigint; mxeCiphertexts: number[][];
  pendingSinceSlot: bigint; pendingOffset: bigint;
}
/** The owner's own Enc<Shared> order (the open instruction's input). On a real chain it is read back from the
 *  open transaction's instruction data; the stub keeps it in memory. */
export interface SubmittedOrder { positionId: bigint; signature: string; marketId: number; order: EncryptedOrder; submittedAt: number }

export interface PrivateMarketClient {
  readonly mode: "stub" | "spike-localnet" | "private-market";
  readonly cluster: "localnet" | "devnet";
  readonly programId: string;
  mxePublicKey(): Promise<Uint8Array>;
  market(id: number): Promise<PrivateMarketView>;
  positionsOf(owner: string): Promise<EncPositionView[]>;
  submittedOrders(owner: string): Promise<SubmittedOrder[]>;
  openPosition(args: { owner: string; marketId: number; order: EncryptedOrder }): Promise<{ positionId: bigint; signature: string }>;
}

// ------------------------------------------------------------------ PDAs and decoders (spike layout)
const u32le = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const u64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };
const enc = (s: string) => new TextEncoder().encode(s);

export function marketPda(id: number, programId = SPIKE_PROGRAM_ID): PublicKey {
  return PublicKey.findProgramAddressSync([enc(SEED_MARKET), u32le(id)], new PublicKey(programId))[0];
}
export function positionPda(market: PublicKey, id: bigint, programId = SPIKE_PROGRAM_ID): PublicKey {
  return PublicKey.findProgramAddressSync([enc(SEED_POSITION), market.toBytes(), u64le(id)], new PublicKey(programId))[0];
}

class Reader {
  o = 8;
  constructor(private b: Uint8Array, disc: readonly number[], what: string) {
    if (b.length < 8 || disc.some((x, i) => b[i] !== x)) throw new Error(`not a ${what} account`);
  }
  private dv() { return new DataView(this.b.buffer, this.b.byteOffset, this.b.byteLength); }
  bytes(n: number) { if (this.o + n > this.b.length) throw new Error("account data too short"); const s = this.b.slice(this.o, this.o + n); this.o += n; return s; }
  u8() { return this.bytes(1)[0]; }
  bool() { return this.u8() !== 0; }
  u32() { const v = this.dv().getUint32(this.o, true); this.bytes(4); return v; }
  u64() { const v = this.dv().getBigUint64(this.o, true); this.bytes(8); return v; }
  u128() { return leToBigInt(this.bytes(16)); }
  i128() { const v = this.u128(); return v >= 1n << 127n ? v - (1n << 128n) : v; }
  key() { return new PublicKey(this.bytes(32)).toBase58(); }
}

export function decodeEncPosition(address: string, data: Uint8Array): EncPositionView {
  const r = new Reader(data, DISC.EncPosition, "EncPosition");
  const mxeNonce = r.u128();
  const mxeCiphertexts = Array.from({ length: POSITION_CT_COUNT }, () => Array.from(r.bytes(32)));
  const owner = r.key(), market = r.key(), id = r.u64(), st = r.u8();
  const pendingSinceSlot = r.u64(), pendingOffset = r.u64();
  return { address, owner, market, id, state: STATES[st] ?? "rejected", mxeNonce, mxeCiphertexts, pendingSinceSlot, pendingOffset };
}

export function decodeMarket(address: string, data: Uint8Array): PrivateMarketView {
  const r = new Reader(data, DISC.Market, "Market");
  return {
    address, authority: r.key(), id: r.u32(), maintenanceBps: r.u64(), maxLeverage: r.u64(), stallSlots: r.u64(),
    markQ64: r.u128(), fundingIndex: r.i128(), markSlot: r.u64(), reduceOnly: r.bool(), openPositions: r.u32(), pending: r.u32(),
    checksDone: r.u64(), liquidations: r.u64(), lastCallbackSlot: r.u64(),
  };
}

/** Args of the spike's `open_position(computation_offset u64, pos_id u64, ciphertexts [[u8;32];5], pubkey [u8;32], nonce u128)`.
 *  The Arcium account set (mempool, executing pool, computation, comp def, cluster, sign PDA) is NOT built here:
 *  it depends on the private-market program's final accounts. TODO when the program lands. */
export function openPositionArgs(order: EncryptedOrder, posId: bigint, computationOffset = leToBigInt(randomBytes(8))) {
  checkShape(order);
  return { computationOffset, posId, ciphertexts: order.ciphertexts.map((c) => [...c]), pubkey: Array.from(order.clientPubkey), nonce: order.nonceU128 };
}

// ------------------------------------------------------------------ STUB client (in memory, no chain)
export interface StubOptions {
  /** STUB MXE: x25519 keypair the in-memory "cluster" holds; with the real cipher this is a genuine x25519 key. */
  mxe: { publicKey: Uint8Array; decrypt: (o: EncryptedOrder) => PositionPlaintext };
  /** Simulated MPC latency before the open callback, ms. */
  callbackMs?: number;
  now?: () => number;
}

/** STUB. Emulates the spike program + MPC cluster: open_position queues, the "circuit" checks initial margin
 *  exactly like `open_position` in encrypted-ixs, and the callback sets the state. No transaction is built. */
export class StubPrivateMarketClient implements PrivateMarketClient {
  readonly mode = "stub" as const;
  readonly cluster = "localnet" as const;
  readonly programId = SPIKE_PROGRAM_ID;
  private markets = new Map<number, PrivateMarketView>();
  private positions: EncPositionView[] = [];
  private orders: (SubmittedOrder & { owner: string })[] = [];
  private nextId = 1n;
  private slot = 1000n;
  constructor(private opts: StubOptions) {
    const Q64 = 1n << 64n;
    this.addMarket({ id: 1, maintenanceBps: 800n, maxLeverage: 5n, markQ64: Q64 * 3n / 2000n, fundingIndex: 2_000_000_000n });
  }
  addMarket(p: { id: number; maintenanceBps: bigint; maxLeverage: bigint; markQ64: bigint; fundingIndex: bigint }) {
    this.markets.set(p.id, {
      address: marketPda(p.id).toBase58(), authority: "11111111111111111111111111111111", id: p.id,
      maintenanceBps: p.maintenanceBps, maxLeverage: p.maxLeverage, stallSlots: 150n, markQ64: p.markQ64, fundingIndex: p.fundingIndex,
      markSlot: this.slot, reduceOnly: false, openPositions: 3, pending: 0, checksDone: 0n, liquidations: 0n, lastCallbackSlot: 0n,
    });
  }
  setMark(id: number, markQ64: bigint) { const m = this.markets.get(id); if (m) { m.markQ64 = markQ64; m.markSlot = ++this.slot; } }
  async mxePublicKey() { return this.opts.mxe.publicKey; }
  async market(id: number) { const m = this.markets.get(id); if (!m) throw new Error(`no private market ${id}`); return { ...m }; }
  async positionsOf(owner: string) { return this.positions.filter((p) => p.owner === owner).map((p) => ({ ...p })); }
  async submittedOrders(owner: string) { return this.orders.filter((o) => o.owner === owner).map(({ owner: _o, ...rest }) => rest); }
  async openPosition({ owner, marketId, order }: { owner: string; marketId: number; order: EncryptedOrder }) {
    checkShape(order);
    const m = this.markets.get(marketId);
    if (!m) throw new Error(`no private market ${marketId}`);
    if (m.reduceOnly) throw new Error("Market is reduce-only (MPC stall).");
    const id = this.nextId++;
    const pos: EncPositionView = {
      address: positionPda(new PublicKey(m.address), id).toBase58(), owner, market: m.address, id, state: "opening",
      mxeNonce: 0n, mxeCiphertexts: [], pendingSinceSlot: ++this.slot, pendingOffset: leToBigInt(randomBytes(8)),
    };
    this.positions.push(pos); m.pending++;
    const signature = `stub-${Array.from(randomBytes(16), (b) => b.toString(16).padStart(2, "0")).join("")}`;
    this.orders.push({ owner, positionId: id, signature, marketId, order, submittedAt: (this.opts.now ?? Date.now)() });
    const settle = () => {
      let ok = false;
      try {
        const p = this.opts.mxe.decrypt(order);
        ok = p.side <= 1 && p.collateral > 0n && p.sizeUsd > 0n && p.entryPriceQ64 > 0n && p.sizeUsd <= p.collateral * m.maxLeverage;
      } catch { ok = false; }
      m.pending--; pos.pendingSinceSlot = 0n; m.lastCallbackSlot = ++this.slot;
      if (ok) { pos.state = "open"; pos.mxeNonce = leToBigInt(randomBytes(16)); pos.mxeCiphertexts = Array.from({ length: POSITION_CT_COUNT }, () => Array.from(randomBytes(32))); m.openPositions++; }
      else pos.state = "rejected";
    };
    if (this.opts.callbackMs === 0) settle(); else setTimeout(settle, this.opts.callbackMs ?? 1200);
    return { positionId: id, signature };
  }
}
