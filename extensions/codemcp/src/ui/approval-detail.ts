// How an approval request is put in front of the user: always straight into a trusted detail page (a CSP-restricted webview,
// rendered here from data the extension host fetched), never a notification or Quick Pick first. This module is deliberately
// free of `vscode` so the rules can be tested:
//   - FAIL CLOSED: a request that must show its subject (the exact command, file content or code, or what `edit_apply` /
//     `git_commit_apply` would do) and cannot show it completely and verified is answered Deny and the user is told, never
//     offered Allow; so is one whose page cannot be opened;
//   - only the host decides: the page can post `{type:"decide", choice}` to decide and `{type:"openPreview", previewId}` to
//     open a read-only preview (which decides nothing); a decision counts only when it comes from the page opened for THIS
//     request, while the request is still pending, unexpired and still the window's;
//   - dismissing, closing, Escape, expiry, a handoff and a host disconnect are all Deny.
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import type { ApprovalRequest, Decision } from "./approvals.js";
import type { RunApprovalInfo } from "./subagent.js";
import { t } from "../i18n.js";
import { parseHostPreview, planPreviews, PreviewGate, type HostPreview, type PreviewLink, type PreviewPlan, type PreviewTarget, type SnapshotRegistry } from "./approval-preview.js";
import { randomBytes } from "node:crypto";
import { decisionHtml, type PageContext } from "./decision-page.js";
import { grantScope, reconcileSummary, type PageWarning, type Reconciled } from "./approval-summary.js";
import type { DecisionView, FactView } from "./decision-model.js";

/** Largest subject (proposal diff or plan) the page will show. Anything bigger is refused: the user must be able to read all of it. */
export const MAX_SUBJECT_BYTES = 512 * 1024;
/** Tools whose review needs the stored proposal or plan; a request for one without a usable subject is refused. */
const SUBJECT_TOOLS: ReadonlySet<string> = new Set(["edit_apply", "git_commit_apply"]);
/** Texts the workspace host puts where it shortened a subject; such a subject was not shown completely. */
const SHORTENED = /… \((?:diff truncated|diff shortened)/;

export interface SubjectDetail {
  kind: "proposal" | "plan";
  id: string;
  text: string;
  stale: boolean;
}

export class SubjectRefused extends Error {}

/** Checks what the workspace host answered to `inspect.subject` against the request; anything unexpected refuses. */
export function validateSubject(req: ApprovalRequest, r: unknown): SubjectDetail {
  const want = req.subject;
  if (want === null) throw new SubjectRefused(t("ui.approval_detail.the_request_does_not_identify_what"));
  if (typeof r !== "object" || r === null) throw new SubjectRefused(t("ui.approval_detail.the_workspace_host_sent_no_details"));
  const kind: unknown = Reflect.get(r, "kind");
  const id: unknown = Reflect.get(r, "id");
  const text: unknown = Reflect.get(r, "text");
  const stale: unknown = Reflect.get(r, "stale");
  const truncated: unknown = Reflect.get(r, "truncated");
  if (kind !== want.kind || id !== want.id) throw new SubjectRefused(t("ui.approval_detail.the_details_belong_to_a_different"));
  if (typeof text !== "string" || text.length === 0) throw new SubjectRefused(t("ui.approval_detail.the_workspace_host_sent_empty_details"));
  if (typeof stale !== "boolean") throw new SubjectRefused(t("ui.approval_detail.the_details_are_malformed"));
  if (truncated === true || SHORTENED.test(text)) throw new SubjectRefused(t("ui.approval_detail.the_details_were_shortened_and_cannot"));
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_SUBJECT_BYTES) throw new SubjectRefused(t("ui.approval_detail.the_details_are_kib_more_than", { value: Math.ceil(bytes / 1024), value2: MAX_SUBJECT_BYTES / 1024 }));
  return { kind: want.kind, id: want.id, text, stale };
}

export { escapeHtml, visible } from "./escape.js";
export type { PageContext } from "./decision-page.js";

export interface Where {
  workspace: string;
  remote: string;
}

/** What the detail page says about the subagent run that asks. `known` is false when the gateway could not describe it. */
export interface RunAsking extends RunApprovalInfo { runId: string; known: boolean }

export interface DetailModel {
  title: string;
  /** What the client wants to do, in one sentence. */
  sentence: string;
  workspaceName: string;
  facts: { label: string; value: string }[];
  run?: RunAsking;
  /** The tool that asks and its permission category, named in the page header. */
  tool?: { name: string; category: string };
  /** How many files a proposal changes, and their language when they share a known one. */
  changes?: string;
  /** The gateway's lines that say something the page does not already show. */
  summary: string[];
  /** All of the gateway's lines, kept behind a closed disclosure. */
  details?: string[];
  /** Short id of the request, naming the disclosure. */
  requestId?: string;
  warnings?: PageWarning[];
  subject: SubjectDetail | undefined;
  sessionScope: string | null;
  /** The exact command, content or code the call would run or write. */
  exact?: { heading: string; text: string; diff?: boolean };
  /** Read-only previews the page may ask to open. */
  previews: PreviewLink[];
  /** Notes on what is not available (never a reason to approve). */
  notes: string[];
  /** Set when Allow is not offered: the request can only be denied. */
  blocked?: string;
  expiresAtUnixMs: number;
  remainingText: string;
}

/** A countdown in words: "2 min 05 s" or "40 s". */
export function remaining(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return s >= 60 ? t("ui.approval_detail.value_min_min_s", { value: Math.floor(s / 60), min: String(s % 60).padStart(2, "0") }) : t("common.value_s", { value: s });
}

/** The page (and tab) title and the sentence under it, by what the call would do. */
export function wording(req: ApprovalRequest): { title: string; sentence: string } {
  if (req.category === "execute") return { title: t("ui.approval_detail.review_command"), sentence: t("ui.approval_detail.a_client_wants_to_run_a_command") };
  if (req.category === "network") return { title: t("ui.approval_detail.review_network_access"), sentence: t("ui.approval_detail.a_client_wants_to_use_the_network") };
  if (req.category !== "control") return { title: t("ui.approval_detail.review_file_change"), sentence: t("ui.approval_detail.a_client_wants_to_change_files") };
  if (req.tool === "subagent_start") return { title: t("ui.approval_detail.review_subagent_start"), sentence: t("ui.approval_detail.a_client_wants_to_start_a_subagent") };
  return { title: t("ui.approval_detail.review_codemcp_change"), sentence: t("ui.approval_detail.a_client_wants_to_change_codemcp_state") };
}

export interface PreviewView { plan: PreviewPlan; links: PreviewLink[]; now: number }

/** The facts about where and how it runs: the plan's, with the gateway's recognised lines in their place, the root moved to the workspace. */
function mergedFacts(req: ApprovalRequest, where: Where, plan: PreviewPlan | undefined, r: Reconciled): DetailModel["facts"] {
  const rootLabels: readonly string[] = [t("ui.approval_preview.workspace_folder"), t("ui.approval_preview.workspace_root_index")];
  const planFacts = plan?.facts ?? [];
  const named = planFacts.find((f) => rootLabels.includes(f.label));
  const root = named !== undefined && named.label === t("ui.approval_preview.workspace_folder") ? named.value
    : r.root !== undefined ? t("ui.approval_detail.root_value", { value: r.root }) : named?.value;
  const replaced: Record<string, string | undefined> = { [t("ui.approval_preview.shell")]: r.shell, [t("ui.approval_preview.directory")]: r.directory };
  return [
    { label: t("ui.approval_detail.requested_by"), value: t("ui.approval_detail.principal_via_transport", { principal: req.principal, transport: req.transport }) },
    { label: t("common.workspace"), value: `${where.workspace} — ${where.remote}${root === undefined ? "" : ` · ${root}`}` },
    ...planFacts.filter((f) => !rootLabels.includes(f.label)).map((f) => ({ label: f.label, value: replaced[f.label] ?? f.value })),
    ...r.facts,
  ];
}

/** Display names of the editor language ids a file can get from its extension; an id that is not here is not named. */
const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  rust: "Rust", json: "JSON", jsonc: "JSON with Comments", markdown: "Markdown", python: "Python", typescript: "TypeScript", typescriptreact: "TypeScript JSX",
  javascript: "JavaScript", javascriptreact: "JavaScript JSX", shellscript: "Shell Script", powershell: "PowerShell", bat: "Batch", toml: "TOML", yaml: "YAML",
  html: "HTML", css: "CSS", scss: "SCSS", go: "Go", c: "C", cpp: "C++", java: "Java", kotlin: "Kotlin", csharp: "C#", ruby: "Ruby", php: "PHP", swift: "Swift",
  sql: "SQL", xml: "XML", ini: "INI", diff: "Diff", lua: "Lua", vue: "Vue", svelte: "Svelte", dockerfile: "Dockerfile", makefile: "Makefile",
};

/** "1 file · JavaScript", from the per-file documents of a proposal; nothing when the host sent none. */
function changedFiles(plan: PreviewPlan | undefined): string | undefined {
  const files = plan?.specs.filter((s) => s.action === "diff") ?? [];
  if (files.length === 0) return undefined;
  const count = t("ui.approval_detail.files", { count: files.length });
  const first = files[0]!.languageId;
  const language = files.every((f) => f.languageId === first) ? LANGUAGE_NAMES[first] : undefined;
  return language === undefined ? count : `${count} · ${language}`;
}

export function detailModel(req: ApprovalRequest, where: Where, subject: SubjectDetail | undefined, run?: RunApprovalInfo, view?: PreviewView): DetailModel {
  // The plan's Shell fact of a command names the host's platform shell; the bundled engine is never a name of it.
  const shellName = req.preview?.engine === undefined ? view?.plan.facts.find((f) => f.label === t("ui.approval_preview.shell"))?.value : undefined;
  const changes = changedFiles(view?.plan);
  const r = reconcileSummary(req, shellName === t("ui.approval_preview.not_reported_by_the_workspace_host") ? undefined : shellName, subject?.kind === "proposal" ? subject.id : undefined);
  return {
    previews: view?.links ?? [],
    notes: view?.plan.notes ?? [],
    ...(view?.plan.exact !== undefined ? { exact: { heading: view.plan.exact.heading, text: view.plan.exact.text, diff: view.plan.exact.languageId === "diff" } } : {}),
    ...(subject?.stale === true ? { blocked: t("ui.approval_detail.this_request_is_out_of_date") } : {}),
    expiresAtUnixMs: req.expiresAtUnixMs,
    remainingText: remaining(req.expiresAtUnixMs - (view?.now ?? Date.now())),
    ...(req.runId !== undefined ? { run: { runId: req.runId, known: run !== undefined, title: run?.title ?? "", model: run?.model ?? "", scopes: run?.scopes ?? [] } } : {}),
    ...wording(req),
    workspaceName: where.workspace,
    facts: mergedFacts(req, where, view?.plan, r),
    tool: { name: req.tool, category: req.category },
    ...(changes !== undefined ? { changes } : {}),
    summary: r.rest,
    details: req.summary,
    requestId: req.fingerprint.slice(0, 12),
    warnings: r.warnings,
    subject,
    sessionScope: req.sessionScope === null ? null : grantScope(req.sessionScope),
  };
}

/** The text before and after the countdown of "Expires in {0}. …". */
export function countdownView(message: string, remainingText: string, expiresAtUnixMs: number): NonNullable<DecisionView["countdown"]> {
  const [before, after = ""] = message.split("{0}");
  return { before: before ?? "", after, initial: remainingText, expiresAtUnixMs: Math.trunc(expiresAtUnixMs) };
}

/** The page chrome words every decision page shares. */
export const decisionLabels = (): DecisionView["labels"] => ({ highRisk: t("ui.approval_detail.high_risk"), askedFor: t("ui.approval_detail.asked_for_by_the_client") });

/**
 * The gateway's summary lines as separate things: "Label: value" is a row, "Label:\nbody" a block with its own heading, any
 * other line a paragraph. Consecutive rows share one card; the order of the lines is kept.
 */
export function summarySections(lines: readonly string[]): DecisionView["sections"] {
  const out: DecisionView["sections"] = [];
  let rows: FactView[] = [];
  const flush = (): void => {
    if (rows.length > 0) out.push({ kind: "facts", facts: rows });
    rows = [];
  };
  for (const line of lines) {
    const block = /^([^\n]{1,100}):\n([\s\S]*)$/.exec(line);
    const row = /^([^\n:]{1,40}): ([^\n]*)$/.exec(line);
    if (block !== null) {
      flush();
      out.push({ kind: "code", heading: block[1] ?? "", text: block[2] ?? "", diff: false });
    } else if (row !== null) {
      rows.push({ label: row[1] ?? "", value: row[2] ?? "" });
    } else {
      flush();
      out.push({ kind: "text", text: line });
    }
  }
  flush();
  return out;
}

/** What the approval page shows, as the model the page renders. */
export function detailView(m: DetailModel): DecisionView {
  const unknown = t("ui.approval_detail.not_known_to_the_gateway");
  const runFacts: FactView[] = m.run === undefined ? [] : [
    { label: t("presentation.subagent_page.run_id"), value: m.run.runId },
    { label: t("ui.approval_detail.run_title"), value: m.run.known ? m.run.title || t("common.none") : unknown },
    { label: t("presentation.model_api_page.model"), value: m.run.known ? m.run.model || t("common.none") : unknown },
    { label: t("common.permissions"), value: m.run.known ? m.run.scopes.join(", ") || t("common.none") : unknown },
  ];
  // What runs or changes comes first, the facts about it below (design p04, p05); a subagent's request says so before both.
  const sections: DecisionView["sections"] = [];
  if (m.run !== undefined) sections.push({ kind: "subagent", heading: t("presentation.pages.subagent"), warning: t("ui.approval_detail.a_subagent_run_asks_for_this"), facts: runFacts });
  // The language is only named in "Label: value" rows and the title, never guessed from the code itself.
  const named = [m.title, ...m.facts.map((f) => f.value), ...m.summary.filter((l) => !l.includes("\n"))].join(" ");
  // Each block opens what belongs to it from its own toolbar; only the rest stays in a list of its own.
  const open = (links: PreviewLink[]): { open?: { previewId: string; label: string; title: string }[] } => {
    const diffs = links.filter((p) => p.action === "diff");
    return links.length === 0 ? {} : { open: links.map((p) => ({
      previewId: p.previewId,
      label: p.action === "diff" ? (diffs.length === 1 ? t("ui.approval_detail.open_native_diff") : p.label) : p.languageId === "diff" ? t("ui.approval_detail.view_patch") : p.label,
      title: p.label,
    })) };
  };
  const exactLinks = m.exact === undefined ? [] : m.previews.filter((p) => p.of === "exact");
  // The diffs come first, then the patch they were made from.
  const subjectLinks = m.subject === undefined ? [] : m.previews.filter((p) => p.of === "subject").sort((a, b) => (a.action === "diff" ? 0 : 1) - (b.action === "diff" ? 0 : 1));
  if (m.exact !== undefined) sections.push({ kind: "code", heading: m.exact.heading, text: m.exact.text, diff: m.exact.diff === true, language: named, ...open(exactLinks) });
  if (m.subject) {
    sections.push({
      kind: "code", heading: m.subject.kind === "proposal" ? t("ui.approval_detail.edit_proposal", { proposal: m.subject.id }) : t("ui.approval_detail.commit_plan", { plan: m.subject.id }), text: m.subject.text, diff: m.subject.kind === "proposal",
      label: t("ui.approval_detail.proposed_change"),
      ...open(subjectLinks),
      ...(m.subject.stale ? { alert: t("ui.approval_detail.this_is_out_of_date_applying") } : {}),
    });
  }
  sections.push({ kind: "facts", facts: m.facts });
  // The same code once: a summary block is left out only when it is the exact text, character for character.
  sections.push(...summarySections(m.summary).filter((s) => !(s.kind === "code" && m.exact !== undefined && s.text === m.exact.text)));
  for (const w of m.warnings ?? []) sections.push({ kind: "alert", role: "note", text: w.text, ...(w.detail !== undefined ? { detail: w.detail } : {}) });
  const links = m.previews.filter((p) => !exactLinks.includes(p) && !subjectLinks.includes(p));
  if (links.length > 0 || m.notes.length > 0) sections.push({ kind: "previews", heading: t("ui.approval_detail.review_in_the_editor"), links: links.map((p) => ({ previewId: p.previewId, label: p.label })), notes: m.notes });
  if (m.details !== undefined && m.requestId !== undefined) {
    sections.push({
      kind: "details",
      summary: m.subject?.kind === "proposal" ? t("ui.approval_detail.proposal_details", { id: m.subject.id }) : t("ui.approval_detail.gateway_details", { id: m.requestId }),
      facts: [
        ...(m.tool !== undefined ? [{ label: t("ui.approval_detail.tool"), value: `${m.tool.name} (${m.tool.category})` }] : []),
        { label: t("ui.approval_detail.request_id"), value: m.requestId },
      ],
      ...(m.details.length > 0 ? { lines: m.details } : {}),
    });
  }
  if (m.blocked !== undefined) sections.push({ kind: "alert", role: "alert", text: m.blocked });
  return {
    page: "approval",
    title: m.title,
    workspace: m.workspaceName,
    ...(m.tool !== undefined ? { tool: m.tool.name } : {}),
    ...(m.changes !== undefined ? { meta: m.changes } : {}),
    lead: m.sentence,
    scope: m.blocked === undefined ? t("ui.approval_detail.allow_once_applies_only_to_this_request") : t("ui.approval_detail.this_request_can_only_be_denied"),
    note: t("ui.approval_detail.no_changes_applied"),
    sections,
    actions: {
      ...(m.blocked === undefined ? { positive: { label: t("ui.approval_detail.allow_once") } } : {}),
      ...(m.blocked === undefined && m.sessionScope !== null ? { session: { label: t("ui.approval_detail.allow_for_this_session"), scope: m.sessionScope } } : {}),
      deny: { label: t("common.deny") },
    },
    countdown: countdownView(t("common.expires_in_after_that_this_request", { value: "{0}" }), m.remainingText, m.expiresAtUnixMs),
    footer: t("common.closing_this_tab_pressing_escape_or"),
    labels: decisionLabels(),
  };
}

/** The detail page: the shell plus the model the React page renders (see decision-page.ts). */
export const detailHtml = (ctx: PageContext, m: DetailModel): string => decisionHtml(ctx, detailView(m));

const CHOICES: readonly string[] = ["allowOnce", "allowSession", "deny"];

/**
 * The host's one-shot validation of what the page posts. It accepts a single message, exactly `{type:"decide", choice}`, that
 * arrives from the page it is bound to while the request is still live; everything else is ignored.
 */
export class DecisionGate {
  private bound: object | undefined;
  private done = false;
  private readonly req: Readonly<ApprovalRequest>;

  /** `allowed` false = the page offers no Allow (an out-of-date subject): only Deny counts. */
  constructor(req: ApprovalRequest, private readonly live: (req: Readonly<ApprovalRequest>) => boolean, private readonly allowed = true) {
    this.req = Object.freeze({ ...req });
  }

  bind(panel: object): void {
    this.bound = panel;
  }

  /** After this nothing is accepted (the surface was closed, expired or handed off). */
  close(): void {
    this.done = true;
  }

  accept(from: object, raw: unknown): Decision | undefined {
    if (this.done || this.bound === undefined || from !== this.bound) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const keys = Object.keys(raw).sort();
    if (keys.length !== 2 || keys[0] !== "choice" || keys[1] !== "type") return undefined;
    const type: unknown = Reflect.get(raw, "type");
    const choice: unknown = Reflect.get(raw, "choice");
    if (type !== "decide" || typeof choice !== "string" || !CHOICES.includes(choice)) return undefined;
    if (choice === "allowSession" && this.req.sessionScope === null) return undefined; // never offered, never accepted
    if (choice !== "deny" && !this.allowed) return undefined;
    if (!this.live(this.req)) { this.done = true; return "deny"; } // expired or no longer this window's: whatever was clicked, the answer is Deny
    this.done = true;
    return choice as Decision;
  }
}

export interface DetailSession {
  /** Identity of the page; messages are accepted only from this object. */
  panel: object;
  /** Settles when the page is gone (closed by the user or by us). */
  closed: Promise<void>;
  /** Opens a read-only preview beside the page. Never decides anything. */
  openPreview(target: PreviewTarget): Promise<void>;
}

/** The editor side. The surface must close when `signal` aborts and must restore the user's previous focus when it closes. */
export interface ApprovalUi {
  /** Opens the page; throws when it cannot be opened (the request is then denied). */
  openDetail(model: DetailModel, onMessage: (from: object, raw: unknown) => void, signal: AbortSignal): DetailSession;
  /** A non-modal message that says why a request was denied without being shown. */
  notify(text: string): void;
}

export interface PromptDeps {
  now(): number;
  ui: ApprovalUi;
  /** Asks the workspace host for the stored proposal or plan (`inspect.subject`). */
  fetchSubject(kind: "proposal" | "plan", id: string): Promise<unknown>;
  /** Asks the workspace host for what the page cannot know (`inspect.approvalPreview`): the shell commands run in, a proposal's before/after files. */
  inspectPreview(payload: { kind: "shell" } | { kind: "proposal"; id: string }): Promise<unknown>;
  /** Where the immutable preview documents of live requests are kept. */
  previews: SnapshotRegistry;
  /** What the gateway knows about the subagent run that asks; undefined when it cannot say. */
  subagentRun?(runId: string): Promise<RunApprovalInfo | undefined>;
  /** Whether the request still belongs to the lease this window holds. */
  current(req: Readonly<ApprovalRequest>): boolean;
  where(): Where;
  /** Non-production test hook. */
  testDecision(): Decision | undefined;
  log(line: string): void;
}

/**
 * Builds the `prompt` the {@link Approvals} queue calls, one request at a time. It rejects when CodeMCP refuses a request nobody
 * could decide: `deny` is a person's answer only (or a request that lapsed, which the queue tells apart itself).
 */
export function createApprovalPrompt(d: PromptDeps): (req: ApprovalRequest, signal: AbortSignal) => Promise<Decision> {
  const refuse = (req: ApprovalRequest, reason: string): never => {
    d.log(`approval ${req.approvalId.slice(0, 8)} denied: ${sanitizeDiagnostic(reason)}`);
    d.ui.notify(t("ui.approval_detail.codemcp_denied", { tool: req.tool, detail: sanitizeDiagnostic(reason) }));
    throw new ProtocolError("ApprovalDenied", `CodeMCP refused this automatically, not the user: ${sanitizeDiagnostic(reason)}`);
  };
  return async (req, signal) => {
    const test = d.testDecision();
    if (test) return test;
    const lapsed = (): boolean => signal.aborted || d.now() >= req.expiresAtUnixMs || !d.current(req);
    if (lapsed()) return "deny"; // stale: nothing is shown

    let subject: SubjectDetail | undefined;
    if (req.subject !== null || SUBJECT_TOOLS.has(req.tool)) {
      try {
        if (req.subject === null) throw new SubjectRefused(t("ui.approval_detail.the_request_does_not_identify_what"));
        subject = validateSubject(req, await d.fetchSubject(req.subject.kind, req.subject.id));
      } catch (e) {
        return refuse(req, e instanceof SubjectRefused ? e.message : t("ui.approval_detail.the_details_could_not_be_read", { value: e instanceof Error ? e.message : "error" }));
      }
      if (lapsed()) return "deny";
    }

    // What the page cannot know itself comes from the workspace host (it may be remote): the shell, a proposal's files.
    let host: HostPreview | undefined;
    const ask = req.preview?.kind === "command" ? { kind: "shell" as const } : subject?.kind === "proposal" ? { kind: "proposal" as const, id: subject.id } : undefined;
    if (ask !== undefined) {
      host = parseHostPreview(await d.inspectPreview(ask).catch(() => undefined));
      if (lapsed()) return "deny";
    }
    const plan = planPreviews(req, subject, host);
    if (plan.refusal !== undefined) return refuse(req, plan.refusal);

    // The run is described by what the gateway knows of it; if it cannot say, the page still says which run asks.
    let run: RunApprovalInfo | undefined;
    if (req.runId !== undefined && d.subagentRun !== undefined) {
      run = await d.subagentRun(req.runId).catch(() => undefined);
      if (lapsed()) return "deny";
    }

    // One controller closes the surface for every reason: the queue's signal, expiry, or the answer itself.
    const ac = new AbortController();
    const onAbort = (): void => ac.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(onAbort, Math.max(0, req.expiresAtUnixMs - d.now()));
    const owner = randomBytes(16).toString("hex");
    try {
      const links = plan.specs.flatMap((spec) => d.previews.add(owner, spec) ?? []);
      const live = (r: Readonly<ApprovalRequest>): boolean => !ac.signal.aborted && d.now() < r.expiresAtUnixMs && d.current(r);
      const gate = new DecisionGate(req, live, subject?.stale !== true);
      const previewGate = new PreviewGate(owner, d.previews, () => live(req));
      let decision: Decision = "deny";
      let session: DetailSession;
      try {
        session = d.ui.openDetail(detailModel(req, d.where(), subject, run, { plan, links, now: d.now() }), (from, raw) => {
          const target = previewGate.accept(from, raw);
          if (target !== undefined) { void session.openPreview(target).catch(() => undefined); return; }
          const c = gate.accept(from, raw);
          if (c !== undefined) { decision = c; ac.abort(); }
        }, ac.signal);
      } catch (e) {
        return refuse(req, t("ui.approval_detail.the_approval_page_could_not_be", { value: e instanceof Error ? e.message : "error" }));
      }
      gate.bind(session.panel);
      previewGate.bind(session.panel);
      await session.closed;
      gate.close();
      previewGate.close();
      // Allow counts only for the very subject the user was shown: look again and refuse any drift.
      if (decision !== "deny" && subject !== undefined && req.subject !== null) {
        try {
          const again = validateSubject(req, await d.fetchSubject(req.subject.kind, req.subject.id));
          if (again.stale || again.text !== subject.text) return refuse(req, t("ui.approval_detail.the_details_changed_while_the_page"));
        } catch (e) {
          return refuse(req, e instanceof SubjectRefused ? e.message : t("ui.approval_detail.the_details_could_not_be_read", { value: e instanceof Error ? e.message : "error" }));
        }
      }
      return decision;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      ac.abort();
      d.previews.revoke(owner);
    }
  };
}
