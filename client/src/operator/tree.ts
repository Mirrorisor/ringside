/**
 * The approved-set tree (docs/clean-funds.md, section 4): a binary Poseidon tree of depth 20 whose leaf `i` is the label of the
 * `i`-th approval, empty or removed leaves 0. Leaf indexes never move. A label is hashed as a leaf before it enters the tree,
 * and leaves and inner nodes are hashed in domains of their own, so a node is never read as a leaf.
 * `poseidonTreeHash` is the tree the transact circuit (payouts U PR6) has to match; tests may pass another pair.
 */
import { FIELD_P, poseidon } from "../zk/field.js";

export interface TreeHash {
  leaf(label: bigint): Promise<bigint>;
  node(left: bigint, right: bigint): Promise<bigint>;
}

export const poseidonTreeHash: TreeHash = {
  leaf: (label) => poseidon("ringside/zk/approvedleaf/v1", [label]),
  node: (left, right) => poseidon("ringside/zk/approvednode/v1", [left, right]),
};

export const APPROVED_DEPTH = 20;

export class ApprovedTree {
  private levels: Map<number, bigint>[] = [];
  private zeros: bigint[] = [];
  size = 0;

  private constructor(private hash: TreeHash, readonly depth: number) {}

  static async create(hash: TreeHash, depth = APPROVED_DEPTH): Promise<ApprovedTree> {
    const t = new ApprovedTree(hash, depth);
    t.zeros = [0n];
    for (let i = 0; i < depth; i++) t.zeros.push(await hash.node(t.zeros[i], t.zeros[i]));
    t.levels = Array.from({ length: depth + 1 }, () => new Map());
    return t;
  }

  private node(level: number, i: number): bigint {
    return this.levels[level].get(i) ?? this.zeros[level];
  }

  /** Sets leaf `i` (an approved label, or 0 for a removal) and rehashes its path. */
  async set(i: number, value: bigint): Promise<void> {
    if (!Number.isInteger(i) || i < 0 || i >= 2 ** this.depth) throw new Error("leaf out of range");
    if (value < 0n || value >= FIELD_P) throw new Error("label outside the field");
    const leaf = value === 0n ? 0n : await this.hash.leaf(value);
    // Every hash is worked out before anything changes, so a fault leaves the tree as it was.
    const path = [leaf];
    for (let l = 0, idx = i; l < this.depth; l++, idx >>= 1) {
      const sibling = this.node(l, idx ^ 1);
      path.push(idx & 1 ? await this.hash.node(sibling, path[l]) : await this.hash.node(path[l], sibling));
    }
    path.forEach((v, l) => this.levels[l].set(i >> l, v));
    if (i >= this.size) this.size = i + 1;
  }

  /** Appends a leaf and returns its index. */
  async append(value: bigint): Promise<number> {
    const i = this.size;
    await this.set(i, value);
    return i;
  }

  root(): bigint {
    return this.node(this.depth, 0);
  }

  leaf(i: number): bigint {
    return this.node(0, i);
  }

  /** Sibling hashes from leaf to root, and the left/right bits, for a device building its own proof. */
  path(i: number): { siblings: bigint[]; bits: number[] } {
    const siblings: bigint[] = [], bits: number[] = [];
    let idx = i;
    for (let l = 0; l < this.depth; l++) {
      siblings.push(this.node(l, idx ^ 1));
      bits.push(idx & 1);
      idx >>= 1;
    }
    return { siblings, bits };
  }
}
