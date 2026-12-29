/** Writes generated files. With `--check` nothing is written: the script fails when a file on disk is not what it would write. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function emit(files: Record<string, string>): void {
  const check = process.argv.includes("--check");
  const stale: string[] = [];
  for (const [name, text] of Object.entries(files)) {
    const path = resolve(root, name);
    if (!check) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    } else {
      let now: string | undefined;
      try { now = readFileSync(path, "utf8"); } catch { /* a missing file is a stale one */ }
      if (now !== text) stale.push(name);
    }
  }
  if (!stale.length) return;
  process.stderr.write(`stale: ${stale.join(", ")}\n`);
  process.exit(1);
}
