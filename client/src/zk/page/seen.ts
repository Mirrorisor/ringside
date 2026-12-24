/**
 * When this device first saw a keyring at its current version, as a finalized block height no older than that change.
 * An open signed before the change has expired 150 blocks past it. No RPC history is needed, and only the owner can change
 * the version, so nothing else restarts the wait.
 */
export interface Seen { version: string; height: number }

export async function firstSeenHeight(o: {
  name: string;
  version: bigint;
  /** Kept by the tab, so that missing or broken storage only means the wait is forgotten on reload. */
  memory: Map<string, Seen>;
  store: { getItem(name: string): string | null; setItem(name: string, value: string): void } | null;
  /** The keyring at finalized: its version and the slot it was read at. */
  read: () => Promise<{ version: bigint; slot: number } | null>;
  /** The finalized block height at `minContextSlot` or later. */
  height: (minContextSlot: number) => Promise<number | undefined>;
}): Promise<number | null> {
  const version = String(o.version);
  let seen = o.memory.get(o.name);
  try { seen ??= JSON.parse(o.store?.getItem(o.name) ?? "null") ?? undefined; } catch { /* storage is optional */ }
  if (seen?.version === version && Number.isSafeInteger(seen.height)) return seen.height;
  const k = await o.read();
  if (!k || k.version !== o.version) return null;
  const height = await o.height(k.slot);
  if (height === undefined) return null;
  o.memory.set(o.name, { version, height });
  try { o.store?.setItem(o.name, JSON.stringify({ version, height })); } catch { /* storage is optional */ }
  return height;
}
