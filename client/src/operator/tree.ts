/**
 * The approved-set tree (docs/clean-funds.md, section 4): a binary Poseidon tree of depth 20 whose leaf `i` is the label of the
 * `i`-th approval, 0 when empty or removed. Leaf indexes never move. The hash is injected because the spec's tree is over the
 * BLS12-381 scalar field and must match the transact circuit's Poseidon (payouts U PR6); tests may pass any two-input hash.
 */
export type Hash2 = (left: bigint, right: bigint) => Promise<bigint>;

export const APPROVED_DEPTH = 20;

export class ApprovedTree {
  private levels: Map<number, bigint>[] = [];
  private zeros: bigint[] = [];
  size = 0;

  private constructor(private hash: Hash2, readonly depth: number) {}

  static async create(hash: Hash2, depth = APPROVED_DEPTH): Promise<ApprovedTree> {
    const t = new ApprovedTree(hash, depth);
    t.zeros = [0n];
    for (let i = 0; i < depth; i++) t.zeros.push(await hash(t.zeros[i], t.zeros[i]));
    t.levels = Array.from({ length: depth + 1 }, () => new Map());
    return t;
  }

  private node(level: number, i: number): bigint {
    return this.levels[level].get(i) ?? this.zeros[level];
  }

  /** Sets leaf `i` (an approval, or 0 for a removal) and rehashes its path. */
  async set(i: number, value: bigint): Promise<void> {
    if (!Number.isInteger(i) || i < 0 || i >= 2 ** this.depth) throw new Error("leaf out of range");
    if (i >= this.size) this.size = i + 1;
    this.levels[0].set(i, value);
    let idx = i;
    for (let l = 0; l < this.depth; l++) {
      const left = this.node(l, idx & ~1), right = this.node(l, idx | 1);
      idx >>= 1;
      this.levels[l + 1].set(idx, await this.hash(left, right));
    }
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
