/**
 * The approved list file (docs/clean-funds.md, section 8): its canonical bytes, its SHA-256 (`list_hash` on chain) and rebuilding
 * the tree from it, so anyone can check a posted root.
 */
import { createHash } from "node:crypto";
import { FIELD_P } from "../zk/field.js";
import { APPROVED_DEPTH, ApprovedTree, type TreeHash } from "./tree.js";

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

const HEX32 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,19})$/;
/** A real UTC time to the second: 30 February is not one. */
export const isTime = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v.replace("Z", ".000Z");
/** A string that matches: a pattern alone would also accept an array holding one. */
export const is = (pattern: RegExp, v: unknown): v is string => typeof v === "string" && pattern.test(v);
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Parses a published list strictly. There is one byte encoding per list (`canonicalList`), so unknown or repeated keys, spaces
 * and other orders are refused. Leaves run 0, 1, 2, …; a label belongs to one deposit and has at most one line that is not
 * marked REAPPROVED, its last.
 */
export function parseList(bytes: Uint8Array): ListFile {
  const f = JSON.parse(new TextDecoder().decode(bytes)) as ListFile;
  if (f?.version !== 1 || !Array.isArray(f.entries) || !is(HEX32, f.root)) throw new Error("not a version 1 list file");
  if (f.cluster !== "devnet" && f.cluster !== "mainnet") throw new Error("unknown network");
  if (typeof f.pool !== "string" || !f.pool || !Number.isInteger(f.setId) || f.setId < 0 || f.setId > 255 || !isTime(f.generatedAt)) throw new Error("bad header");
  if (!sameBytes(canonicalList(f), bytes)) throw new Error("not the canonical encoding");
  const labels = new Map<string, ListEntry>(); // the latest line of each label
  const deposits = new Map<string, string>();
  f.entries.forEach((e, i) => {
    if (e.leaf !== i || i >= 2 ** APPROVED_DEPTH) throw new Error("leaves must run 0, 1, 2, …");
    if (!is(HEX32, e.label) || !is(DECIMAL, e.depositIndex) || BigInt(e.depositIndex) >= 1n << 64n) throw new Error("bad entry");
    const label = BigInt(`0x${e.label}`);
    if (label === 0n || label >= FIELD_P) throw new Error("label outside the field");
    if (typeof e.leaf !== "number" || (e.reason !== null && typeof e.reason !== "string")) throw new Error("bad entry");
    if (e.reason !== null && !REASON_CODES.includes(e.reason)) throw new Error("unknown reason code");
    if ((e.removedAt === null) !== (e.reason === null)) throw new Error("a removal needs a time and a reason");
    if (!isTime(e.approvedAt) || (e.removedAt !== null && !isTime(e.removedAt))) throw new Error("bad time");
    const before = labels.get(e.label);
    if (before && (before.reason !== "REAPPROVED" || before.depositIndex !== e.depositIndex)) throw new Error("a label is listed twice");
    if (!before && deposits.has(e.depositIndex)) throw new Error("a deposit has two labels");
    labels.set(e.label, e);
    deposits.set(e.depositIndex, e.label);
  });
  if ([...labels.values()].some((e) => e.reason === "REAPPROVED")) throw new Error("a re-approval without its new line");
  return f;
}

/** Rebuilds the tree a list describes: approved entries at their leaf, removed ones as 0. */
export async function treeFromList(f: ListFile, hash: TreeHash): Promise<ApprovedTree> {
  const t = await ApprovedTree.create(hash);
  for (const e of [...f.entries].sort((a, b) => a.leaf - b.leaf)) await t.set(e.leaf, e.removedAt === null ? BigInt(`0x${e.label}`) : 0n);
  return t;
}

/** True when the list's bytes hash to `onChainHash` and its entries rebuild `root` (both as posted on chain). */
export async function checkList(bytes: Uint8Array, onChainHash: Uint8Array, onChainRoot: bigint, hash: TreeHash): Promise<{ ok: boolean; problem?: string }> {
  const h = listHash(bytes);
  if (h.length !== onChainHash.length || !h.every((x, i) => x === onChainHash[i])) return { ok: false, problem: "hash" };
  let f: ListFile;
  try { f = parseList(bytes); } catch (e) { return { ok: false, problem: `format: ${(e as Error).message}` }; }
  if (BigInt(`0x${f.root}`) !== onChainRoot) return { ok: false, problem: "root field" };
  const t = await treeFromList(f, hash);
  return t.root() === onChainRoot ? { ok: true } : { ok: false, problem: "rebuilt root" };
}
