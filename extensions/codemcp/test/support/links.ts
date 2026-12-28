// Windows creates file symlinks only in Developer Mode or elevated; folder junctions need neither. Read while tests are collected.
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function probe(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "cm-links-"));
  try {
    writeFileSync(join(dir, "file"), "");
    symlinkSync(join(dir, "file"), join(dir, "link"), "file");
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const canLinkFiles = probe();
