/**
 * Whether a built program carries this checkout's verifying keys (the upgrade gate, scripts/zk-cutover-check.mjs). The keys are constants of the
 * program: the compiler stores each point, and each circuit's whole IC table, as one contiguous block of read-only data, so an unchanged key is
 * found byte for byte in the ELF. CI checks that on the real SBPFv3 build (scripts/check-zk-compute.sh).
 */
export interface VkPiece { name: string; bytes: Uint8Array }

const CIRCUITS = ["OPEN_VK", "REFRESH_VK", "SETTLE_VK"];
const POINTS = ["alpha_g1", "beta_g2", "gamma_g2", "delta_g2"];

function bytes(list: string): Uint8Array | null {
  const items = list.split(",").map((x) => x.trim()).filter(Boolean);
  if (!items.length || !items.every((x) => /^\d{1,3}u8$/.test(x) && parseInt(x, 10) <= 255)) return null;
  return Uint8Array.from(items, (x) => parseInt(x, 10));
}

/** The blocks to look for, from the text of vk.rs; null unless all three keys can be read completely. */
export function vkPieces(vkRs: string): VkPiece[] | null {
  const out: VkPiece[] = [];
  for (const circuit of CIRCUITS) {
    const body = new RegExp(`pub const ${circuit}\\b[^=]*=[^{]*\\{([\\s\\S]*?)\\n\\};`).exec(vkRs)?.[1];
    if (!body) return null;
    const points = POINTS.map((f) => bytes(new RegExp(`\\b${f}:\\s*\\[([^\\]]*)\\]`).exec(body)?.[1] ?? ""));
    const table = /\bic:\s*&\[([\s\S]*)\]/.exec(body)?.[1] ?? "";
    const ic = [...table.matchAll(/\[([^[\]]*)\]/g)].map((m) => bytes(m[1]));
    const g1 = points[0]?.length;
    if (!g1 || points.some((p, i) => p?.length !== (i === 0 ? g1 : 2 * g1)) || ic.length < 2 || ic.some((p) => p?.length !== g1)) return null;
    POINTS.forEach((f, i) => out.push({ name: `${circuit}.${f}`, bytes: points[i]! }));
    out.push({ name: `${circuit}.ic`, bytes: Uint8Array.from(ic.flatMap((p) => [...p!])) });
  }
  return out;
}

/** The names of the blocks that are not in `elf`. */
export function missingKeys(elf: Uint8Array, pieces: VkPiece[]): string[] {
  const hay = Buffer.from(elf.buffer, elf.byteOffset, elf.byteLength);
  return pieces.filter((p) => hay.indexOf(p.bytes) === -1).map((p) => p.name);
}
