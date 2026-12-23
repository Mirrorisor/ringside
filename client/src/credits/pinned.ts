/**
 * Pinned monthly credit keys (OC-06).
 *
 * The wallet and every verifier check the issuer's key list against a list
 * committed in the release (client/credits/pinned-keys.json): each entry names
 * a month, the key_id and a hash over the cluster, month, key_id and the
 * public key. A key the release does not list is refused, so the issuer cannot
 * serve a different key to one buyer. A new month's key reaches users only in
 * a release that adds its entry (docs/agents.md, "Adding a month's key").
 *
 * Optionally the wallet also fetches the list from a second origin and
 * requires the same keys (kit.ts, `mirrors`).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readPublishedKey, type CreditCluster, type PublishedKey, type PublishedKeyList } from "./keys.js";

export interface PinnedEntry {
  month: string;
  /** base64url key_id. */
  keyId: string;
  /** base64url SHA-256 over the pin domain, cluster, month, key_id and the SPKI DER. */
  hash: string;
}

export interface PinnedKeyList {
  version: 1;
  cluster: CreditCluster;
  keys: PinnedEntry[];
}

/** The hash a pin entry carries for a published key. */
export function pinHash(cluster: CreditCluster, k: PublishedKey): string {
  const r = readPublishedKey(k);
  return createHash("sha256")
    .update(`ringside-credit-pin-v1\n${cluster}\n${r.month}\n${r.keyId.toString("base64url")}\n`)
    .update(Buffer.from(k.spki, "base64"))
    .digest("base64url");
}

/** The entry to add to pinned-keys.json for a published key (what a release does each month). */
export function pinEntry(cluster: CreditCluster, k: PublishedKey): PinnedEntry {
  return { month: k.month, keyId: k.keyId, hash: pinHash(cluster, k) };
}

export class PinnedKeys {
  private byMonth = new Map<string, PinnedEntry>();

  constructor(readonly cluster: CreditCluster, entries: PinnedEntry[]) {
    for (const e of entries) {
      if (this.byMonth.has(e.month)) throw new Error(`pinned keys list ${e.month} twice`);
      this.byMonth.set(e.month, e);
    }
  }

  static from(list: PinnedKeyList, cluster: CreditCluster): PinnedKeys {
    if (list?.version !== 1 || list.cluster !== cluster) throw new Error(`the pinned key list is not for ${cluster}`);
    return new PinnedKeys(cluster, list.keys);
  }

  /** The list committed with this release. */
  static bundled(cluster: CreditCluster): PinnedKeys {
    const path = fileURLToPath(new URL("../../credits/pinned-keys.json", import.meta.url));
    return PinnedKeys.from(JSON.parse(readFileSync(path, "utf8")) as PinnedKeyList, cluster);
  }

  has(month: string) {
    return this.byMonth.has(month);
  }

  /** Throws unless this published key is the one the release pinned for its month. */
  check(k: PublishedKey): void {
    const e = this.byMonth.get(k?.month);
    if (!e) throw new Error(`the key for ${k?.month} is not in this release's pinned list`);
    if (e.keyId !== k.keyId || e.hash !== pinHash(this.cluster, k)) throw new Error(`the issuer's key for ${k.month} is not the pinned key`);
  }

  /** Every key in a list must be pinned. */
  checkList(list: PublishedKeyList): void {
    if (list?.version !== 1 || list.cluster !== this.cluster) throw new Error(`the key list is not for ${this.cluster}`);
    for (const k of list.keys) this.check(k);
  }
}
