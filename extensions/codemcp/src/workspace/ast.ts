import { ProtocolError, type WorkspaceRoot } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import type { OutlineItem } from "./editor-api.js";
import type { AstCacheHandle, NativeApi } from "./native.js";
import { currentText, isReadable, readBoundary, resolveTarget, type ToolResult } from "./files.js";
import { joinUri, reportedSegments } from "./fsguard.js";

/** Syntax-aware queries implemented by the native module (`crates/ast`). */
export interface AstApi {
  languageFor(path: string): string | null;
  /** Canonical language name for a name or alias. */
  resolveLanguage(alias: string): string | null;
  /** `path` (root index and relative path) only lets the parse cache start from the previous version of the same file. */
  search(language: string, source: string, pattern: string, maxResults: number, maxSnippetChars: number, path?: string): string;
  outline(language: string, source: string, maxResults: number, path?: string): string;
  rewrite(language: string, source: string, pattern: string, replacement: string, maxResults: number, path?: string): string;
  grammarStatus(): GrammarReport;
  installGrammar(language: string, compressed: Uint8Array): GrammarState;
}

/** State of one language's grammar. */
export interface GrammarState {
  language: string;
  kind: "native" | "wasm";
  state: "linked" | "installed" | "notInstalled" | "invalid";
  file?: string;
  size?: number;
  sha256?: string;
}

export interface GrammarReport {
  /** Release of the pinned grammar assets. */
  release: string;
  grammars: GrammarState[];
}

/** Adapts the native module to [`AstApi`]; undefined when the module is unavailable or too old to have it. */
export function astOf(api: NativeApi | undefined, cache?: AstCacheHandle): AstApi | undefined {
  if (!api || typeof api.astSearch !== "function") return undefined;
  return {
    languageFor: (path) => api.astLanguageForPath(path),
    resolveLanguage: (alias) => api.astResolveLanguage(alias),
    search: (l, s, p, m, n, path) => (cache ? cache.search(l, s, p, m, n, path) : api.astSearch(l, s, p, m, n)),
    outline: (l, s, m, path) => (cache ? cache.outline(l, s, m, path) : api.astOutline(l, s, m)),
    rewrite: (l, s, p, r, m, path) => (cache ? cache.rewrite(l, s, p, r, m, path) : api.astRewrite(l, s, p, r, m)),
    grammarStatus: () => JSON.parse(api.astGrammarStatus()) as GrammarReport,
    installGrammar(language, compressed) {
      try {
        return JSON.parse(api.astGrammarInstall(language, compressed)) as GrammarState;
      } catch (e) {
        throw nativeError(e);
      }
    },
  };
}

const MAX_FILE_BYTES = 1_048_576;
const MAX_FILES = 2000;

/** Native errors carry a JSON `{code,message}` reason; anything else is internal and is not echoed (it may hold source text). */
function nativeError(e: unknown): ProtocolError {
  try {
    const j = JSON.parse((e as Error).message) as { code?: string; message?: string };
    if (j.code === "InvalidRequest" || j.code === "UnsupportedCapability") return new ProtocolError(j.code, j.message ?? "request refused");
  } catch { /* not ours */ }
  return new ProtocolError("Internal", "structural query failed");
}

/** A downloaded grammar that is not installed or not valid (as opposed to a refused request). */
export function isMissingGrammar(e: ProtocolError): boolean {
  return e.code === "UnsupportedCapability" && /grammar/.test(e.message);
}

/** The same error with what to do about it. */
export function missingGrammarError(e: ProtocolError): ProtocolError {
  return new ProtocolError("UnsupportedCapability", `${e.message}; install it with ast_grammar_install (see ast_grammars)`);
}

function need(c: ToolCtx): AstApi {
  if (!c.ast) throw new ProtocolError("UnsupportedCapability", "structural search needs the native module, which is unavailable");
  return c.ast;
}

/** Text of a file as it is now (an unsaved buffer wins); undefined when it is not a readable text file. */
export async function sourceOf(c: ToolCtx, uri: string): Promise<string | undefined> {
  try {
    if (!c.files.openDocument(uri)) {
      const st = await c.files.stat(uri);
      if (st.kind !== "file" || st.size > MAX_FILE_BYTES) return undefined;
    }
    return (await currentText(c.files, uri))?.text();
  } catch {
    return undefined;
  }
}

/** What a search says when the glob matches more files than it looks at. */
export const notAllSearched = (max: number): string => `only the first ${max} files of the glob were searched, so a missing match proves nothing; narrow glob`;

const fileUri = (root: WorkspaceRoot, rel: string): string => joinUri(root.uri, rel.split("/"));

/** `ast_search`: structural matches of a code pattern in one file or in the files matching a glob. */
export async function astSearch(a: Record<string, unknown>, c: ToolCtx): Promise<ToolResult> {
  const ast = need(c);
  const pattern = typeof a["pattern"] === "string" ? a["pattern"] : "";
  const rootIdx = typeof a["root"] === "number" ? a["root"] : 0;
  const root = c.roots[rootIdx];
  if (!root) throw new ProtocolError("InvalidRequest", "no such workspace root");
  const named = typeof a["language"] === "string" ? a["language"] : undefined;
  const only = named === undefined ? undefined : (ast.resolveLanguage(named) ?? undefined);
  if (named !== undefined && only === undefined) throw new ProtocolError("InvalidRequest", `no such language: ${named} (see ast_grammars)`);
  const max = typeof a["maxResults"] === "number" ? a["maxResults"] : 100;

  let candidates: string[];
  if (typeof a["path"] === "string") {
    candidates = [(await resolveTarget(c.files, c.roots, a["path"], rootIdx, true)).rel];
  } else {
    const glob = typeof a["glob"] === "string" ? a["glob"] : "**/*";
    if (glob.includes("\\") || glob.startsWith("/") || glob.includes("..")) throw new ProtocolError("InvalidRequest", "glob must be relative without '..' or backslashes");
    candidates = await c.editor.findFiles(root, glob, MAX_FILES + 1);
  }
  const filesTruncated = candidates.length > MAX_FILES;
  if (filesTruncated) candidates.length = MAX_FILES;

  const boundary = await readBoundary(c.files, root);
  const matches: Record<string, unknown>[] = [];
  const unsupported = new Set<string>();
  const missing = new Set<string>();
  let scanned = 0;
  let skipped = 0;
  let withErrors = 0;
  let truncated = false;
  for (const rel of candidates) {
    if (c.signal.aborted) throw new ProtocolError("Cancelled", "cancelled");
    const lang = ast.languageFor(rel);
    if (!lang || (only !== undefined && lang !== only)) {
      skipped++;
      continue;
    }
    // A name the path rules refuse (a reserved device name on another system) is one file less, not the end of the search.
    const segs = reportedSegments(rel);
    if (segs === undefined || !(await isReadable(boundary, segs))) { skipped++; continue; }
    const src = await sourceOf(c, fileUri(root, rel));
    if (src === undefined) { skipped++; continue; }
    let r: { matches: Record<string, unknown>[]; truncated: boolean; hasParseErrors: boolean };
    try {
      r = JSON.parse(ast.search(lang, src, pattern, max - matches.length + 1, 300, `${rootIdx}:${rel}`)) as typeof r;
    } catch (e) {
      const err = nativeError(e);
      if (isMissingGrammar(err)) {
        // A language whose grammar is not installed: named files fail clearly, a glob reports it and goes on.
        if (typeof a["path"] === "string") throw missingGrammarError(err);
        missing.add(lang);
        continue;
      }
      if (err.code !== "InvalidRequest" || typeof a["path"] === "string") throw err;
      if (/pattern/.test(err.message)) {
        // A pattern that is invalid for one language is not invalid for the others: report it and go on when several languages are searched.
        if (only !== undefined) throw err;
        unsupported.add(lang);
      } else {
        // This file could not be parsed or is too large; the others still can.
        skipped++;
      }
      continue;
    }
    scanned++;
    if (r.hasParseErrors) withErrors++;
    for (const m of r.matches) {
      if (matches.length >= max) { truncated = true; break; }
      matches.push({ path: rel, language: lang, ...m });
    }
    if (truncated || r.truncated) { truncated = true; break; }
  }
  const structured = { root: rootIdx, pattern, matches, count: matches.length, scannedFiles: scanned, skippedFiles: skipped, filesWithParseErrors: withErrors, patternInvalidFor: [...unsupported], missingGrammars: [...missing], truncated, filesTruncated, ...(filesTruncated ? { hint: notAllSearched(MAX_FILES) } : {}) };
  return { content: [{ type: "text", text: JSON.stringify(structured, null, 2) }], structuredContent: structured };
}

/** The language server's outline, or the bundled grammar's when no provider answers; absent only when neither can. */
export async function outlineOf(c: ToolCtx, uri: string, rel: string): Promise<{ outline: OutlineItem[]; source: string; hasParseErrors?: boolean; truncated?: boolean; missingGrammar?: string }> {
  const provided = await c.editor.documentSymbols(uri);
  if (provided.length > 0) return { outline: provided, source: "documentSymbolProvider" };
  const lang = c.ast?.languageFor(rel);
  if (c.ast && lang) {
    const src = await sourceOf(c, uri);
    if (src !== undefined) {
      try {
        const r = JSON.parse(c.ast.outline(lang, src, 2000, uri)) as { symbols: OutlineItem[]; hasParseErrors: boolean; truncated: boolean };
        return { outline: r.symbols, source: `ast:${lang}`, hasParseErrors: r.hasParseErrors, truncated: r.truncated };
      } catch (e) {
        const err = nativeError(e);
        if (isMissingGrammar(err)) return { outline: [], source: "unavailable", missingGrammar: lang };
      }
    }
  }
  return { outline: [], source: "unavailable" };
}
