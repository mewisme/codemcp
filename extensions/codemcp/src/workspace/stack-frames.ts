/**
 * Reads file positions out of pasted program output (stack traces, compiler errors). Pure text handling: no file is opened and
 * a parsed path grants nothing; `frameCandidates` only says which workspace files a frame could mean.
 */
import { fileURLToPath } from "node:url";
import type { WorkspaceRoot } from "@codemcp/protocol";
import { splitRelative } from "./fsguard.js";

export { stripVTControlCharacters as stripAnsi } from "node:util";

export interface StackFrame {
  file: string;
  line: number;
  column?: number;
  raw: string;
}

const MAX_FRAMES = 50;
const MAX_LINE = 2000;

/** Tried in order, first match wins. Every pattern is linear in the line length. */
const PATTERNS: readonly RegExp[] = [
  // Python
  /File "([^"]+)", line (\d{1,9})/,
  // Node, with and without a function name
  /^\s*at [^(]*\((.+):(\d{1,9}):(\d{1,9})\)\s*$/,
  /^\s*at (?:async )?(.+):(\d{1,9}):(\d{1,9})\s*$/,
  // Rust
  /--> (.+?):(\d{1,9}):(\d{1,9})/,
  /panicked at (?:'[^']*', )?(.+?):(\d{1,9}):(\d{1,9})/,
  // PHP trace, before the next pattern, which would take the `#0 ` as part of the name
  /^#\d{1,4} (.+?\.[A-Za-z0-9]{1,8})\((\d{1,9})\):/,
  // TypeScript, MSBuild and MSVC: file.ext(line,column), or file.ext(line): with the colon that keeps prose out
  /^\s*([^(]+\.[A-Za-z0-9]{1,8})\((\d{1,9})(?:,(\d{1,9})\)|\)(?=\s*:))/,
  // .NET at run time
  / in (.+):line (\d{1,9})\s*$/,
  // PHP message
  /\bin (.+?) on line (\d{1,9})/,
  // file.ext:line[:column], starting at a token boundary; the required extension keeps clock times and URL hosts out.
  /(?<![^\s'"(<[=,])((?:file:\/\/\/?)?(?:[A-Za-z]:)?[^\s:'"()<>[\]]+\.[A-Za-z][A-Za-z0-9]{0,7}):(\d{1,9})(?::(\d{1,9}))?/,
];

export function parseFrames(text: string): StackFrame[] {
  const frames: StackFrame[] = [];
  const seen = new Set<string>();
  const python = text.includes("Traceback (most recent call last)");
  for (const raw of text.split(/\r?\n/)) {
    if (raw.length > MAX_LINE) continue;
    for (const pattern of PATTERNS) {
      const m = pattern.exec(raw);
      if (!m) continue;
      const file = m[1]!;
      const line = Number(m[2]);
      const key = `${file}:${line}`;
      if (line > 0 && !seen.has(key)) {
        seen.add(key);
        frames.push({ file, line, ...(m[3] ? { column: Number(m[3]) } : {}), raw: raw.trim() });
      }
      break;
    }
    // A Python traceback lists the innermost frame last, so all of it has to be read before the limit applies.
    if (!python && frames.length >= MAX_FRAMES) break;
  }
  return python ? frames.reverse().slice(0, MAX_FRAMES) : frames;
}

/** The line that names the error. */
export function headline(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  if (text.includes("Traceback (most recent call last)")) return lines.at(-1) ?? "";
  // Node prints the failing source line before the message, so a line that starts like `TypeError: …` wins over a mention.
  return lines.find((l) => /^(?:Uncaught )?[\w.$]*(?:Error|Exception)\b[^:]*:/.test(l)) ?? lines.find((l) => /error|exception|panic|fatal/i.test(l)) ?? lines[0] ?? "";
}

/**
 * The end of a path that a workspace file must have when a frame names it without the directories above: the relative path as
 * printed, or for a JVM frame (`at com.acme.Main.run(Main.java:14)`) the package directories and the file. Undefined for an
 * absolute path or a URI: that file was named exactly, and a namesake elsewhere is not it.
 */
export function nameSuffix(frame: StackFrame): string | undefined {
  const path = frame.file.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (/^(?:[A-Za-z][\w+.-]*:|\/)/.test(path) || path.split("/").includes("..") || /[*?{}[\]]/.test(path)) return undefined;
  if (!path.includes("/") && /\.(?:java|kt|scala|groovy)$/.test(path)) {
    const qualified = /^at (?:[\w.@-]*\/){0,2}([\w$.<>]+)\([^()]*\)/.exec(frame.raw)?.[1];
    // The last two parts are the class and the method; what is before them is the package.
    if (qualified) return [...qualified.split(".").slice(0, -2), path].join("/");
  }
  return path;
}

/** The workspace-relative files a frame's path could mean; empty when it lies outside every root. */
export function frameCandidates(file: string, roots: WorkspaceRoot[], caseInsensitive: boolean): { root: number; path: string }[] {
  let path = file;
  if (path.startsWith("file://")) {
    try {
      path = decodeURIComponent(path.slice("file://".length)).replace(/^\/(?=[A-Za-z]:)/, "");
    } catch {
      return [];
    }
  }
  path = path.replace(/\\/g, "/").replace(/^\.\//, "");
  let below: { root: number; rel: string }[];
  if (/^(?:[A-Za-z]:)?\//.test(path)) {
    const fold = (s: string): string => (caseInsensitive ? s.toLowerCase() : s);
    // Nested folders both contain the file: the most specific one owns it.
    below = roots.flatMap((r) => {
      if (!r.uri.startsWith("file:")) return [];
      const base = fileURLToPath(r.uri).replace(/\\/g, "/").replace(/\/+$/, "") + "/";
      return fold(path).startsWith(fold(base)) ? [{ root: r.index, rel: path.slice(base.length) }] : [];
    }).sort((a, b) => a.rel.length - b.rel.length);
  } else {
    below = roots.map((r) => ({ root: r.index, rel: path }));
  }
  return below.flatMap((c) => {
    try {
      return [{ root: c.root, path: splitRelative(c.rel).join("/") }];
    } catch {
      return [];
    }
  });
}
