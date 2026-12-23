/**
 * Which proofs the program on chain accepts, read from the marker in its program data (`proofOfBinary`), and whether that is what this
 * build's IDL says (docs/watchtower.md section 10). On a mismatch the watchtower sends nothing and takes no upload. While the answer
 * cannot be read it still sends (the program refuses a wrong proof itself), but drops and restores nothing and calls nothing outdated.
 */
import { PublicKey, type Connection } from "@solana/web3.js";
import { proofOfBinary, proofText, sameProof, type ProofId } from "./proofid.js";
import { within } from "./within.js";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
/** The program data header: enum (4), deploy slot (8), authority option (1) and key (32). The program's bytes follow. */
const HEADER = 45;
/** The marker's text, then the version (1) and the fingerprint (8). */
const MARKER = Buffer.from("ringside-zk-proof-marker");
const MARKER_BYTES = MARKER.length + 9;
const READ_MS = 10_000;

export type LiveStatus = { status: "match" } | { status: "mismatch" | "unreadable"; why: string };

export class LiveProof {
  /** The last answer read from the program itself: the deploy slot it was read at, and where its marker sits (undefined: none). */
  private seen: { slot: bigint; at?: number; status: LiveStatus } | undefined;
  private running: Promise<LiveStatus> | undefined;
  private readonly address: PublicKey;

  constructor(
    private readonly conn: Pick<Connection, "getAccountInfo">,
    private readonly programId: PublicKey,
    private readonly expected: ProofId,
  ) {
    this.address = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER)[0];
  }

  /** True once the program has been read and accepts other proofs than this build's. A later failed read does not clear it. */
  get halted(): boolean {
    return this.seen?.status.status === "mismatch";
  }

  /** Looks again: the deploy slot and the marker, and the whole program only when the slot moved. */
  check(): Promise<LiveStatus> {
    this.running ??= this.read().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async read(): Promise<LiveStatus> {
    try {
      const head = await this.data({ offset: 0, length: HEADER });
      if (head.length < HEADER || head.readUInt32LE(0) !== 3) throw new Error("the program data could not be read");
      const slot = head.readBigUInt64LE(4);
      if (this.seen?.slot === slot) {
        if (this.seen.at === undefined) return this.seen.status;
        if ("id" in proofOfBinary(await this.data({ offset: this.seen.at, length: MARKER_BYTES }))) return this.seen.status;
      }
      return await this.scan();
    } catch (e) {
      const why = e instanceof Error ? e.message.split("\n")[0] : "error";
      return this.seen?.status.status === "mismatch" ? this.seen.status : { status: "unreadable", why };
    }
  }

  private async scan(): Promise<LiveStatus> {
    const program = await within(READ_MS, this.conn.getAccountInfo(this.programId, "confirmed"));
    if (!program || !program.owner.equals(LOADER) || !program.executable || program.data.length !== 36 || Buffer.from(program.data).readUInt32LE(0) !== 2) {
      throw new Error("the program account is not an upgradeable program's");
    }
    if (!new PublicKey(program.data.subarray(4, 36)).equals(this.address)) throw new Error("the program names another program data address");
    const data = await this.data();
    if (data.length < HEADER || data.readUInt32LE(0) !== 3) throw new Error("the program data could not be read");
    const slot = data.readBigUInt64LE(4);
    const found = proofOfBinary(data.subarray(HEADER));
    let status: LiveStatus;
    if ("why" in found) status = { status: "unreadable", why: `the program's ${found.why.replace(/^its |^it /, "")}` };
    else status = sameProof(found.id, this.expected)
      ? { status: "match" }
      : { status: "mismatch", why: `the program accepts ${proofText(found.id)}, this build's IDL says ${proofText(this.expected)}` };
    this.seen = { slot, status, ...("id" in found ? { at: data.indexOf(MARKER, HEADER) } : {}) };
    return status;
  }

  private async data(dataSlice?: { offset: number; length: number }): Promise<Buffer> {
    const info = await within(READ_MS, this.conn.getAccountInfo(this.address, { commitment: "confirmed", ...(dataSlice ? { dataSlice } : {}) }));
    if (!info || !info.owner.equals(LOADER)) throw new Error("the program data could not be read");
    return Buffer.from(info.data);
  }
}
