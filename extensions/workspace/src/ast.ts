import { ProtocolError, type WorkspaceRoot } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import type { OutlineItem } from "./editor-api.js";
import type { NativeApi } from "./native.js";
import { resolveTarget, type ToolResult } from "./files.js";
import { isSensitivePath, splitRelative } from "./fsguard.js";

/** Syntax-aware queries implemented by the native module (`crates/ast`). */
export interface AstApi {
  languageFor(path: string): string | null;
  search(language: string, source: string, pattern: string, maxResults: number, maxSnippetChars: number): string;
  outline(language: string, source: string, maxResults: number): string;
  rewrite(language: string, source: string, pattern: string, replacement: string, maxResults: number): string;
}

/** Adapts the native module to [`AstApi`]; undefined when the module is unavailable or too old to have it. */
export function astOf(api: NativeApi | undefined): AstApi | undefined {
  if (!api || typeof api.astSearch !== "function") return undefined;
  return {
    languageFor: (path) => api.astLanguageForPath(path),
    search: (l, s, p, m, n) => api.astSearch(l, s, p, m, n),
    outline: (l, s, m) => api.astOutline(l, s, m),
    rewrite: (l, s, p, r, m) => api.astRewrite(l, s, p, r, m),
  };
}

const MAX_FILE_BYTES = 1_048_576;
const MAX_FILES = 2000;
const LANGUAGES = ["rust", "typescript", "tsx", "javascript", "python", "go", "json"];

/** Native errors carry a JSON `{code,message}` reason; anything else is internal and is not echoed (it may hold source text). */
function nativeError(e: unknown): ProtocolError {
  try {
    const j = JSON.parse((e as Error).message) as { code?: string; message?: string };
    if (j.code === "InvalidRequest" || j.code === "UnsupportedCapability") return new ProtocolError(j.code, j.message ?? "request refused");
  } catch { /* not ours */ }
  return new ProtocolError("Internal", "structural query failed");
}

function need(c: ToolCtx): AstApi {
  if (!c.ast) throw new ProtocolError("UnsupportedCapability", "structural search needs the native module, which is unavailable");
  return c.ast;
}

async function sourceOf(c: ToolCtx, uri: string): Promise<string | undefined> {
  const open = c.files.openDocument(uri);
  if (open) return open.text;
  try {
    const st = await c.files.stat(uri);
    if (st.kind !== "file" || st.size > MAX_FILE_BYTES) return undefined;
    const bytes = await c.files.readDisk(uri);
    return bytes.subarray(0, 8000).includes(0) ? undefined : new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}

const fileUri = (root: WorkspaceRoot, rel: string): string => `${root.uri.replace(/\/+$/, "")}/${rel.split("/").map(encodeURIComponent).join("/")}`;

/** `ast_search`: structural matches of a code pattern in one file or in the files matching a glob. */
export async function astSearch(a: Record<string, unknown>, c: ToolCtx): Promise<ToolResult> {
  const ast = need(c);
  const pattern = typeof a["pattern"] === "string" ? a["pattern"] : "";
  const rootIdx = typeof a["root"] === "number" ? a["root"] : 0;
  const root = c.roots[rootIdx];
  if (!root) throw new ProtocolError("InvalidRequest", "no such workspace root");
  const only = typeof a["language"] === "string" ? a["language"] : undefined;
  if (only !== undefined && !LANGUAGES.includes(only)) throw new ProtocolError("InvalidRequest", `language must be one of ${LANGUAGES.join(", ")}`);
  const max = typeof a["maxResults"] === "number" ? a["maxResults"] : 100;

  let candidates: string[];
  if (typeof a["path"] === "string") {
    candidates = [(await resolveTarget(c.files, c.roots, a["path"], rootIdx, true)).rel];
  } else {
    const glob = typeof a["glob"] === "string" ? a["glob"] : "**/*";
    if (glob.includes("\\") || glob.startsWith("/") || glob.includes("..")) throw new ProtocolError("InvalidRequest", "glob must be relative without '..' or backslashes");
    candidates = await c.editor.findFiles(root, glob, MAX_FILES);
  }

  const matches: Record<string, unknown>[] = [];
  const unsupported = new Set<string>();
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
    if (isSensitivePath(splitRelative(rel))) { skipped++; continue; }
    const src = await sourceOf(c, fileUri(root, rel));
    if (src === undefined) { skipped++; continue; }
    let r: { matches: Record<string, unknown>[]; truncated: boolean; hasParseErrors: boolean };
    try {
      r = JSON.parse(ast.search(lang, src, pattern, max - matches.length + 1, 300)) as typeof r;
    } catch (e) {
      const err = nativeError(e);
      // A pattern that is invalid for one language is not invalid for the others: report it and go on when several languages are searched.
      if (err.code === "InvalidRequest" && /pattern/.test(err.message) && only === undefined && typeof a["path"] !== "string") { unsupported.add(lang); continue; }
      throw err;
    }
    scanned++;
    if (r.hasParseErrors) withErrors++;
    for (const m of r.matches) {
      if (matches.length >= max) { truncated = true; break; }
      matches.push({ path: rel, language: lang, ...m });
    }
    if (truncated || r.truncated) { truncated = true; break; }
  }
  const structured = { root: rootIdx, pattern, matches, count: matches.length, scannedFiles: scanned, skippedFiles: skipped, filesWithParseErrors: withErrors, patternInvalidFor: [...unsupported], truncated };
  return { content: [{ type: "text", text: JSON.stringify(structured, null, 2) }], structuredContent: structured };
}

/** The language server's outline, or the bundled grammar's when no provider answers; absent only when neither can. */
export async function outlineOf(c: ToolCtx, uri: string, rel: string): Promise<{ outline: OutlineItem[]; source: string; hasParseErrors?: boolean }> {
  const provided = await c.editor.documentSymbols(uri);
  if (provided.length > 0) return { outline: provided, source: "documentSymbolProvider" };
  const lang = c.ast?.languageFor(rel);
  if (c.ast && lang) {
    const src = await sourceOf(c, uri);
    if (src !== undefined) {
      try {
        const r = JSON.parse(c.ast.outline(lang, src, 2000)) as { symbols: OutlineItem[]; hasParseErrors: boolean };
        return { outline: r.symbols, source: `ast:${lang}`, hasParseErrors: r.hasParseErrors };
      } catch { /* fall through to unavailable */ }
    }
  }
  return { outline: [], source: "unavailable" };
}
