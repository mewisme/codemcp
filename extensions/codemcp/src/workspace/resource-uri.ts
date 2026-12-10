import { ProtocolError } from "@codemcp/protocol";

/**
 * The `codemcp://` reference grammar. A reference is a NAME: it grants nothing, is never percent-decoded, never fetched
 * and never handed to the operating system. Rust (`crates/mcp/src/registry.rs`) applies the same grammar to the native
 * `resources/read`; `test/resources-parity.test.ts` keeps both in step.
 */
export const MAX_URI = 256;
const SEGMENT = /^[A-Za-z0-9._:-]{1,128}$/;
const SCHEME = "codemcp://";

const bad = (m: string): ProtocolError => new ProtocolError("InvalidRequest", m);

export interface ParsedUri {
  /** First path component (`skills`, `git`, ...); empty for the root index `codemcp://`. */
  kind: string;
  segments: string[];
}

/** Splits and validates a reference. Percent signs, queries, fragments, backslashes, `@` and control characters are refused outright. */
export function parseResourceUri(uri: string): ParsedUri {
  if (uri.length === 0 || uri.length > MAX_URI) throw bad(`a resource URI is at most ${MAX_URI} characters`);
  if (uri === SCHEME) return { kind: "", segments: [] };
  const m = /^codemcp:\/\/([a-z]+)(?:\/(.+))?$/.exec(uri);
  if (!m) throw bad("resource URIs look like codemcp://<kind>/<path>; see resource_list");
  if (/[%?#\\@]/.test(uri) || [...uri].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) throw bad("resource URIs cannot contain %, ?, #, \\, @ or control characters");
  const segments = m[2] === undefined ? [] : m[2].split("/");
  if (segments.some((s) => !SEGMENT.test(s) || s === "." || s === "..")) throw bad("a resource URI segment is empty or not a plain name");
  return { kind: m[1]!, segments };
}

/** One compiled part of a template: a literal segment, `{name}` (one segment) or `{+name}` (one or more trailing segments). */
type Part = { lit: string } | { param: string; rest: boolean };

export interface Template {
  readonly source: string;
  readonly kind: string;
  readonly parts: readonly Part[];
}

/** Compiles `codemcp://kind/lit/{param}/{+rest}`. A throw here is a programming error caught at module load. */
export function compileTemplate(source: string): Template {
  if (source === SCHEME) return { source, kind: "", parts: [] };
  if (!source.startsWith(SCHEME)) throw new Error(`template ${source} is not a codemcp:// URI`);
  const [kind, ...rest] = source.slice(SCHEME.length).split("/");
  if (kind === undefined || !/^[a-z]+$/.test(kind)) throw new Error(`template ${source} has no plain kind`);
  const parts = rest.map((p, i): Part => {
    const m = /^\{(\+?)([a-zA-Z][a-zA-Z0-9]*)\}$/.exec(p);
    if (m) {
      if (m[1] === "+" && i !== rest.length - 1) throw new Error(`template ${source}: {+x} must be last`);
      return { param: m[2]!, rest: m[1] === "+" };
    }
    if (!SEGMENT.test(p)) throw new Error(`template ${source}: bad literal ${p}`);
    return { lit: p };
  });
  return { source, kind, parts };
}

/** Anchored match of already validated segments; the parameters it returns are routing values, never authority. */
export function matchTemplate(t: Template, p: ParsedUri): Record<string, string> | undefined {
  if (t.kind !== p.kind) return undefined;
  const out: Record<string, string> = {};
  for (let i = 0; i < t.parts.length; i++) {
    const part = t.parts[i]!;
    if ("lit" in part) {
      if (p.segments[i] !== part.lit) return undefined;
    } else if (part.rest) {
      if (p.segments.length <= i) return undefined;
      out[part.param] = p.segments.slice(i).join("/");
      return out;
    } else {
      const s = p.segments[i];
      if (s === undefined) return undefined;
      out[part.param] = s;
    }
  }
  return p.segments.length === t.parts.length ? out : undefined;
}

/** Whether two templates could match the same URI (used to reject ambiguous registrations). */
export function overlaps(a: Template, b: Template): boolean {
  if (a.kind !== b.kind) return false;
  const n = Math.max(a.parts.length, b.parts.length);
  for (let i = 0; i < n; i++) {
    const x = a.parts[i];
    const y = b.parts[i];
    if (x === undefined || y === undefined) return false;
    if (("param" in x && x.rest) || ("param" in y && y.rest)) return true;
    if ("lit" in x && "lit" in y && x.lit !== y.lit) return false;
  }
  return true;
}
