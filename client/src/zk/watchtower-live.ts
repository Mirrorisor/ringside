/**
 * Which proofs the program on chain accepts, read from the marker in its program data (`proofOfBinary`), and whether that is what this
 * build's IDL says (docs/watchtower.md section 10). Unless it is, the watchtower sends nothing, sets no ladder aside and takes no upload:
 * its own idea of which positions are outdated could be the wrong one.
 */
import { PublicKey, type Connection } from "@solana/web3.js";
import { proofOfBinary, proofText, sameProof, type ProofId } from "./proofid.js";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
/** The program data header: enum (4), deploy slot (8), authority option (1) and key (32). The program's bytes follow. */
const HEADER = 45;
/** A forced check reuses a whole read younger than this, so requests cannot make the service fetch the program again and again. */
const FORCE_REUSE_MS = 5_000;

export type LiveStatus = { status: "match" } | { status: "mismatch" | "unreadable"; why: string };

export class LiveProof {
  private last: LiveStatus = { status: "unreadable", why: "not read yet" };
  private fullAt = 0;
  private slot: bigint | undefined;
  private running: Promise<LiveStatus> | undefined;
  private readonly address: PublicKey;

  constructor(
    private readonly conn: Pick<Connection, "getAccountInfo">,
    private readonly programId: PublicKey,
    private readonly expected: ProofId,
    private readonly o: { refreshMs?: number; now?: () => number } = {},
  ) {
    this.address = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER)[0];
  }

  /** As of the last check. */
  get ok(): boolean {
    return this.last.status === "match";
  }

  /** Looks again: the deploy slot every time, the whole program when it moved, when the last whole read is old, or when `force` asks. */
  check(force = false): Promise<LiveStatus> {
    this.running ??= this.read(force).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async read(force: boolean): Promise<LiveStatus> {
    const now = (this.o.now ?? Date.now)();
    try {
      const age = now - this.fullAt;
      if (this.slot !== undefined && age < (force ? FORCE_REUSE_MS : (this.o.refreshMs ?? 60_000))) {
        const head = await this.data({ offset: 0, length: HEADER });
        if (head.readBigUInt64LE(4) === this.slot) return this.last;
      }
      const program = await this.conn.getAccountInfo(this.programId, "confirmed");
      if (!program || !program.owner.equals(LOADER) || !program.executable || program.data.length !== 36 || Buffer.from(program.data).readUInt32LE(0) !== 2) {
        throw new Error("the program account is not an upgradeable program's");
      }
      if (!new PublicKey(program.data.subarray(4, 36)).equals(this.address)) throw new Error("the program names another program data address");
      const data = await this.data();
      const found = proofOfBinary(data.subarray(HEADER));
      if ("why" in found) throw new Error(`the program's ${found.why.replace(/^its |^it /, "")}`);
      this.slot = data.readBigUInt64LE(4);
      this.fullAt = now;
      this.last = sameProof(found.id, this.expected)
        ? { status: "match" }
        : { status: "mismatch", why: `the program accepts ${proofText(found.id)}, this build's IDL says ${proofText(this.expected)}` };
    } catch (e) {
      this.slot = undefined;
      this.last = { status: "unreadable", why: e instanceof Error ? e.message.split("\n")[0] : "error" };
    }
    return this.last;
  }

  private async data(dataSlice?: { offset: number; length: number }): Promise<Buffer> {
    const info = await this.conn.getAccountInfo(this.address, { commitment: "confirmed", ...(dataSlice ? { dataSlice } : {}) });
    if (!info || !info.owner.equals(LOADER) || info.data.length < HEADER || Buffer.from(info.data).readUInt32LE(0) !== 3) throw new Error("the program data could not be read");
    return Buffer.from(info.data);
  }
}
