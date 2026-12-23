/**
 * Which proofs a build of the program accepts: the proof version and the fingerprint of its verifying keys (zk/spec/proof-versions.json).
 * Every position stores the pair it was opened under and is outdated when either differs from the program's. Read here from the IDL, from
 * vk.rs, and from a built program, where both sit in one marked block (programs/ringside_zk_perps/src/proof.rs).
 */
export interface ProofId { version: number; /** 16 lower-case hex digits. */ fingerprint: string }

const hex = (b: ArrayLike<number>): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const proofId = (version: number, bytes: number[]): ProofId | undefined =>
  Number.isInteger(version) && version >= 1 && version <= 255 && bytes.length === 8 && bytes.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)
    ? { version, fingerprint: hex(bytes) } : undefined;

export const sameProof = (a: ProofId, b: ProofId): boolean => a.version === b.version && a.fingerprint === b.fingerprint;
export const proofText = (p: ProofId): string => `version ${p.version}, keys ${p.fingerprint}`;

/** The IDL's PROOF_VERSION and KEYS_FINGERPRINT constants (undefined for an IDL without both). */
export function proofOfIdl(idl: unknown): ProofId | undefined {
  // Anchor's client camel-cases the names in the IDL it is given.
  const all = (idl as { constants?: { name: string; value: string }[] }).constants ?? [];
  const value = (name: string) => all.find((x) => x.name.replace(/_/g, "").toLowerCase() === name)?.value;
  const keys = /^\[([\d, ]+)\]$/.exec(value("keysfingerprint") ?? "")?.[1];
  return keys === undefined ? undefined : proofId(Number(value("proofversion")), keys.split(",").map(Number));
}

/** Whether a decoded `ZkAccount` was opened under other proofs than `current`. An IDL without the fields or constants says nothing about it, and the program decides. */
export function proofOutdated(a: { proofVersion?: number; keysFingerprint?: ArrayLike<number> }, current: ProofId | undefined): boolean {
  if (!current || a.proofVersion === undefined || a.keysFingerprint === undefined) return false;
  return Number(a.proofVersion) !== current.version || hex(a.keysFingerprint) !== current.fingerprint;
}

/** The pair in the text of vk.rs. */
export function proofOfVkRs(vkRs: string): ProofId | undefined {
  const version = /^pub const PROOF_VERSION: u8 = (\d+);$/m.exec(vkRs)?.[1];
  const keys = /^pub const KEYS_FINGERPRINT: \[u8; 8\] = \[((?:\d+u8(?:, )?){8})\];$/m.exec(vkRs)?.[1];
  return version && keys ? proofId(Number(version), keys.split(", ").map((x) => parseInt(x, 10))) : undefined;
}

/** How to bring the committed IDL up to date: the program builds (`sbf_build`) leave it alone. */
export const IDL_COMMAND = "anchor idl build -p ringside_zk_perps -o target/idl/ringside_zk_perps.json -- --features devnet";

/** Why the IDL cannot be built against: it does not name the same proofs as vk.rs. Null when it does. */
export function idlProblem(idl: unknown, vkRs: string): string | null {
  const inIdl = proofOfIdl(idl), inVk = proofOfVkRs(vkRs);
  if (inIdl && inVk && sameProof(inIdl, inVk)) return null;
  return `stale IDL: target/idl/ringside_zk_perps.json names ${inIdl ? proofText(inIdl) : "no proofs"}, programs/ringside_zk_perps/src/vk.rs ${inVk ? proofText(inVk) : "names none"}. `
    + `Regenerate it with \`${IDL_COMMAND}\` and commit it.`;
}

const MAGIC = new TextEncoder().encode("ringside-zk-proof-marker");

/** The pair in a built program, or why it cannot be told: no marker, an unreadable one, or several that disagree. */
export function proofOfBinary(elf: Uint8Array): { id: ProofId } | { why: string } {
  const hay = Buffer.from(elf.buffer, elf.byteOffset, elf.byteLength);
  let found: ProofId | undefined;
  for (let at = hay.indexOf(MAGIC); at !== -1; at = hay.indexOf(MAGIC, at + 1)) {
    const body = hay.subarray(at + MAGIC.length, at + MAGIC.length + 9);
    const id = proofId(body[0], [...body.subarray(1)]);
    if (!id) return { why: "its proof marker cannot be read" };
    if (found && !sameProof(found, id)) return { why: `it holds several proof markers that disagree (${proofText(found)}; ${proofText(id)})` };
    found = id;
  }
  return found ? { id: found } : { why: "it holds no proof marker" };
}
