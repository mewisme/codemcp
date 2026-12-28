import { ProtocolError, charBoundary, type ExecutionEnvelope } from "@codemcp/protocol";
import { isMissingGrammar, missingGrammarError, type AstApi } from "./ast.js";
import type { ToolCtx } from "./catalog.js";
import type { DocOutcome, FileEdit } from "./editor-api.js";
import { victimFor } from "./evict.js";
import { editableText, isReadable, readBoundary, resolveTarget, revisionOf, type ToolResult } from "./files.js";
import { containingRoots } from "./roots.js";
import { PATH_DENIED } from "./pathpolicy.js";
import { folderBase, isSensitivePath, joinUri, reportedSegments, splitRelative } from "./fsguard.js";
import type { NativeApi } from "./native.js";

/** Anchored edits, revisions and diffs implemented by the native module (`crates/edit`). */
export interface AnchoredResult {
  /** Replacements against the original text (UTF-16 offsets). */
  replacements: { start: number; end: number; newText: string }[];
  newText: string;
  linesAdded: number;
  linesRemoved: number;
}

export interface EditApi {
  anchoredView(text: string, first: number, last: number): string;
  diff(path: string, oldText: string, newText: string): string;
  applyAnchored(text: string, editsJson: string): AnchoredResult;
}

export function editOf(api: NativeApi | undefined): EditApi | undefined {
  if (!api || typeof api.editApplyAnchored !== "function") return undefined;
  return {
    anchoredView: (t, f, l) => api.editAnchoredView(t, f, l),
    diff: (p, o, n) => api.editDiff(p, o, n),
    applyAnchored(text, editsJson) {
      try {
        return JSON.parse(api.editApplyAnchored(text, editsJson)) as AnchoredResult;
      } catch (e) {
        throw nativeFailure(e);
      }
    },
  };
}

/** Native refusals carry a JSON `{code,message}`; anything else is internal and is not echoed. */
export function nativeFailure(e: unknown): ProtocolError {
  try {
    const j = JSON.parse((e as Error).message) as { code?: string; message?: string };
    if (j.code === "Conflict" || j.code === "InvalidRequest" || j.code === "UnsupportedCapability") return new ProtocolError(j.code, j.message ?? "request refused");
  } catch { /* not ours */ }
  return new ProtocolError("Internal", "edit computation failed");
}

const need = (c: ToolCtx): EditApi => {
  if (!c.edit) throw new ProtocolError("UnsupportedCapability", "anchored edits and previews need the native module, which is unavailable");
  return c.edit;
};

/** A file's text to compute an edit from; `version` is null for a file that is not open. */
export interface TextSnapshot {
  text: string;
  version: number | null;
  revision: string;
}

export async function snapshot(c: ToolCtx, uri: string): Promise<TextSnapshot> {
  const now = await editableText(c.files, uri, c.signal);
  return { text: now.text(), version: now.open?.version ?? null, revision: revisionOf(now.bytes) };
}

/** The revision of the text a document holds after an edit and its save, as `read_file` reports it. */
export const resultRevision = (out: DocOutcome): string => revisionOf(out.savedText ?? out.editedText);
export const CHANGED_ON_SAVE = " Saving changed the file further (for example a formatter): read it again before the next edit.";

/** `edit_lines`: edits validated against line anchors, applied through the editor. */
export async function editLines(a: Record<string, unknown>, c: ToolCtx): Promise<ToolResult> {
  const edit = need(c);
  const t = await resolveTarget(c.files, c.roots, typeof a["path"] === "string" ? a["path"] : "", typeof a["root"] === "number" ? a["root"] : 0, true);
  if (isSensitivePath(splitRelative(t.rel))) throw new ProtocolError("InvalidRequest", "credential files cannot be edited");
  const st = await c.files.stat(t.uri);
  if (st.kind !== "file") throw new ProtocolError("InvalidRequest", "path is not a regular file");
  const before = await snapshot(c, t.uri);
  if (typeof a["expectedRevision"] === "string" && a["expectedRevision"] !== before.revision) {
    throw new ProtocolError("Conflict", `the file changed since revision ${a["expectedRevision"].slice(0, 19)}…; read it again`);
  }
  if (typeof a["expectedVersion"] === "number" && a["expectedVersion"] !== before.version) {
    throw new ProtocolError("Conflict", `the document is at version ${String(before.version)}, not ${a["expectedVersion"]}; read it again before editing`);
  }
  const applied = edit.applyAnchored(before.text, JSON.stringify(a["edits"]));
  const save = a["save"] === true;
  const out = await c.editor.applyTextEdits(t.uri, applied.replacements, { baseText: before.text, expectedVersion: before.version ?? undefined, save });
  const saveFailed = save && out.saved !== true;
  return {
    content: [{ type: "text", text: `Edited ${t.rel}: ${a["edits"] instanceof Array ? a["edits"].length : 0} anchored edit(s), +${applied.linesAdded} -${applied.linesRemoved} lines; document version ${out.version}${out.dirty ? " (unsaved)" : ""}.${saveFailed ? " The save did NOT succeed: the change is applied in the editor but not written." : ""}${out.verified ? "" : " The editor's text differs from the intended result; read the file again."}${out.savedText === undefined ? "" : CHANGED_ON_SAVE}` }],
    structuredContent: { path: t.rel, root: t.rootIndex, applied: applied.replacements.length, linesAdded: applied.linesAdded, linesRemoved: applied.linesRemoved, revisionBefore: before.revision, revisionAfter: resultRevision(out), version: out.version, dirty: out.dirty, verified: out.verified, saved: save && !saveFailed, ...(saveFailed ? { saveFailed: true } : {}), ...(out.savedText === undefined ? {} : { changedOnSave: true }) },
  };
}

// ---- proposals ---------------------------------------------------------------------------------------------------

/** A proposal keeps the revision, not the text, of what it was planned on: applying it reads the text again. */
interface ProposalFile extends Omit<FileEdit, "baseText"> {
  rel: string;
  root: number;
  /** Revision of the text the edits were computed from. */
  revision: string;
  diff: string;
  newRevision: string;
}

interface Proposal {
  id: string;
  /** Who created it: only that caller (or that subagent run of it), in that activation, may read or apply it. */
  caller: string;
  agentId: string | undefined;
  generation: number;
  kind: string;
  createdAt: number;
  files: ProposalFile[];
  /** Runs after a successful apply (`saved`: the files were written); may return a note for the caller. */
  onApplied?: ((saved: boolean) => string | undefined) | undefined;
}

const TTL_MS = 10 * 60_000;
const MAX_PROPOSALS = 50;
const MAX_DIFF_CHARS = 20_000;
/** Most bytes all diffs of one reply take as JSON. A reply holds each of them twice and has to fit one frame, with a row per file. */
const MAX_DIFFS_JSON = 262_144;

/** In-memory edit proposals. They die with the workspace host, the activation or the clock. */
export class ProposalStore {
  private readonly items = new Map<string, Proposal>();
  private seq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  clock(): number {
    return this.now();
  }

  /** Any caller's proposal, for the user-facing approval prompt; never used by tool calls. */
  peek(id: string): Proposal | undefined {
    this.prune();
    return this.items.get(id);
  }

  create(env: ExecutionEnvelope, kind: string, files: ProposalFile[], onApplied?: Proposal["onApplied"]): Proposal {
    this.prune();
    while (this.items.size >= MAX_PROPOSALS) this.items.delete((victimFor(this.items.values(), { caller: env.callerId, agentId: env.agentId }, (p) => p) as Proposal).id);
    const id = `prop-${this.now().toString(36)}-${(++this.seq).toString(36)}`;
    const p: Proposal = { id, caller: env.callerId, agentId: env.agentId, generation: env.activationGeneration, kind, createdAt: this.now(), files, onApplied };
    this.items.set(id, p);
    return p;
  }

  /** The proposal for `env`'s caller, subagent run and activation; anything else looks like it does not exist. */
  get(env: ExecutionEnvelope, id: string): Proposal {
    this.prune();
    const p = this.items.get(id);
    if (!p || p.caller !== env.callerId || p.agentId !== env.agentId || p.generation !== env.activationGeneration) throw new ProtocolError("InvalidRequest", "no such edit proposal (it may have expired, or belong to another caller or workspace activation)");
    return p;
  }

  discard(id: string): void {
    this.items.delete(id);
  }

  clear(): void {
    this.items.clear();
  }

  get size(): number {
    return this.items.size;
  }

  private prune(): void {
    const cutoff = this.now() - TTL_MS;
    for (const [id, p] of this.items) if (p.createdAt < cutoff) this.items.delete(id);
  }
}

/** UTF-16 offset of a byte offset in `text`'s UTF-8 encoding. */
function utf16At(bytes: Uint8Array, byte: number): number {
  return new TextDecoder().decode(bytes.subarray(0, byte)).length;
}

export function applyOffsets(text: string, edits: FileEdit["edits"]): string {
  let out = "";
  let cursor = 0;
  for (const e of [...edits].sort((x, y) => x.start - y.start)) {
    out += text.slice(cursor, e.start) + e.newText;
    cursor = e.end;
  }
  return out + text.slice(cursor);
}

function describe(p: Proposal): ToolResult {
  let left = MAX_DIFFS_JSON;
  const shown = (diff: string): { diff: string; diffTruncated: boolean } => {
    const cut = diff.length > MAX_DIFF_CHARS;
    const part = cut ? diff.slice(0, charBoundary(diff, MAX_DIFF_CHARS)) + "\n… (diff truncated)" : diff;
    const size = Buffer.byteLength(JSON.stringify(part));
    if (size > left) return { diff: "", diffTruncated: true };
    left -= size;
    return { diff: part, diffTruncated: cut };
  };
  const files = p.files.map((f) => ({ path: f.rel, root: f.root, edits: f.edits.length, baseRevision: f.revision, resultRevision: f.newRevision, ...shown(f.diff) }));
  const structured = { proposalId: p.id, kind: p.kind, expiresInMs: TTL_MS, fileCount: files.length, editCount: files.reduce((n, f) => n + f.edits, 0), files, apply: "edit_apply" };
  const incomplete = files.filter((f) => f.diffTruncated).length;
  const rest = incomplete === 0 ? "" : ` The diffs of ${incomplete} file(s) are cut or left out here; codemcp://proposals/${p.id} has them complete.`;
  return { content: [{ type: "text", text: `Edit proposal ${p.id}: ${structured.editCount} edit(s) in ${files.length} file(s). Nothing has been changed; apply with edit_apply.${rest}\n\n${files.map((f) => f.diff).filter((d) => d !== "").join("\n")}` }], structuredContent: structured };
}

/**
 * Maps a URI that came from outside (a language server, an AST scan, a review fix) to a validated workspace target.
 * The URI must lie under one of the real roots as a plain relative path (no traversal, no encoded tricks, no query or
 * fragment, no reserved names), and its canonical location (symlinks and junctions resolved) must stay inside the
 * canonical root. A prefix match alone is never authority. Called again at apply time.
 */
async function containedTarget(c: ToolCtx, uri: string, preferred?: number): Promise<{ rel: string; root: number }> {
  const owners = containingRoots(c.roots, uri);
  const owner = owners.find((o) => o.root.index === preferred) ?? owners[0];
  if (!owner) throw new ProtocolError("InvalidRequest", "the edit touches a file outside the workspace roots");
  const tail = uri.slice(folderBase(owner.root.uri).length + 1);
  // a real "?" or "#" in a file name is always percent-encoded in a URI; a raw one is a query or fragment, never a path
  if (/[?#]/.test(tail)) throw new ProtocolError("InvalidRequest", "the edit touches a file outside the workspace roots (a URI with a query or fragment is not a path)");
  let t;
  try {
    t = await resolveTarget(c.files, c.roots, owner.rel, owner.root.index, false);
  } catch (e) {
    if (e instanceof ProtocolError && e.code === "InvalidRequest" && e.message !== PATH_DENIED) throw new ProtocolError("InvalidRequest", "the edit touches a file outside the workspace roots (or at a path that is not a plain relative path)");
    throw e;
  }
  return { rel: t.rel, root: t.rootIndex };
}

async function toProposalFiles(c: ToolCtx, edit: EditApi, files: FileEdit[], preferred?: number): Promise<ProposalFile[]> {
  const out: ProposalFile[] = [];
  for (const { baseText, ...f } of files) {
    const { rel: relPath, root } = await containedTarget(c, f.uri, preferred);
    if (isSensitivePath(splitRelative(relPath))) throw new ProtocolError("InvalidRequest", "the edit touches a credential file");
    const snap = await snapshot(c, f.uri);
    if (snap.text !== baseText) throw new ProtocolError("Conflict", `${relPath} changed while the edit was being prepared; try again`);
    const newText = applyOffsets(snap.text, f.edits);
    out.push({ ...f, expectedVersion: snap.version ?? f.expectedVersion, rel: relPath, root, revision: snap.revision, diff: edit.diff(relPath, snap.text, newText), newRevision: revisionOf(newText) });
  }
  return out;
}

/** Turns computed edits into a stored proposal with diffs; nothing is changed. */
export async function proposalFromEdits(c: ToolCtx, env: ExecutionEnvelope, kind: string, files: FileEdit[], onApplied?: Proposal["onApplied"]): Promise<ToolResult> {
  return describe(c.proposals.create(env, kind, await toProposalFiles(c, need(c), files), onApplied));
}

/** For the approval prompt: the files and COMPLETE diffs of a stored proposal (any caller: the user decides) and whether it is stale. */
export async function proposalDetail(c: ToolCtx, id: string): Promise<{ text: string; stale: boolean }> {
  const p = c.proposals.peek(id);
  if (!p) return { text: "This edit proposal no longer exists (it expired or the workspace changed), so applying it will fail.", stale: true };
  const stale: string[] = [];
  for (const f of p.files) {
    const now = await snapshot(c, f.uri).then((s) => s.revision, () => undefined);
    if (now !== f.revision) stale.push(f.rel);
  }
  const head = `${p.kind}: ${p.files.length} file(s) — ${p.files.map((f) => f.rel).join(", ")}`;
  const diffs = p.files.map((f) => f.diff).join("\n");
  return { text: `${stale.length > 0 ? `STALE: ${stale.join(", ")} changed since the preview; applying will be refused.\n` : ""}${head}\n\n${diffs}`, stale: stale.length > 0 };
}

/** Full text of a stored proposal (kind, files and complete diffs) for resource reads. */
export function proposalText(c: ToolCtx, env: ExecutionEnvelope, id: string): { text: string; expiresInMs: number } {
  const p = c.proposals.get(env, id);
  return { text: `Edit proposal ${p.id} (${p.kind}), ${p.files.length} file(s)\n\n${p.files.map((f) => f.diff).join("\n")}`, expiresInMs: Math.max(0, p.createdAt + TTL_MS - c.proposals.clock()) };
}

/** `lsp_rename`: the language server's rename as a proposal. */
export async function lspRename(a: Record<string, unknown>, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const edit = need(c);
  const t = await resolveTarget(c.files, c.roots, typeof a["path"] === "string" ? a["path"] : "", typeof a["root"] === "number" ? a["root"] : 0, true);
  const newName = typeof a["newName"] === "string" ? a["newName"] : "";
  const r = await c.editor.renameEdits(t.uri, Number(a["line"]), Number(a["column"]), newName);
  if (r.unsupported) throw new ProtocolError("UnsupportedCapability", r.unsupported);
  if (r.files.length === 0) throw new ProtocolError("InvalidRequest", "the language server offers no rename at this position");
  const files = await toProposalFiles(c, edit, r.files, typeof a["root"] === "number" ? a["root"] : undefined);
  return describe(c.proposals.create(env, "rename", files));
}

/** Most files of a glob one rewrite looks at, and the longest text it parses. */
const MAX_FILES = 2000;
const MAX_FILE_CHARS = 1_048_576;

/** `ast_rewrite`: a structural rewrite of one file or a glob as a proposal. */
export async function astRewrite(a: Record<string, unknown>, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const edit = need(c);
  const ast: AstApi | undefined = c.ast;
  if (!ast) throw new ProtocolError("UnsupportedCapability", "structural rewrite needs the native module, which is unavailable");
  const rootIdx = typeof a["root"] === "number" ? a["root"] : 0;
  const root = c.roots[rootIdx];
  if (!root) throw new ProtocolError("InvalidRequest", "no such workspace root");
  const named = typeof a["language"] === "string" ? a["language"] : undefined;
  const only = named === undefined ? undefined : (ast.resolveLanguage(named) ?? undefined);
  if (named !== undefined && only === undefined) throw new ProtocolError("InvalidRequest", `no such language: ${named} (see ast_grammars)`);
  const max = typeof a["maxResults"] === "number" ? a["maxResults"] : 200;
  let candidates: string[];
  if (typeof a["path"] === "string") candidates = [(await resolveTarget(c.files, c.roots, a["path"], rootIdx, true)).rel];
  else {
    const glob = typeof a["glob"] === "string" ? a["glob"] : "**/*";
    if (glob.includes("\\") || glob.startsWith("/") || glob.includes("..")) throw new ProtocolError("InvalidRequest", "glob must be relative without '..' or backslashes");
    candidates = await c.editor.findFiles(root, glob, MAX_FILES + 1);
  }
  const filesTruncated = candidates.length > MAX_FILES;
  if (filesTruncated) candidates.length = MAX_FILES;
  const files: FileEdit[] = [];
  let total = 0;
  let truncated = false;
  const missing = new Set<string>();
  const notes = { skippedNested: 0, skippedFiles: 0, filesWithParseErrors: 0, introducesParseErrors: [] as string[] };
  const boundary = await readBoundary(c.files, root);
  for (const rel of candidates) {
    if (c.signal.aborted) throw new ProtocolError("Cancelled", "cancelled");
    const lang = ast.languageFor(rel);
    if (!lang || (only !== undefined && lang !== only)) continue;
    // One file of a glob that may not be used (a refused name, a credential file, a link out of the root) does not stop the others.
    const segs = reportedSegments(rel);
    if (segs === undefined || (typeof a["path"] !== "string" && !(await isReadable(boundary, segs)))) {
      notes.skippedFiles++;
      continue;
    }
    const uri = joinUri(root.uri, segs);
    let snap;
    try {
      snap = await snapshot(c, uri);
    } catch (e) {
      if (typeof a["path"] === "string" || c.signal.aborted) throw e;
      notes.skippedFiles++;
      continue;
    }
    if (snap.text.length > MAX_FILE_CHARS) {
      if (typeof a["path"] === "string") throw new ProtocolError("InvalidRequest", "file is too large to rewrite (limit 1 MiB)");
      notes.skippedFiles++;
      continue;
    }
    let r: { edits: { startByte: number; endByte: number; newText: string }[]; skippedNested: number; hasParseErrors: boolean; introducesParseErrors: boolean; truncated: boolean };
    try {
      r = JSON.parse(ast.rewrite(lang, snap.text, String(a["pattern"]), typeof a["replacement"] === "string" ? a["replacement"] : "", max - total + 1, uri)) as typeof r;
    } catch (e) {
      const err = nativeFailure(e);
      if (isMissingGrammar(err)) {
        if (typeof a["path"] === "string") throw missingGrammarError(err);
        missing.add(lang);
        continue;
      }
      // What is wrong with the replacement is wrong for every file.
      if (err.code !== "InvalidRequest" || typeof a["path"] === "string" || err.message.startsWith("the replacement ")) throw err;
      // A pattern that is invalid for one language is not invalid for the others; anything else is about this one file
      // (it could not be parsed or is too large), and the others still can.
      if (!/pattern/.test(err.message)) notes.skippedFiles++;
      else if (only !== undefined) throw err;
      continue;
    }
    // The limit is reached, and here is another match: the proposal does not cover them all.
    if (r.truncated || r.edits.length > max - total) truncated = true;
    if (truncated && total >= max) break;
    notes.skippedNested += r.skippedNested;
    if (r.hasParseErrors) notes.filesWithParseErrors++;
    if (r.introducesParseErrors) notes.introducesParseErrors.push(rel);
    if (r.edits.length === 0) continue;
    const bytes = new TextEncoder().encode(snap.text);
    const edits = r.edits.slice(0, max - total).map((e) => ({ start: utf16At(bytes, e.startByte), end: utf16At(bytes, e.endByte), newText: e.newText }));
    total += edits.length;
    files.push({ uri, edits, baseText: snap.text, expectedVersion: snap.version ?? undefined });
    if (truncated) break;
  }
  if (files.length === 0) throw new ProtocolError("InvalidRequest", notes.skippedFiles > 0 ? `the pattern matches nothing (${notes.skippedFiles} file(s) could not be used)` : filesTruncated ? `the pattern matches nothing in the first ${MAX_FILES} files, and more match the glob; narrow glob` : missing.size > 0 ? `the pattern matches nothing (not searched, no grammar installed: ${[...missing].join(", ")})` : "the pattern matches nothing");
  if (notes.introducesParseErrors.length > 0) throw new ProtocolError("InvalidRequest", `the replacement would introduce syntax errors in ${notes.introducesParseErrors.slice(0, 5).join(", ")}; fix the template`);
  const proposal = c.proposals.create(env, "rewrite", await toProposalFiles(c, edit, files, rootIdx));
  const d = describe(proposal);
  // Said before the diffs: a caller that applies the proposal must know that it is not the whole change.
  const partial = [truncated ? `more matches remain beyond maxResults (${max}); after applying this proposal, run the rewrite again` : "", filesTruncated ? `only the first ${MAX_FILES} files of the glob were searched; narrow glob` : ""].filter(Boolean).join("; ");
  const content = partial === "" ? d.content : [{ type: "text", text: `NOT COMPLETE: ${partial}.` }, ...d.content];
  return { content, structuredContent: { ...d.structuredContent, truncated, filesTruncated, skippedNestedMatches: notes.skippedNested, filesWithParseErrors: notes.filesWithParseErrors, skippedFiles: notes.skippedFiles, missingGrammars: [...missing] } };
}

/** `edit_apply`: applies a proposal if nothing it was based on has changed. */
export async function editApply(a: Record<string, unknown>, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const p = c.proposals.get(env, typeof a["proposalId"] === "string" ? a["proposalId"] : "");
  const stale: string[] = [];
  const planned: FileEdit[] = [];
  for (const f of p.files) {
    let now: TextSnapshot;
    try {
      await containedTarget(c, f.uri); // a link swapped in after the preview must not redirect the edit
      now = await snapshot(c, f.uri);
    } catch (e) {
      // A target outside the agent's paths refuses the whole apply as such; it is not a stale proposal and stays available.
      if (e instanceof ProtocolError && e.message === PATH_DENIED) throw e;
      stale.push(f.rel);
      continue;
    }
    if (now.revision !== f.revision) stale.push(f.rel);
    else planned.push({ uri: f.uri, edits: f.edits, baseText: now.text, expectedVersion: f.expectedVersion });
  }
  if (stale.length > 0) {
    c.proposals.discard(p.id);
    throw new ProtocolError("Conflict", `the proposal is stale: ${stale.slice(0, 10).join(", ")} changed since it was previewed; nothing was applied. Create a new proposal.`);
  }
  const save = a["save"] === true;
  const out = await c.editor.applyWorkspaceEdit(planned, { save });
  c.proposals.discard(p.id);
  // What the editor reported, file by file: an edit is applied, a save is a separate fact, and neither is assumed.
  const rows = p.files.map((f) => {
    const d = out.docs[f.uri];
    return { path: f.rel, root: f.root, revisionBefore: f.revision, revisionAfter: d ? resultRevision(d) : f.newRevision, version: d?.version ?? null, dirty: d?.dirty ?? null, verified: d?.verified === true, saved: save ? d?.saved === true : false, ...(d?.savedText === undefined ? {} : { changedOnSave: true }) };
  });
  const unverified = rows.filter((r) => !r.verified).map((r) => r.path);
  const notSaved = save ? rows.filter((r) => !r.saved).map((r) => r.path) : [];
  const allSaved = save && notSaved.length === 0;
  const note = p.onApplied?.(allSaved);
  const status = unverified.length > 0 ? "applied_unverified" : save ? (notSaved.length === 0 ? "applied_saved" : notSaved.length === rows.length ? "applied_not_saved" : "applied_partially_saved") : "applied_unsaved";
  const structured = { proposalId: p.id, kind: p.kind, status, applied: p.files.reduce((n, f) => n + f.edits.length, 0), files: rows, saved: allSaved, ...(notSaved.length > 0 ? { notSaved } : {}), ...(unverified.length > 0 ? { unverified } : {}) };
  const warn = [notSaved.length > 0 ? `NOT SAVED (still unsaved in the editor): ${notSaved.join(", ")}.` : "", unverified.length > 0 ? `The editor's text differs from the intended result in: ${unverified.join(", ")}; check these files.` : "", rows.some((r) => r.changedOnSave) ? CHANGED_ON_SAVE.trim() : ""].filter(Boolean).join(" ");
  return { content: [{ type: "text", text: `Applied proposal ${p.id}: ${structured.applied} edit(s) in ${p.files.length} file(s)${save ? (allSaved ? ", saved" : "") : " (unsaved)"}.${warn ? ` ${warn}` : ""}${note ? ` ${note}` : ""}` }], structuredContent: structured };
}
