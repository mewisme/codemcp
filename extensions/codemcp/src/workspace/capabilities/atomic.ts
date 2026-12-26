import { randomBytes } from "node:crypto";
import { promises as fsp } from "node:fs";

/**
 * Puts `data` at `target` in one step through a temporary file next to it. `check` runs after the data is on disk and
 * just before the swap (throw to abort). With `create` the target must not exist.
 */
export async function atomicWrite(target: string, data: string, o: { mode: number; encoding?: BufferEncoding; create?: boolean; check?: () => Promise<void> }): Promise<void> {
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const handle = await fsp.open(tmp, "wx", o.mode);
    try {
      await handle.writeFile(data, o.encoding ?? "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await o.check?.();
    if (o.create === true) await fsp.link(tmp, target);
    else await fsp.rename(tmp, target);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}
