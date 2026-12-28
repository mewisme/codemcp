import { ProtocolError } from "@codemcp/protocol";

/**
 * Lexical containment rules for workspace-relative paths. Everything that could address something outside the root
 * (or be interpreted differently by another layer) is rejected before any filesystem call; symlink escapes are
 * checked separately against canonical paths.
 */
/**
 * Files that hold credentials. MCP clients (including remote ones behind a tunnel) are never handed their content by the
 * read tools: the user can still open them in the editor, or approve an explicit command. This is a safety net against
 * accidental exposure, not a guarantee: a shell command, once approved, can read anything the user can.
 */
export function isSensitivePath(segs: string[]): boolean {
  const lower = segs.map((s) => s.toLowerCase());
  const name = lower[lower.length - 1] ?? "";
  const dirs = lower.slice(0, -1);
  if (name === ".env" || (name.startsWith(".env.") && !/\.(example|sample|template|dist|defaults)$/.test(name))) return true;
  if ([".npmrc", ".pypirc", ".netrc", ".git-credentials", ".dockercfg", "credentials.json", "secrets.json"].includes(name)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)/.test(name)) return true;
  if (/\.(pem|key|p12|pfx|kdbx|ppk|jks|keystore)$/.test(name)) return true;
  if (dirs.includes(".ssh") || dirs.includes(".gnupg")) return true;
  if (dirs.includes(".aws") && (name === "credentials" || name === "config")) return true;
  // Also the configuration of submodules (`.git/modules/<name>/config`) and of worktrees.
  if (dirs.includes(".git") && (name === "config" || name === "config.worktree")) return true;
  return false;
}

const PROTECTED_DIRECTORIES = [".ssh", ".gnupg", ".aws", ".git"];

/** A directory whose name is what makes files in it credential files: under another name they would be readable. */
export function isProtectedDirectory(segs: readonly string[]): boolean {
  return PROTECTED_DIRECTORIES.includes(segs.at(-1)?.toLowerCase() ?? "");
}

/** Whether moving `from` to `to` takes something out of a Git directory, where the names of its configuration files are protected. */
export function leavesGitDirectory(from: readonly string[], to: readonly string[]): boolean {
  const inGit = (segs: readonly string[]): boolean => segs.some((s) => s.toLowerCase() === ".git");
  return inGit(from) && !inGit(to);
}

export const PROTECTED_DIRECTORY_MESSAGE = "this directory holds credentials or Git data; CodeMCP does not move or delete it. Do it yourself outside CodeMCP.";

export const SENSITIVE_MESSAGE = "this file holds credentials; CodeMCP does not return it to MCP clients. Open it in the editor yourself.";

/** The rules that hold for the text as given and again for every decoded form of it. */
function assertPlainShape(text: string): void {
  const bad = (m: string) => new ProtocolError("InvalidRequest", m);
  if (text.length === 0 || text.length > 4096) throw bad("path length is out of range");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) throw bad("path contains control characters");
  if (text.includes("\\")) throw bad("backslashes are not allowed; use forward slashes");
  if (text.startsWith("/") || /^[A-Za-z]:/.test(text) || text.startsWith("~")) throw bad("path must be relative to a workspace root");
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(text)) throw bad("URIs are not accepted; use a path relative to a workspace root");
}

export function splitRelative(rel: string): string[] {
  const bad = (m: string) => new ProtocolError("InvalidRequest", m);
  assertPlainShape(rel);
  // Percent-encoding is decoded (at most three layers) and the result is judged by the same rules as the input: a decoded
  // form can hide a control character, a separator, a drive or a leading slash that the encoded form did not show.
  let decoded = rel;
  for (let i = 0; i < 3 && /%[0-9a-fA-F]{2}/.test(decoded); i++) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      throw bad("invalid percent-encoding in path");
    }
    assertPlainShape(decoded);
  }
  // Still encoded after the last layer: another decoder further on would read it differently.
  if (/%[0-9a-fA-F]{2}/.test(decoded)) throw bad("percent-encoding nested too deeply in path");
  const segs = decoded.split("/");
  for (const s of segs) {
    if (s === ".." || s === ".") throw bad("path traversal is not allowed");
    if (s === "") throw bad("empty path segment");
  }
  // On Windows, trailing dots/spaces and reserved device names alias other files.
  for (const s of segs) {
    if (/[. ]$/.test(s)) throw bad("path segment ends with a dot or space");
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(s)) throw bad("reserved device name in path");
    if (/[<>:"|?*]/.test(s)) throw bad("path segment contains a reserved character");
  }
  return segs;
}

/**
 * Segments of a name Git reported, or undefined when the tools cannot address that file: Git tracks names (control characters,
 * reserved device names, percent escapes) that `splitRelative` refuses as input or reads as another name.
 */
export function reportedSegments(name: string): string[] | undefined {
  try {
    const segs = splitRelative(name);
    return segs.join("/") === name ? segs : undefined;
  } catch {
    return undefined;
  }
}

/** A folder URI without the slashes its path ends with, so that `/` and a relative path can follow. `scheme://authority` stays whole: a folder can be the root of its file system. */
export function folderBase(uri: string): string {
  const head = /^[^:/?#]+:\/\/[^/?#]*/.exec(uri)?.[0] ?? "";
  return head + uri.slice(head.length).replace(/\/+$/, "");
}

/** Joins a root URI (string form) and validated segments without any normalisation surprises. */
export function joinUri(rootUri: string, segs: readonly string[]): string {
  return `${folderBase(rootUri)}/${segs.map((s) => encodeURIComponent(s)).join("/")}`;
}

/**
 * Segments of `childReal` relative to `rootReal` (both canonical), or undefined when it is not inside. This is the
 * location the protected-file rule must be applied to as well: an in-root link named `notes.txt` that resolves to
 * `.env` is the credential file, whatever it is called.
 */
export function canonicalSegments(rootReal: string, childReal: string, caseInsensitive: boolean, sep: string): string[] | undefined {
  if (!isInside(rootReal, childReal, caseInsensitive, sep)) return undefined;
  const r = rootReal.replace(/[\\/]+$/, "");
  return childReal.slice(r.length).split(/[\\/]+/).filter((s) => s !== "");
}

/** True when `child` is `root` or inside it, comparing canonical filesystem paths. */
export function isInside(rootReal: string, childReal: string, caseInsensitive: boolean, sep: string): boolean {
  const norm = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const r = norm(rootReal).replace(/[\\/]+$/, "");
  const c = norm(childReal);
  return c === r || c.startsWith(r + sep);
}
