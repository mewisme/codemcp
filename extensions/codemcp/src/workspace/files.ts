import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { ProtocolError, type WorkspaceRoot } from "@codemcp/protocol";
import { SENSITIVE_MESSAGE, canonicalSegments, isInside, isSensitivePath, joinUri, splitRelative } from "./fsguard.js";

export interface OpenDocument {
  text: string;
  dirty: boolean;
  version: number;
  /** The encoding the editor reads the file in, where it tells (VS Code 1.100 and later). */
  encoding?: string | undefined;
}

/** Everything the file tools need from the editor, injected so the logic is testable against real files. */
export interface FileAccess {
  /** Text of an open document, if the file is open (dirty or not). It may be older than the disk: tools read through {@link currentText}. */
  openDocument(uri: string): OpenDocument | undefined;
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
const HARD_MAX = 524_288;
/**
 * Most bytes a returned text may take as JSON: escapes and anchors can make a page several times larger than the file's
 * bytes, and the whole result, an outline included, has to fit one frame (`MAX_FRAME_BYTES`).
 */
const MAX_JSON_BYTES = 655_360;
/** Lines returned by a line-range read that names no end. */
const DEFAULT_LINES = 2000;
/** Characters an anchor (`LINE#HASH|`) adds to a line besides the digits of its number. */
const ANCHOR_CHARS = 6;

/**
 * Identifies a text: later edits can prove they act on what the caller saw. It is always taken of the text without a byte
 * order mark (as a string or as its UTF-8 bytes), never of raw file bytes, so a file has one revision, open or closed.
 */
export function revisionOf(text: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/** The text in a file's bytes, as UTF-8 without a byte order mark. `lossy`: the bytes are not UTF-8, so characters were replaced. */
export function decodeBytes(raw: Uint8Array): { bytes: Uint8Array; lossy: boolean } {
  const bytes = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw;
  return isUtf8(bytes) ? { bytes, lossy: false } : { bytes: new TextEncoder().encode(utf8Text(bytes)), lossy: true };
}

/** Decodes without dropping a leading U+FEFF: {@link decodeBytes} has already removed the byte order mark. */
const utf8Text = (bytes: Uint8Array): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

const looksBinary = (raw: Uint8Array): boolean => raw.subarray(0, 8000).includes(0);

/** The text the editor holds for `disk` once it has loaded it: a file that mixes line endings gets the dominant one everywhere. */
function asLoaded(disk: string): string {
  const crlf = disk.match(/\r\n/g)?.length ?? 0;
  const cr = (disk.match(/\r/g)?.length ?? 0) - crlf;
  if (cr === 0 && crlf === 0) return disk;
  const lf = (disk.match(/\n/g)?.length ?? 0) - crlf;
  const eol = cr + crlf > (cr + crlf + lf) / 2 ? "\r\n" : "\n";
  return cr === 0 && (eol === "\n" ? crlf : lf) === 0 ? disk : disk.replace(/\r\n|\r|\n/g, eol);
}

export interface CurrentText {
  /** The text as UTF-8 bytes, without a byte order mark. */
  bytes: Uint8Array;
  text(): string;
  /** The open document this text is from; undefined when it is from the disk. */
  open: OpenDocument | undefined;
  /** The file's bytes are not UTF-8 and nothing decoded them properly: the text holds replacement characters. */
  lossy: boolean;
  /** An open document without unsaved changes holds an older text than the disk; this is the text of the disk. */
  stale: boolean;
}

/**
 * What a file holds now: unsaved text in the editor wins, else the disk. A document without unsaved changes is compared with
 * the disk, as the editor loads a change made by a command only when its file watcher reports it, which can be later than the
 * next call or never. Throws the file system's error for a file that is neither open nor readable; undefined for a binary file.
 */
export async function currentText(files: FileAccess, uri: string): Promise<CurrentText | undefined> {
  const before = files.openDocument(uri);
  const fromDocument = (open: OpenDocument, lossy: boolean): CurrentText => ({ bytes: new TextEncoder().encode(open.text), text: () => open.text, open, lossy, stale: false });
  // Replacement characters come from a failed decode only if the bytes on disk really are not UTF-8.
  if (before?.dirty === true && !before.text.includes("\uFFFD")) return fromDocument(before, false);
  let raw: Uint8Array;
  try {
    raw = await files.readDisk(uri);
  } catch (e) {
    if (before) return fromDocument(before, false);
    throw e;
  }
  // The document as it is after the read: it may have been loaded again meanwhile.
  const open = files.openDocument(uri);
  if (open) {
    const other = open.encoding !== undefined && !/^utf-?8/i.test(open.encoding);
    if (looksBinary(raw)) return fromDocument(open, false);
    const disk = decodeBytes(raw);
    if (disk.lossy) return fromDocument(open, open.text.includes("\uFFFD"));
    if (open.dirty || other) return fromDocument(open, false);
    const text = utf8Text(disk.bytes);
    return text === open.text || asLoaded(text) === open.text ? fromDocument(open, false) : { bytes: disk.bytes, text: () => text, open: undefined, lossy: false, stale: true };
  }
  if (looksBinary(raw)) return undefined;
  const { bytes, lossy } = decodeBytes(raw);
  return { bytes, text: () => utf8Text(bytes), open: undefined, lossy, stale: false };
}

/** How long an edit waits for the editor to load a file that something else changed on disk. */
const RELOAD_WAIT_MS = 2000;
const RELOAD_POLL_MS = 50;

/** {@link currentText} to compute an edit from. Refuses text the editor could not decode, and a document that stays older than the disk. */
export async function editableText(files: FileAccess, uri: string, signal?: AbortSignal): Promise<CurrentText> {
  const until = Date.now() + RELOAD_WAIT_MS;
  for (;;) {
    const now = await currentText(files, uri);
    if (now === undefined) throw new ProtocolError("InvalidRequest", "file looks binary; only text files can be edited");
    if (now.lossy) throw new ProtocolError("InvalidRequest", "file is not UTF-8 text; an edit would destroy its other characters. Nothing was changed: open the file in the editor in its real encoding first, or convert it to UTF-8");
    if (!now.stale) return now;
    if (signal?.aborted) throw new ProtocolError("Cancelled", "cancelled");
    if (Date.now() >= until) throw new ProtocolError("Conflict", "the file changed on disk and the editor still holds the old text, so an edit would undo that change; nothing was changed. Try again, or have the user close or revert the file in the editor");
    await new Promise((r) => setTimeout(r, RELOAD_POLL_MS));
  }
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

/** Bytes that UTF-8 text byte `b` takes in a JSON string. */
const jsonByte = (b: number): number => (b === 0x22 || b === 0x5c ? 2 : b >= 0x20 ? 1 : b === 0x0a || b === 0x0d || b === 0x09 || b === 0x08 || b === 0x0c ? 2 : 6);

const isContinuation = (b: number | undefined): boolean => b !== undefined && (b & 0xc0) === 0x80;

/**
 * Where a page of `bytes` (valid UTF-8) ends that starts at the character at `start`: at most `limit` bytes and
 * {@link MAX_JSON_BYTES} of JSON further, never inside a character, and always at least one character on.
 */
function pageEnd(bytes: Uint8Array, start: number, limit: number): number {
  const last = Math.min(start + limit, bytes.length);
  let end = start;
  for (let json = 0; end < last; end++) {
    json += jsonByte(bytes[end]!);
    if (json > MAX_JSON_BYTES) break;
  }
  while (end > start && isContinuation(bytes[end])) end--;
  if (end === start && start < bytes.length) do end++; while (isContinuation(bytes[end]));
  return end;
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

  if (st.size > 64 * 1024 * 1024 && !files.openDocument(uri)) throw new ProtocolError("InvalidRequest", "file is too large to read (limit 64 MiB)");
  let current: CurrentText | undefined;
  try {
    current = await currentText(files, uri);
  } catch (e) {
    if (isMissing(e)) throw new ProtocolError("InvalidRequest", "file not found");
    throw new ProtocolError("Internal", "cannot read file");
  }
  if (!current || looksBinary(current.bytes)) throw new ProtocolError("InvalidRequest", "file looks binary; only text files can be read");
  const { bytes: all, open } = current;
  const total = all.byteLength;
  const starts = lineStarts(all);
  const common = {
    path: segs.join("/"),
    root: rootIndex,
    uri,
    source: open ? "editorBuffer" : "disk",
    dirty: open?.dirty ?? false,
    version: open?.version ?? null,
    revision: revisionOf(all),
    ...(current.lossy ? { lossy: true } : {}),
    sizeBytes: total,
    lineCount: starts.length,
    containment: verdict.canonical ? "canonical" : "lexical",
  };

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
    const jsonOf = (n: number): number => {
      let size = args.anchors === true ? String(n).length + ANCHOR_CHARS : 0;
      for (let i = starts[n - 1]!; i < lineEnd(n); i++) size += jsonByte(all[i]!);
      return size;
    };
    let last = starts.length === 0 ? 0 : first;
    let json = last === 0 ? 0 : jsonOf(last);
    const lineCut = last > 0 && (lineEnd(last) - begin > limit || json > MAX_JSON_BYTES);
    while (!lineCut && last < requestedLast && lineEnd(last + 1) - begin <= limit) {
      json += jsonOf(last + 1);
      if (json > MAX_JSON_BYTES) break;
      last++;
    }
    const slice = all.subarray(begin, lineCut ? pageEnd(all, begin, limit) : lineEnd(last));
    const budgetStopped = last < requestedLast || lineCut;
    return {
      content: [{ type: "text", text: args.anchors === true && !lineCut ? anchorView!(utf8Text(all), first, last) : utf8Text(slice) }],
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

  // A page starts and ends between characters, so pages read one after the other are the file: `offset` says where this one starts.
  let start = Math.min(offset, total);
  while (isContinuation(all[start])) start++;
  const end = pageEnd(all, start, limit);
  return {
    content: [{ type: "text", text: utf8Text(all.subarray(start, end)) }],
    structuredContent: {
      ...common,
      offset: Math.max(offset, start),
      returnedBytes: end - start,
      truncated: end < total,
      ...(end < total ? { nextOffset: end } : {}),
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
  /** Segments of where the path really is (links and short names resolved) below the real root; undefined without canonical paths. */
  canonical?: string[] | undefined;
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
  let canonical: string[] | undefined;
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
        if (inside !== undefined) canonical = [...inside, ...segs.slice(n)];
        if (canonical !== undefined && isSensitivePath(canonical)) throw new ProtocolError("InvalidRequest", SENSITIVE_MESSAGE);
      }
      break;
    }
  }
  return { root, rootIndex, segs, uri, rel: segs.join("/"), exists, canonical };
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
