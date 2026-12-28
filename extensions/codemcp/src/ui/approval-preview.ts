// Read-only previews of what an approval would run or write, free of `vscode` so the rules can be tested:
//   - the subject is the EXACT text that will execute (a command, a file's whole new content, a code cell, a stored edit
//     proposal), never a shortened summary; when it cannot be shown completely the approval is refused, not summarised;
//   - the bytes live only in a host-owned, immutable, in-memory registry keyed by opaque ids; no URI, log or status carries
//     content, and everything is revoked when the request settles, expires or the extension deactivates;
//   - the page can only ask to open a preview it was given, with exactly `{type:"openPreview", previewId}`; it can never name
//     a path, language or command, and opening or closing a preview never decides the approval;
//   - the language comes from the verified source (a code cell's language, the shell the host really runs, the file's own
//     extension), never from the operating system or from anything the page says.
import { createHash, randomBytes } from "node:crypto";
import type { ApprovalRequest, PreviewSource } from "./approvals.js";
import { t } from "../i18n.js";

export const PREVIEW_SCHEME = "codemcp-approval";
/** All snapshots of one request together; a request whose previews would be larger is shown without the optional ones. */
export const MAX_OWNER_BYTES = 4 * 1024 * 1024;

const FILE_LANGUAGES: Readonly<Record<string, string>> = {
  rs: "rust", json: "json", jsonc: "jsonc", md: "markdown", markdown: "markdown", py: "python", pyi: "python", ts: "typescript", mts: "typescript", cts: "typescript",
  tsx: "typescriptreact", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascriptreact", sh: "shellscript", bash: "shellscript", zsh: "shellscript",
  ps1: "powershell", psm1: "powershell", bat: "bat", cmd: "bat", toml: "toml", yml: "yaml", yaml: "yaml", html: "html", htm: "html", css: "css", scss: "scss",
  go: "go", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp", java: "java", kt: "kotlin", cs: "csharp", rb: "ruby", php: "php", swift: "swift", sql: "sql",
  xml: "xml", ini: "ini", diff: "diff", patch: "diff", lua: "lua", vue: "vue", svelte: "svelte", txt: "plaintext",
};
const FILE_NAMES: Readonly<Record<string, string>> = { dockerfile: "dockerfile", makefile: "makefile", ".gitignore": "ignore", ".bashrc": "shellscript", ".zshrc": "shellscript" };

/** The language of a file by its own name (exact extension or well-known file name); plain text when unknown. */
export function languageForPath(path: string): string {
  const base = (path.split(/[\\/]/).pop() ?? "").toLowerCase();
  const named = FILE_NAMES[base];
  if (named !== undefined) return named;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? (FILE_LANGUAGES[base.slice(dot + 1)] ?? "plaintext") : "plaintext";
}

/** `py` is CPython, `js` and `ts` run on Bun; the language the call names decides, nothing else does. */
export function languageForCode(language: string): string {
  return language === "py" ? "python" : language === "js" ? "javascript" : language === "ts" ? "typescript" : "plaintext";
}

/** The shell family the workspace host reported for the shell it really starts commands with. */
export type ShellFamily = "posix" | "cmd" | "powershell";
export const SHELL_FAMILIES: readonly string[] = ["posix", "cmd", "powershell"];
export function languageForShell(family: string | undefined): string {
  return family === "posix" ? "shellscript" : family === "cmd" ? "bat" : family === "powershell" ? "powershell" : "plaintext";
}

const EXTENSION_OF: Readonly<Record<string, string>> = {
  python: "py", javascript: "js", typescript: "ts", shellscript: "sh", powershell: "ps1", bat: "bat", rust: "rs", json: "json", markdown: "md", diff: "diff", plaintext: "txt",
};

/** A file name that is safe in a URI path and says what the document is; no directories, nothing outside a small alphabet. */
export function safeName(stem: string, languageId: string, keepExtension?: string): string {
  const clean = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 48);
  const base = clean(stem) || "preview";
  if (keepExtension !== undefined) return clean(keepExtension) || base;
  return `${base}.${EXTENSION_OF[languageId] ?? "txt"}`;
}

export const sha256Hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

// ---- what a request offers to open ----------------------------------------------------------------------------------

export interface PreviewSpec {
  action: "open" | "diff";
  /** Button text and editor tab title. */
  label: string;
  /** File name part of the (content-free) document URI. */
  name: string;
  languageId: string;
  text?: string;
  before?: string;
  after?: string;
  /** Which block of the page the button belongs to: the exact subject or the stored proposal or plan. */
  of?: "exact" | "subject";
}

/** What the workspace host answered to `inspect.approvalPreview`; every field is optional and checked. */
export interface HostPreview {
  shell?: { family: string; name: string };
  files?: { path: string; root: number; before: string; after: string }[];
  /** Why per-file before/after documents are absent although a proposal exists. */
  filesNote?: string;
  /** Folder names by root index; only for a multi-root workspace. */
  roots?: string[];
}

export function parseHostPreview(raw: unknown): HostPreview {
  if (typeof raw !== "object" || raw === null) return {};
  const out: HostPreview = {};
  const shell: unknown = Reflect.get(raw, "shell");
  if (typeof shell === "object" && shell !== null) {
    const family: unknown = Reflect.get(shell, "family");
    const name: unknown = Reflect.get(shell, "name");
    if (typeof family === "string" && SHELL_FAMILIES.includes(family) && typeof name === "string" && name.length > 0 && name.length <= 64) out.shell = { family, name };
  }
  const files: unknown = Reflect.get(raw, "files");
  if (Array.isArray(files) && files.length <= 200) {
    const ok: NonNullable<HostPreview["files"]> = [];
    for (const f of files) {
      if (typeof f !== "object" || f === null) { ok.length = 0; break; }
      const path: unknown = Reflect.get(f, "path");
      const root: unknown = Reflect.get(f, "root");
      const before: unknown = Reflect.get(f, "before");
      const after: unknown = Reflect.get(f, "after");
      if (typeof path !== "string" || typeof root !== "number" || !Number.isSafeInteger(root) || typeof before !== "string" || typeof after !== "string") { ok.length = 0; break; }
      ok.push({ path, root, before, after });
    }
    if (ok.length === files.length) out.files = ok;
  }
  const roots: unknown = Reflect.get(raw, "roots");
  if (Array.isArray(roots) && roots.length <= 200 && roots.every((r): r is string => typeof r === "string" && r.length > 0 && r.length <= 256)) out.roots = roots;
  const note: unknown = Reflect.get(raw, "filesNote");
  if (typeof note === "string" && note.length <= 200) out.filesNote = note;
  return out;
}

/** The tools whose approval must show their exact subject; without a complete one the request is refused. */
export const PREVIEW_REQUIRED: Readonly<Record<string, true>> = { run_command: true, process_start: true, test_run: true, experiment_prepare: true, write_file: true, edit_file: true, edit_lines: true, execute: true };

export interface ExactSubject {
  heading: string;
  text: string;
  languageId: string;
}

export interface PreviewPlan {
  /** The exact subject, shown on the page itself. */
  exact?: ExactSubject;
  /** Facts about where and how it runs (shell, directory, runtime). */
  facts: { label: string; value: string }[];
  /** Documents the user may open in the editor. */
  specs: PreviewSpec[];
  /** Why the request cannot be approved (the subject cannot be shown completely); undefined when it can. */
  refusal?: string;
  /** Honest notes about what is not available. */
  notes: string[];
}

const kib = (n: number): number => Math.ceil(n / 1024);

/**
 * Works out what to show and what may be opened for a request. `subjectText` is the verified stored proposal/plan text.
 * Pure: the same inputs always give the same plan.
 */
export function planPreviews(req: ApprovalRequest, subject: { kind: "proposal" | "plan"; id: string; text: string } | undefined, host: HostPreview | undefined): PreviewPlan {
  const plan: PreviewPlan = { facts: [], specs: [], notes: [] };
  const src: PreviewSource | null = req.preview;
  if (src === null && PREVIEW_REQUIRED[req.tool] === true) {
    plan.refusal = t("ui.approval_preview.the_request_does_not_carry_the", { tool: req.tool });
    return plan;
  }
  if (src !== null) {
    if (!src.complete || src.text === undefined) {
      plan.refusal = t("ui.approval_preview.the_subject_is_kib_more_than", { value: kib(src.bytes) });
      return plan;
    }
    const text = src.text;
    switch (src.kind) {
      case "command": {
        // The bundled engine runs bash syntax whatever the platform shell is, so the document and the fact say so.
        const lang = src.engine === "embedded" ? "shellscript" : languageForShell(host?.shell?.family);
        plan.exact = { heading: t("ui.approval_preview.exact_command"), text, languageId: lang };
        plan.facts.push({ label: t("ui.approval_preview.shell"), value: src.engine === "embedded" ? t("ui.approval_preview.embedded_bash_engine_bundled_not_a") : (host?.shell?.name ?? t("ui.approval_preview.not_reported_by_the_workspace_host")) });
        // Where it runs is shown only as the gateway said it; nothing is filled in for what it did not send.
        const directory = src.isolated === true ? t("ui.approval_preview.isolated_copy") : src.inSession === true && !src.cwd ? t("ui.approval_preview.session_directory") : src.cwd === "" ? t("ui.approval_preview.workspace_root") : src.cwd;
        if (directory !== undefined) plan.facts.push({ label: t("ui.approval_preview.directory"), value: directory });
        if (src.root !== undefined) {
          const folder = host?.roots?.[src.root];
          plan.facts.push(folder === undefined ? { label: t("ui.approval_preview.workspace_root_index"), value: String(src.root) } : { label: t("ui.approval_preview.workspace_folder"), value: `${folder} (${src.root})` });
        }
        plan.specs.push({ action: "open", of: "exact", label: t("ui.approval_preview.open_in_editor"), name: safeName(req.tool, lang), languageId: lang, text });
        break;
      }
      case "file": {
        const lang = languageForPath(src.path ?? "");
        const ext = (src.path ?? "").split(/[\\/]/).pop() ?? "";
        plan.exact = { heading: src.overwrite === true ? t("ui.approval_preview.complete_new_content_replaces", { replaces: src.path ?? "" }) : t("ui.approval_preview.complete_content_of_the_new_file", { file: src.path ?? "" }), text, languageId: lang };
        plan.specs.push({ action: "open", of: "exact", label: t("ui.approval_preview.open_in_editor"), name: safeName(req.tool, lang, ext), languageId: lang, text });
        break;
      }
      case "code": {
        const lang = languageForCode(src.language ?? "");
        plan.exact = { heading: t("ui.approval_preview.exact_code"), text, languageId: lang };
        plan.facts.push({ label: t("ui.approval_preview.runtime"), value: src.runtime === "python" ? "Python" : src.language === "ts" ? "Bun (TypeScript)" : "Bun (JavaScript)" });
        plan.specs.push({ action: "open", of: "exact", label: t("ui.approval_preview.open_in_editor"), name: safeName("cell", lang), languageId: lang, text });
        break;
      }
      case "json":
        plan.exact = { heading: t("ui.approval_preview.exact_edits_as_requested"), text, languageId: "json" };
        plan.specs.push({ action: "open", of: "exact", label: t("ui.approval_preview.open_in_editor"), name: safeName(req.tool, "json"), languageId: "json", text });
        break;
      case "patch":
        plan.exact = { heading: t("ui.approval_preview.exact_patch"), text, languageId: "diff" };
        plan.specs.push({ action: "open", of: "exact", label: t("ui.approval_preview.open_in_editor"), name: safeName("patch", "diff"), languageId: "diff", text });
        break;
    }
  }
  if (subject !== undefined) {
    const lang = subject.kind === "proposal" ? "diff" : "markdown";
    plan.specs.push({ action: "open", of: "subject", label: subject.kind === "proposal" ? t("ui.approval_preview.open_complete_patch_in_editor") : t("ui.approval_preview.open_plan_in_editor"), name: safeName(subject.kind === "proposal" ? "proposal" : "commit-plan", lang), languageId: lang, text: subject.text });
    if (subject.kind === "proposal") {
      const files = host?.files ?? [];
      files.forEach((f, i) => {
        const language = languageForPath(f.path);
        const folder = host?.roots?.[f.root];
        plan.specs.push({ action: "diff", of: "subject", label: t("ui.approval_preview.open_diff", { diff: i + 1, count: files.length, path: folder === undefined ? f.path : `${folder}: ${f.path}` }), name: safeName(f.path, language, f.path.split(/[\\/]/).pop() ?? "file"), languageId: language, before: f.before, after: f.after });
      });
      if (files.length === 0) plan.notes.push(host?.filesNote ?? t("ui.approval_preview.per_file_before_and_after_documents"));
    } else {
      plan.notes.push(t("ui.approval_preview.a_stored_commit_plan_lists_commits"));
    }
  }
  return plan;
}

// ---- the registry -----------------------------------------------------------------------------------------------------

export type PreviewTarget =
  | { action: "open"; previewId: string; title: string; snapshot: string }
  | { action: "diff"; previewId: string; title: string; before: string; after: string };

export interface PreviewLink {
  previewId: string;
  action: "open" | "diff";
  label: string;
  languageId: string;
  of?: "exact" | "subject";
}

interface Snapshot { owner: string; name: string; languageId: string; text: string; sha256: string; bytes: number }

/**
 * The immutable bytes of live approval previews. Ids are random and opaque; nothing is ever written to disk; a revoked id
 * answers nothing (its document then says the preview expired) and is never reused.
 */
export class SnapshotRegistry {
  private readonly snaps = new Map<string, Snapshot>();
  private readonly items = new Map<string, { owner: string; target: PreviewTarget }>();
  private readonly used = new Map<string, number>();
  private readonly gone = new Map<string, string>();
  private readonly revokeListeners = new Set<(ids: { id: string; name: string }[]) => void>();

  private put(owner: string, name: string, languageId: string, text: string): string {
    const bytes = Buffer.byteLength(text, "utf8");
    this.used.set(owner, (this.used.get(owner) ?? 0) + bytes);
    const id = randomBytes(16).toString("hex");
    this.snaps.set(id, { owner, name, languageId, text, sha256: sha256Hex(text), bytes });
    return id;
  }

  /** Registers the document(s) of `spec` for `owner`; returns the link the page may show, or undefined when it does not fit the budget. */
  add(owner: string, spec: PreviewSpec): PreviewLink | undefined {
    // Both sides of a diff are measured before either is kept, so a refused one leaves nothing behind.
    const fits = (...texts: string[]): boolean => texts.reduce((n, s) => n + Buffer.byteLength(s, "utf8"), this.used.get(owner) ?? 0) <= MAX_OWNER_BYTES;
    const previewId = randomBytes(16).toString("hex");
    if (spec.action === "open") {
      if (spec.text === undefined || !fits(spec.text)) return undefined;
      this.items.set(previewId, { owner, target: { action: "open", previewId, title: spec.label, snapshot: this.put(owner, spec.name, spec.languageId, spec.text) } });
    } else {
      if (spec.before === undefined || spec.after === undefined || !fits(spec.before, spec.after)) return undefined;
      const b = this.put(owner, `before-${spec.name}`, spec.languageId, spec.before);
      const a = this.put(owner, spec.name, spec.languageId, spec.after);
      this.items.set(previewId, { owner, target: { action: "diff", previewId, title: spec.label, before: b, after: a } });
    }
    return { previewId, action: spec.action, label: spec.label, languageId: spec.languageId, ...(spec.of !== undefined ? { of: spec.of } : {}) };
  }

  /** The item `previewId` of `owner`, only while it is live. */
  item(owner: string, previewId: string): PreviewTarget | undefined {
    const i = this.items.get(previewId);
    return i !== undefined && i.owner === owner ? i.target : undefined;
  }

  /** The text of a live snapshot, nothing for a revoked or unknown one. */
  text(snapshotId: string): string | undefined {
    return this.snaps.get(snapshotId)?.text;
  }

  info(snapshotId: string): { name: string; languageId: string; sha256: string; bytes: number } | undefined {
    const s = this.snaps.get(snapshotId);
    return s === undefined ? undefined : { name: s.name, languageId: s.languageId, sha256: s.sha256, bytes: s.bytes };
  }

  /** The URI path of a snapshot: an opaque id and a content-free file name. */
  pathOf(snapshotId: string): string | undefined {
    const name = this.snaps.get(snapshotId)?.name ?? this.gone.get(snapshotId);
    return name === undefined ? undefined : `/${snapshotId}/${name}`;
  }

  onDidRevoke(fn: (ids: { id: string; name: string }[]) => void): { dispose(): void } {
    this.revokeListeners.add(fn);
    return { dispose: () => { this.revokeListeners.delete(fn); } };
  }

  /** Forgets everything of `owner` (its request settled, expired or was cancelled). Idempotent. */
  revoke(owner: string): void {
    const ids: { id: string; name: string }[] = [];
    for (const [id, s] of this.snaps) if (s.owner === owner) { ids.push({ id, name: s.name }); this.snaps.delete(id); this.gone.set(id, s.name); }
    for (const [id, i] of this.items) if (i.owner === owner) this.items.delete(id);
    this.used.delete(owner);
    if (ids.length > 0) for (const l of [...this.revokeListeners]) l(ids);
  }

  clear(): void {
    for (const owner of new Set([...this.snaps.values()].map((s) => s.owner))) this.revoke(owner);
    this.gone.clear();
  }

  get size(): number {
    return this.snaps.size;
  }
}

/** Opaque id of a snapshot document from its URI path (`/<id>/<name>`), or undefined for anything else. A name is at most 48 characters plus the `before-` prefix of a diff's left side. */
export function snapshotIdOf(path: string): string | undefined {
  const m = /^\/([0-9a-f]{32})\/[A-Za-z0-9._-]{1,64}$/.exec(path);
  return m?.[1];
}

const PREVIEW_ID = /^[0-9a-f]{32}$/;

/**
 * The host's validation of the one other message the page may post: exactly `{type:"openPreview", previewId}`, from the page
 * bound to THIS request, while the request is still live, for an id it was given. It never decides anything.
 */
export class PreviewGate {
  private bound: object | undefined;
  private done = false;

  constructor(private readonly owner: string, private readonly registry: SnapshotRegistry, private readonly live: () => boolean) {}

  bind(panel: object): void { this.bound = panel; }
  close(): void { this.done = true; }

  accept(from: object, raw: unknown): PreviewTarget | undefined {
    if (this.done || this.bound === undefined || from !== this.bound) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const keys = Object.keys(raw).sort();
    if (keys.length !== 2 || keys[0] !== "previewId" || keys[1] !== "type") return undefined;
    const type: unknown = Reflect.get(raw, "type");
    const id: unknown = Reflect.get(raw, "previewId");
    if (type !== "openPreview" || typeof id !== "string" || !PREVIEW_ID.test(id)) return undefined;
    if (!this.live()) return undefined;
    return this.registry.item(this.owner, id);
  }
}
