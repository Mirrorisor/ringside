/**
 * The operator's state on disk: written whole (a new file renamed over the old one), readable by its owner only, and never
 * replaced by a state with a lower sequence number.
 */
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface StateStore { load(): string | null; save(snapshot: string): Promise<void> }

const sequenceOf = (s: string) => Number((JSON.parse(s) as { sequence?: number }).sequence ?? 0);

export function fileStore(path: string): StateStore {
  const load = () => {
    try { return readFileSync(path, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  };
  return {
    load,
    async save(snapshot) {
      const old = load();
      if (old !== null && sequenceOf(old) > sequenceOf(snapshot)) throw new Error("refusing to replace the state with an older one");
      const tmp = `${path}.tmp`;
      rmSync(tmp, { force: true });
      const fd = openSync(tmp, "wx", 0o600);
      try { writeFileSync(fd, snapshot); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, path);
      if (process.platform !== "win32") {
        const dir = openSync(dirname(path), "r");
        try { fsyncSync(dir); } finally { closeSync(dir); }
      }
    },
  };
}
