/**
 * The watchtower's key pool (attack review, 13 Dec 2026: "per-key limits instead of one shared key").
 *
 * With one shared signing key, every covered position names the same refresher, so a leaked key reaches all of them at once and the key's
 * transaction history lists every covered position together. With a pool, each new position is delegated to one key picked at random
 * among the keys that still have room, and no key covers more than `maxPerKey` positions. A leaked key then reaches at most `maxPerKey`
 * positions, and a key's history is a random slice of traders.
 *
 * The pool only holds public keys; the signing keypairs stay in the CLI. A ladder keeps the key it was uploaded for: shrinking the pool
 * leaves positions on a removed key uncovered (they are dropped as "entry" until the owner delegates again), so keys are added, not swapped.
 */
import { randomInt } from "node:crypto";
import type { PublicKey } from "@solana/web3.js";

export const DEFAULT_MAX_PER_KEY = 100;

export class KeyPool {
  private readonly set: Set<string>;
  constructor(readonly keys: readonly PublicKey[], readonly maxPerKey = DEFAULT_MAX_PER_KEY) {
    if (!keys.length) throw new Error("the watchtower needs at least one key");
    if (!Number.isInteger(maxPerKey) || maxPerKey < 1) throw new Error("maxPerKey must be a whole number above 0");
    this.set = new Set(keys.map((k) => k.toBase58()));
    if (this.set.size !== keys.length) throw new Error("the watchtower's keys must differ");
  }
  has(k: PublicKey): boolean { return this.set.has(k.toBase58()); }
  /** A key with room, picked at random; undefined when every key is full. `count(k)` is how many positions name `k` now. */
  assign(count: (k: PublicKey) => number, rand: (n: number) => number = randomInt): PublicKey | undefined {
    const open = this.keys.filter((k) => count(k) < this.maxPerKey);
    return open.length ? open[rand(open.length)] : undefined;
  }
}
