// Read-only size accounting shared by the build benchmark and the cache tool. Links are never followed.
import { lstat, readdir, statfs } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";

/**
 * Calls `visit(path, stats)` for every regular file under `root`. Symlinks, junctions and other
 * non-regular entries are skipped. A missing root yields nothing.
 */
export async function walkFiles(root, visit) {
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const files = [];
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.push(path);
    }
    await Promise.all(
      files.map(async (path) => {
        try {
          visit(path, await lstat(path, { bigint: true }));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }),
    );
  }
}

/** Crate or package a Cargo output belongs to, from its path relative to a profile directory. */
export function crateOf(parts) {
  const [area, name] = parts;
  if (area === "build") return name ?? "(other)";
  if (area === "incremental" || area === "deps" || area === ".fingerprint") return (name ?? "(other)").replace(/^lib(?=.+-[0-9a-z]{8,}(\.|$))/, "").replace(/-[0-9a-z]{8,}(\..*)?$/, "");
  return "(uplifted)";
}

const PROFILES = new Set(["debug", "release"]);

/**
 * Logical and hard-link-deduplicated bytes of a Cargo target directory, grouped by profile,
 * area (build, incremental, …), extension and crate.
 */
export async function cargoUsage(targetDir) {
  const usage = { files: 0, logicalBytes: 0, uniqueBytes: 0, byProfile: {}, byArea: {}, byExtension: {}, byCrate: {} };
  const seen = new Set();
  const add = (table, key, size) => {
    table[key] = (table[key] ?? 0) + size;
  };
  await walkFiles(targetDir, (path, stats) => {
    const size = Number(stats.size);
    usage.files += 1;
    usage.logicalBytes += size;
    const identity = `${stats.dev}:${stats.ino}`;
    if (stats.nlink > 1n && seen.has(identity)) return;
    seen.add(identity);
    usage.uniqueBytes += size;
    const parts = relative(targetDir, path).split(sep);
    const at = parts.findIndex((part) => PROFILES.has(part));
    const profile = at < 0 ? "(none)" : parts.slice(0, at + 1).join("/");
    const inner = at < 0 ? parts : parts.slice(at + 1);
    add(usage.byProfile, profile, size);
    add(usage.byArea, inner.length > 1 ? inner[0] : "(root)", size);
    add(usage.byExtension, extname(path) || "(none)", size);
    add(usage.byCrate, inner.length > 1 ? crateOf(inner) : "(uplifted)", size);
  });
  return usage;
}

/** Free bytes on the volume holding `path`. */
export async function freeBytes(path) {
  const stats = await statfs(path);
  return stats.bavail * stats.bsize;
}
