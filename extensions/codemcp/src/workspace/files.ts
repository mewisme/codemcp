import { createHash } from "node:crypto";
import { ProtocolError, type WorkspaceRoot } from "@codemcp/protocol";
import { SENSITIVE_MESSAGE, canonicalSegments, isInside, isSensitivePath, joinUri, splitRelative } from "./fsguard.js";

/** Everything the file tools need from the editor, injected so the logic is testable against real files. */
export interface FileAccess {
  /** Text of an open document, if the file is open (dirty or not). */
  openDocument(uri: string): { text: string; dirty: boolean; version: number } | undefined;
  readDisk(uri: string): Promise<Uint8Array>;
  stat(uri: string): Promise<{ size: number; mtimeMs: number; kind: "file" | "directory" | "other" }>;
  /** Canonical filesystem path for `file:` URIs (symlinks resolved); undefined for other schemes. */
  realpath(uri: string): Promise<string | undefined>;
  /** Directory entries (names only). */
  list(uri: string): Promise<{ name: string; kind: "file" | "directory" | "other" }[]>;
  caseInsensitive: boolean;
  pathSep: string;
  /**
   * Present only under a path policy (pathpolicy.ts): throws the policy denial unless the URI is allowed for `op` as named
   * and where it really lands. `any` means readable or writable. The boundary checks call it before they touch the file.
   */
  confine?(uri: string, op: "read" | "write" | "any"): Promise<void>;
}

export interface ReadFileArgs {
  path: string;
  root?: number;
  /** Byte offset to start at. Mutually exclusive with the line range. */
  offset?: number;
  maxBytes?: number;
  /** 1-based first line of a line-range read. */
  startLine?: number;
  /** 1-based last line (inclusive) of a line-range read. */
  endLine?: number;
  /** Prefix every returned line with its edit anchor. Reads by line (from line 1 unless startLine is given). */
  anchors?: boolean;
}

/** Renders lines `first..=last` of `text` with anchors; supplied by the native module. */
export type AnchorView = (text: string, first: number, last: number) => string;

export interface ToolResult {
  content: Record<string, unknown>[];
  structuredContent: Record<string, unknown>;
}

const DEFAULT_MAX = 262_144;
const HARD_MAX = 1_048_576;
/** Lines returned by a line-range read that names no end. */
const DEFAULT_LINES = 2000;

/** Identifies the exact text a read returned from: later edits can prove they act on what the caller saw. */
export function revisionOf(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Byte offset of the start of every line (a final empty line after a trailing newline does not count). */
function lineStarts(bytes: Uint8Array): number[] {
  const starts = bytes.length === 0 ? [] : [0];
  let i = bytes.indexOf(10);
  while (i !== -1 && i + 1 < bytes.length) {
    starts.push(i + 1);
    i = bytes.indexOf(10, i + 1);
  }
  return starts;
}

export function isMissing(e: unknown): boolean {
  return typeof e === "object" && e !== null && ["ENOENT", "FileNotFound", "EntryNotFound (FileSystemError)"].some((c) => (e as { code?: string }).code === c || String((e as { name?: string }).name).includes("EntryNotFound") || String((e as Error).message).includes("ENOENT"));
}

/** Cuts `bytes` to a UTF-8 boundary at the start and at the end so a slice never yields broken characters. */
function alignUtf8(bytes: Uint8Array, startsMidFile: boolean, endsMidFile: boolean): Uint8Array {
  let s = 0;
  let e = bytes.length;
  if (startsMidFile) while (s < e && (bytes[s]! & 0xc0) === 0x80) s++;
  if (endsMidFile) {
    let i = e - 1;
    let back = 0;
    while (i >= s && back < 4 && (bytes[i]! & 0xc0) === 0x80) { i--; back++; }
    if (i >= s) {
      const lead = bytes[i]!;
      const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
      if (e - i < need) e = i;
    }
  }
  return bytes.subarray(s, e);
}

export type PathVerdict = "ok" | "protected" | "outside";

/**
 * The one boundary every tool that returns or inspects workspace content goes through. A path is allowed only when
 * (1) the requested name is not a credential file, (2) its canonical location (symlinks, junctions, short names
 * resolved) is inside the canonical root, and (3) that canonical location is not a credential file either, so an
 * in-root alias of `.env` is refused like `.env`. Schemes without canonical paths (virtual workspaces) only get the
 * lexical rule. A missing target makes `check` throw the file system's own error. Check and use are separate calls,
 * so a link swapped in between is a residual race (docs/security.md).
 */
export interface ReadBoundary {
  check(segs: string[]): Promise<{ verdict: PathVerdict; uri: string; canonical: boolean }>;
}

export async function readBoundary(files: FileAccess, root: WorkspaceRoot): Promise<ReadBoundary> {
  const rootReal = await files.realpath(root.uri);
  return {
    async check(segs) {
      const uri = joinUri(root.uri, segs);
      await files.confine?.(uri, "read");
      if (isSensitivePath(segs)) return { verdict: "protected", uri, canonical: rootReal !== undefined };
      if (rootReal === undefined) return { verdict: "ok", uri, canonical: false };
      const real = await files.realpath(uri);
      if (real === undefined) return { verdict: "ok", uri, canonical: false };
      const inside = canonicalSegments(rootReal, real, files.caseInsensitive, files.pathSep);
      if (inside === undefined) return { verdict: "outside", uri, canonical: true };
      return { verdict: isSensitivePath(inside) ? "protected" : "ok", uri, canonical: true };
    },
  };
}

/** Throws the sanitized denial for a verdict other than `ok`. */
export function requireReadable(verdict: PathVerdict): void {
  if (verdict === "protected") throw new ProtocolError("InvalidRequest", SENSITIVE_MESSAGE);
  if (verdict === "outside") throw new ProtocolError("InvalidRequest", "path resolves outside the workspace root");
}

/** For listings: the paths that may be read. Anything protected, outside or unresolvable is skipped, never described. */
export async function isReadable(boundary: ReadBoundary, segs: string[]): Promise<boolean> {
  try {
    return (await boundary.check(segs)).verdict === "ok";
  } catch {
    return false;
  }
}

export async function readFile(files: FileAccess, roots: WorkspaceRoot[], args: ReadFileArgs, anchorView?: AnchorView): Promise<ToolResult> {
  const rootIndex = args.root ?? 0;
  const root = roots[rootIndex];
  if (!root) throw new ProtocolError("InvalidRequest", `no workspace root at index ${rootIndex}`);
  const segs = splitRelative(args.path);
  const uri = joinUri(root.uri, segs);
  const offset = args.offset ?? 0;
  const limit = Math.min(args.maxBytes ?? DEFAULT_MAX, HARD_MAX);

  // Canonical containment (defeats symlink / junction escapes). Virtual schemes only get the lexical check.
  const boundary = await readBoundary(files, root);
  let verdict;
  try {
    verdict = await boundary.check(segs);
  } catch (e) {
    if (isMissing(e)) throw new ProtocolError("InvalidRequest", "file not found");
    throw e;
  }
  requireReadable(verdict.verdict);
  let st;
  try {
    st = await files.stat(uri);
  } catch (e) {
    if (isMissing(e)) throw new ProtocolError("InvalidRequest", "file not found");
    throw new ProtocolError("Internal", "cannot stat file");
  }
  if (st.kind !== "file") throw new ProtocolError("InvalidRequest", "path is not a regular file");

  const open = files.openDocument(uri);
  let all: Uint8Array;
  let source: "editorBuffer" | "disk";
  if (open) {
    all = new TextEncoder().encode(open.text);
    source = "editorBuffer";
  } else {
    if (st.size > 64 * 1024 * 1024) throw new ProtocolError("InvalidRequest", "file is too large to read (limit 64 MiB)");
    try {
      all = await files.readDisk(uri);
    } catch (e) {
      if (isMissing(e)) throw new ProtocolError("InvalidRequest", "file not found");
      throw new ProtocolError("Internal", "cannot read file");
    }
    source = "disk";
  }
  const probe = all.subarray(0, 8000);
  if (probe.includes(0)) throw new ProtocolError("InvalidRequest", "file looks binary; only text files can be read");
  const total = all.byteLength;
  const starts = lineStarts(all);
  const common = {
    path: segs.join("/"),
    root: rootIndex,
    uri,
    source,
    dirty: open?.dirty ?? false,
    version: open?.version ?? null,
    revision: revisionOf(all),
    sizeBytes: total,
    lineCount: starts.length,
    containment: verdict.canonical ? "canonical" : "lexical",
  };
  const decode = (b: Uint8Array): string => new TextDecoder("utf-8", { fatal: false }).decode(b);

  if (args.startLine !== undefined || args.endLine !== undefined || args.anchors === true) {
    if (args.offset !== undefined) throw new ProtocolError("InvalidRequest", "use either offset or a line range, not both");
    if (args.anchors === true && !anchorView) throw new ProtocolError("UnsupportedCapability", "anchors need the native module, which is unavailable");
    const first = args.startLine ?? 1;
    if (first > Math.max(starts.length, 1)) throw new ProtocolError("InvalidRequest", `startLine ${first} is past the last line (${starts.length})`);
    const requestedLast = Math.min(args.endLine ?? first + DEFAULT_LINES - 1, starts.length);
    if (requestedLast < first && starts.length > 0) throw new ProtocolError("InvalidRequest", "endLine is before startLine");
    const begin = starts[first - 1] ?? 0;
    const lineEnd = (n: number): number => starts[n] ?? total;
    // Whole lines only; the budget never splits a line unless a single line alone exceeds it.
    let last = starts.length === 0 ? 0 : first;
    while (last < requestedLast && lineEnd(last + 1) - begin <= limit) last++;
    let slice = all.subarray(begin, lineEnd(last));
    let lineCut = false;
    if (slice.byteLength > limit) {
      slice = alignUtf8(slice.subarray(0, limit), false, true);
      lineCut = true;
    }
    const budgetStopped = last < requestedLast || lineCut;
    return {
      content: [{ type: "text", text: args.anchors === true && !lineCut ? anchorView!(decode(all), first, last) : decode(slice) }],
      structuredContent: {
        ...common,
        ...(args.anchors === true ? { anchored: !lineCut } : {}),
        startLine: starts.length === 0 ? 0 : first,
        endLine: last,
        returnedBytes: slice.byteLength,
        truncated: budgetStopped,
        ...(budgetStopped && !lineCut ? { nextStartLine: last + 1 } : {}),
        ...(lineCut ? { lineTruncated: true } : {}),
      },
    };
  }

  const slice = all.subarray(Math.min(offset, total), Math.min(offset + limit, total));
  const aligned = alignUtf8(slice, offset > 0, offset + limit < total);
  return {
    content: [{ type: "text", text: decode(aligned) }],
    structuredContent: {
      ...common,
      offset,
      returnedBytes: aligned.byteLength,
      truncated: offset + limit < total,
      ...(offset + limit < total ? { nextOffset: offset + aligned.byteLength } : {}),
    },
  };
}

export interface Target {
  root: WorkspaceRoot;
  rootIndex: number;
  segs: string[];
  uri: string;
  /** Path relative to the root, forward slashes. */
  rel: string;
  exists: boolean;
}

/**
 * Resolves a workspace-relative path to a URI for an operation that may create or change it. The canonical location
 * (symlinks and junctions resolved) of the target — or of its nearest existing ancestor when it does not exist yet —
 * must stay inside the canonical root. Check and use are separate steps, so a link swapped in between is a residual
 * race that is documented rather than hidden.
 */
export async function resolveTarget(files: FileAccess, roots: WorkspaceRoot[], rel: string, rootIndex = 0, mustExist = false): Promise<Target> {
  const root = roots[rootIndex];
  if (!root) throw new ProtocolError("InvalidRequest", `no workspace root at index ${rootIndex}`);
  const segs = splitRelative(rel);
  const uri = joinUri(root.uri, segs);
  // Credential files are never an operand of any path-based tool, by the requested name or by where a link really points.
  if (isSensitivePath(segs)) throw new ProtocolError("InvalidRequest", SENSITIVE_MESSAGE);
  await files.confine?.(uri, "any");
  const rootReal = await files.realpath(root.uri);
  let exists = true;
  try {
    await files.stat(uri);
  } catch (e) {
    if (!isMissing(e)) throw new ProtocolError("Internal", "cannot stat path");
    exists = false;
  }
  if (mustExist && !exists) throw new ProtocolError("InvalidRequest", "path not found");
  if (rootReal !== undefined) {
    // Walk up to the first ancestor that exists and verify where it really is.
    for (let n = segs.length; n >= 0; n--) {
      const probe = n === segs.length ? uri : n === 0 ? root.uri : joinUri(root.uri, segs.slice(0, n));
      let real: string | undefined;
      try {
        real = await files.realpath(probe);
      } catch (e) {
        if (isMissing(e)) continue;
        throw new ProtocolError("Internal", "cannot resolve path");
      }
      if (real !== undefined && !isInside(rootReal, real, files.caseInsensitive, files.pathSep)) {
        throw new ProtocolError("InvalidRequest", "path resolves outside the workspace root");
      }
      if (real !== undefined) {
        // The credential rule applies to where the path really lands: the canonical location of the nearest existing
        // ancestor plus the part that does not exist yet. A new `docs/id_rsa` under a link `docs -> .ssh` is `.ssh/id_rsa`.
        const inside = canonicalSegments(rootReal, real, files.caseInsensitive, files.pathSep);
        if (inside !== undefined && isSensitivePath([...inside, ...segs.slice(n)])) throw new ProtocolError("InvalidRequest", SENSITIVE_MESSAGE);
      }
      break;
    }
  }
  return { root, rootIndex, segs, uri, rel: segs.join("/"), exists };
}

/**
 * Resolves `target` again immediately before the file system is changed, so a link that appeared between the first check and
 * the change is seen. The path must still resolve inside the root, to a permitted location, and still exist (or not exist)
 * as it did. A link swapped in during the remaining instant stays a residual race (docs/concepts/security.md).
 */
export async function recheckTarget(files: FileAccess, roots: WorkspaceRoot[], target: Target): Promise<void> {
  const again = await resolveTarget(files, roots, target.rel, target.rootIndex, target.exists);
  if (again.exists !== target.exists) throw new ProtocolError("Conflict", "the path changed while the operation was being prepared");
}
