import { ProtocolError, type WorkspaceRoot } from "@codemcp/protocol";
import { SENSITIVE_MESSAGE, isInside, isSensitivePath, joinUri, splitRelative } from "./fsguard.js";

/** Everything the file tools need from the editor, injected so the logic is testable against real files. */
export interface FileAccess {
  /** Text of an open document, if the file is open (dirty or not). */
  openDocument(uri: string): { text: string; dirty: boolean; version: number } | undefined;
  readDisk(uri: string): Promise<Uint8Array>;
  stat(uri: string): Promise<{ size: number; kind: "file" | "directory" | "other" }>;
  /** Canonical filesystem path for `file:` URIs (symlinks resolved); undefined for other schemes. */
  realpath(uri: string): Promise<string | undefined>;
  /** Directory entries (names only). */
  list(uri: string): Promise<{ name: string; kind: "file" | "directory" | "other" }[]>;
  caseInsensitive: boolean;
  pathSep: string;
}

export interface ReadFileArgs {
  path: string;
  root?: number;
  offset?: number;
  maxBytes?: number;
}

export interface ToolResult {
  content: Record<string, unknown>[];
  structuredContent: Record<string, unknown>;
}

const DEFAULT_MAX = 262_144;
const HARD_MAX = 1_048_576;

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

export async function readFile(files: FileAccess, roots: WorkspaceRoot[], args: ReadFileArgs): Promise<ToolResult> {
  const rootIndex = args.root ?? 0;
  const root = roots[rootIndex];
  if (!root) throw new ProtocolError("InvalidRequest", `no workspace root at index ${rootIndex}`);
  const segs = splitRelative(args.path);
  if (isSensitivePath(segs)) throw new ProtocolError("InvalidRequest", SENSITIVE_MESSAGE);
  const uri = joinUri(root.uri, segs);
  const offset = args.offset ?? 0;
  const limit = Math.min(args.maxBytes ?? DEFAULT_MAX, HARD_MAX);

  // Canonical containment (defeats symlink / junction escapes). Virtual schemes only get the lexical check.
  const [rootReal, real] = await Promise.all([files.realpath(root.uri), files.realpath(uri).catch((e: unknown) => { if (isMissing(e)) throw new ProtocolError("InvalidRequest", "file not found"); throw e; })]);
  if (rootReal !== undefined && real !== undefined && !isInside(rootReal, real, files.caseInsensitive, files.pathSep)) {
    throw new ProtocolError("InvalidRequest", "path resolves outside the workspace root");
  }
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
  const slice = all.subarray(Math.min(offset, total), Math.min(offset + limit, total));
  const aligned = alignUtf8(slice, offset > 0, offset + limit < total);
  const text = new TextDecoder("utf-8", { fatal: false }).decode(aligned);
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      path: segs.join("/"),
      root: rootIndex,
      uri,
      source,
      dirty: open?.dirty ?? false,
      version: open?.version ?? null,
      sizeBytes: total,
      offset,
      returnedBytes: aligned.byteLength,
      truncated: offset + limit < total,
      containment: rootReal === undefined ? "lexical" : "canonical",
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
      break;
    }
  }
  return { root, rootIndex, segs, uri, rel: segs.join("/"), exists };
}
