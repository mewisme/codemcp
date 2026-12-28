import { randomBytes } from "node:crypto";
import { promises as fsp } from "node:fs";

/** What `link` answers on a file system without hard links (exFAT, FAT32, some network drives); Windows reports it as EISDIR. */
const NO_HARD_LINKS: ReadonlySet<string | undefined> = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EISDIR"]);

async function writeNew(path: string, data: string, o: { mode: number; encoding?: BufferEncoding }): Promise<void> {
  const handle = await fsp.open(path, "wx", o.mode);
  try {
    await handle.writeFile(data, o.encoding ?? "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Puts the finished `tmp` at `target`, which must not exist (`EEXIST` otherwise). */
async function placeNew(tmp: string, target: string, data: string, o: { mode: number; encoding?: BufferEncoding }): Promise<void> {
  try {
    await fsp.link(tmp, target);
  } catch (e) {
    if (!NO_HARD_LINKS.has((e as NodeJS.ErrnoException).code)) throw e;
    // Never a rename: that would replace a file made meanwhile. This one is written in place, so a failure takes it away again.
    try {
      await writeNew(target, data, o);
    } catch (failed) {
      if ((failed as NodeJS.ErrnoException).code !== "EEXIST") await fsp.rm(target, { force: true });
      throw failed;
    }
  }
}

/**
 * Puts `data` at `target` in one step through a temporary file next to it. `check` runs after the data is on disk and
 * just before the swap (throw to abort). With `create` the target must not exist.
 */
export async function atomicWrite(target: string, data: string, o: { mode: number; encoding?: BufferEncoding; create?: boolean; check?: () => Promise<void> }): Promise<void> {
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeNew(tmp, data, o);
    await o.check?.();
    if (o.create === true) await placeNew(tmp, target, data, o);
    else await fsp.rename(tmp, target);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}
