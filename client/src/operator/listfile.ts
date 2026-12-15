/**
 * The approved list file (docs/clean-funds.md, section 8): its canonical bytes, its SHA-256 (`list_hash` on chain) and rebuilding
 * the tree from it, so anyone can check a posted root.
 */
import { createHash } from "node:crypto";
import { ApprovedTree, type Hash2 } from "./tree.js";

export const REASON_CODES = ["SANCTIONS", "STOLEN_FUNDS", "HIGH_RISK", "LEGAL_ORDER", "OPERATOR_ERROR", "REAPPROVED"] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export interface ListEntry { leaf: number; depositIndex: string; label: string; approvedAt: string; removedAt: string | null; reason: ReasonCode | null }
export interface ListFile { version: 1; cluster: string; pool: string; setId: number; root: string; generatedAt: string; entries: ListEntry[] }

export const hex32 = (v: bigint) => v.toString(16).padStart(64, "0");

/** UTF-8, keys in the spec's order, no spaces, entries sorted by leaf. */
export function canonicalList(f: ListFile): Uint8Array {
  const entries = [...f.entries].sort((a, b) => a.leaf - b.leaf).map((e) => ({
    leaf: e.leaf, depositIndex: e.depositIndex, label: e.label, approvedAt: e.approvedAt, removedAt: e.removedAt, reason: e.reason,
  }));
  const ordered = { version: f.version, cluster: f.cluster, pool: f.pool, setId: f.setId, root: f.root, generatedAt: f.generatedAt, entries };
  return new TextEncoder().encode(JSON.stringify(ordered));
}

export const listHash = (bytes: Uint8Array) => new Uint8Array(createHash("sha256").update(bytes).digest());

/** Parses a published list strictly: unknown keys, reason codes or duplicate leaves are refused. */
export function parseList(bytes: Uint8Array): ListFile {
  const f = JSON.parse(new TextDecoder().decode(bytes)) as ListFile;
  if (f?.version !== 1 || !Array.isArray(f.entries) || !/^[0-9a-f]{64}$/.test(f.root)) throw new Error("not a version 1 list file");
  const seen = new Set<number>();
  for (const e of f.entries) {
    if (!Number.isInteger(e.leaf) || e.leaf < 0 || seen.has(e.leaf)) throw new Error("bad or repeated leaf");
    seen.add(e.leaf);
    if (!/^[0-9a-f]{64}$/.test(e.label) || !/^[0-9]{1,20}$/.test(e.depositIndex)) throw new Error("bad entry");
    if (e.reason !== null && !REASON_CODES.includes(e.reason)) throw new Error("unknown reason code");
    if ((e.removedAt === null) !== (e.reason === null)) throw new Error("a removal needs a time and a reason");
  }
  return f;
}

/** Rebuilds the tree a list describes: approved entries at their leaf, removed ones as 0. */
export async function treeFromList(f: ListFile, hash: Hash2): Promise<ApprovedTree> {
  const t = await ApprovedTree.create(hash);
  for (const e of [...f.entries].sort((a, b) => a.leaf - b.leaf)) await t.set(e.leaf, e.removedAt === null ? BigInt(`0x${e.label}`) : 0n);
  return t;
}

/** True when the list's bytes hash to `onChainHash` and its entries rebuild `root` (both as posted on chain). */
export async function checkList(bytes: Uint8Array, onChainHash: Uint8Array, onChainRoot: bigint, hash: Hash2): Promise<{ ok: boolean; problem?: string }> {
  const h = listHash(bytes);
  if (h.length !== onChainHash.length || !h.every((x, i) => x === onChainHash[i])) return { ok: false, problem: "hash" };
  let f: ListFile;
  try { f = parseList(bytes); } catch (e) { return { ok: false, problem: `format: ${(e as Error).message}` }; }
  if (BigInt(`0x${f.root}`) !== onChainRoot) return { ok: false, problem: "root field" };
  const t = await treeFromList(f, hash);
  return t.root() === onChainRoot ? { ok: true } : { ok: false, problem: "rebuilt root" };
}
