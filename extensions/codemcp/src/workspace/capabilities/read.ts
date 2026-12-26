// Contained, bounded, passive reads of definition files. Nothing here starts a process or touches the network.
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import { join, sep } from "node:path";
import { canonicalSegments, isSensitivePath } from "../fsguard.js";
import { MAX_FILE_BYTES } from "./layout.js";

export const caseInsensitiveFs = process.platform === "win32" || process.platform === "darwin";

export const digestOf = (data: string | Uint8Array): string => `sha256:${createHash("sha256").update(data).digest("hex")}`;

export type ReadProblemCode = "escapesRoot" | "sensitive" | "notRegularFile" | "tooLarge" | "notUtf8" | "unreadable";

export type ReadResult =
  | { kind: "ok"; text: string; digest: string }
  | { kind: "missing" }
  | { kind: "problem"; code: ReadProblemCode; message: string };

const missing = (e: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");
const problem = (code: ReadProblemCode, message: string): ReadResult => ({ kind: "problem", code, message });

/** The canonical location of `target` below `baseReal`, or why it may not be read. */
export async function containedPath(baseReal: string, target: string): Promise<{ real: string } | ReadResult> {
  try {
    await fsp.lstat(target);
  } catch (e) {
    return missing(e) ? { kind: "missing" } : problem("unreadable", "cannot be read");
  }
  let real: string;
  try {
    real = await fsp.realpath(target);
  } catch {
    return problem("unreadable", "is a link that cannot be resolved");
  }
  const segs = canonicalSegments(baseReal, real, caseInsensitiveFs, sep);
  if (!segs) return problem("escapesRoot", "resolves outside its root");
  if (isSensitivePath(segs)) return problem("sensitive", "resolves to a file that holds credentials");
  return { real };
}

/**
 * Reads `segs` below the canonical directory `baseReal`. The text has no byte order mark and the digest is that of the
 * text as UTF-8, so a receiver can verify one against the other.
 */
export async function readContained(baseReal: string, segs: readonly string[]): Promise<ReadResult> {
  const found = await containedPath(baseReal, join(baseReal, ...segs));
  if (!("real" in found)) return found;
  try {
    // Checked before opening: opening a pipe would block.
    if (!(await fsp.stat(found.real)).isFile()) return problem("notRegularFile", "is not a regular file");
    const handle = await fsp.open(found.real, "r");
    try {
      const { size } = await handle.stat();
      if (size > MAX_FILE_BYTES) return problem("tooLarge", `is larger than ${MAX_FILE_BYTES} bytes`);
      // One byte more than allowed shows a file that grew after the check.
      const buf = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);
      let length = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buf, length, buf.length - length, length);
        length += bytesRead;
        if (bytesRead === 0 || length === buf.length) break;
      }
      if (length > MAX_FILE_BYTES) return problem("tooLarge", `is larger than ${MAX_FILE_BYTES} bytes`);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, length));
      } catch {
        return problem("notUtf8", "is not UTF-8 text");
      }
      return { kind: "ok", text, digest: digestOf(text) };
    } finally {
      await handle.close();
    }
  } catch {
    return problem("unreadable", "cannot be read");
  }
}
