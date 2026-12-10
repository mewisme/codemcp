import { promises as fsp, realpath } from "node:fs";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { sep } from "node:path";
import type { FileAccess } from "./files.js";

/**
 * FileAccess over plain Node filesystem calls for `file:` URIs. The extension uses it for canonical-path (symlink)
 * checks; tests use it end to end with real files and a map standing in for editor buffers.
 */
/** The OS canonicalisation (resolves links, junctions, 8.3 short names and case), not the JS approximation. */
const realpathNative = promisify(realpath.native);

export function nodeFileAccess(openDocs: Map<string, { text: string; dirty: boolean; version: number }> = new Map()): FileAccess {
  const p = (uri: string): string => fileURLToPath(uri);
  return {
    openDocument: (uri) => openDocs.get(uri),
    readDisk: async (uri) => new Uint8Array(await fsp.readFile(p(uri))),
    stat: async (uri) => {
      const s = await fsp.stat(p(uri));
      return { size: s.size, mtimeMs: s.mtimeMs, kind: s.isFile() ? "file" : s.isDirectory() ? "directory" : "other" };
    },
    realpath: async (uri) => {
      if (!uri.startsWith("file:")) return undefined;
      return realpathNative(p(uri));
    },
    list: async (uri) => (await fsp.readdir(p(uri), { withFileTypes: true })).map((d) => ({ name: d.name, kind: d.isFile() ? "file" : d.isDirectory() ? "directory" : "other" })),
    caseInsensitive: process.platform === "win32" || process.platform === "darwin",
    pathSep: sep,
  };
}
