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
import { sanitizeDiagnostic } from "@codemcp/protocol";
import type { ApprovalRequest, Decision } from "./approvals.js";
import type { ManagedApprovalInfo } from "./managed.js";
import { bundleJson, tr } from "../i18n.js";
import { parseHostPreview, planPreviews, PreviewGate, type HostPreview, type PreviewLink, type PreviewPlan, type PreviewTarget, type SnapshotRegistry } from "./approval-preview.js";
import { randomBytes } from "node:crypto";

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
  if (want === null) throw new SubjectRefused(tr("the request does not identify what it applies to"));
  if (typeof r !== "object" || r === null) throw new SubjectRefused(tr("the workspace host sent no details"));
  const kind: unknown = Reflect.get(r, "kind");
  const id: unknown = Reflect.get(r, "id");
  const text: unknown = Reflect.get(r, "text");
  const stale: unknown = Reflect.get(r, "stale");
  const truncated: unknown = Reflect.get(r, "truncated");
  if (kind !== want.kind || id !== want.id) throw new SubjectRefused(tr("the details belong to a different request"));
  if (typeof text !== "string" || text.length === 0) throw new SubjectRefused(tr("the workspace host sent empty details"));
  if (typeof stale !== "boolean") throw new SubjectRefused(tr("the details are malformed"));
  if (truncated === true || SHORTENED.test(text)) throw new SubjectRefused(tr("the details were shortened and cannot be shown completely"));
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_SUBJECT_BYTES) throw new SubjectRefused(tr("the details are {0} KiB, more than the {1} KiB that can be shown completely", Math.ceil(bytes / 1024), MAX_SUBJECT_BYTES / 1024));
  return { kind: want.kind, id: want.id, text, stale };
}

/** Control and bidirectional-override characters could hide or reorder text in what the user reads; they are shown as escapes. */
export function visible(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, (c) => `⟦U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟧`);
}

export const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export interface Where {
  workspace: string;
  remote: string;
}

/** What the detail page says about a managed child that asks. `known` is false when the gateway could not describe the agent. */
export interface ManagedDetail { agentId: string; attempt: number | null; known: boolean; summary: string; claimedVia: string; scopes: string[] }

export interface DetailModel {
  title: string;
  facts: { label: string; value: string }[];
  managed?: ManagedDetail;
  summary: string[];
  subject: SubjectDetail | undefined;
  sessionScope: string | null;
  /** The exact command, content or code the call would run or write. */
  exact?: { heading: string; text: string };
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
  return s >= 60 ? tr("{0} min {1} s", Math.floor(s / 60), String(s % 60).padStart(2, "0")) : tr("{0} s", s);
}

export const titleOf = (req: ApprovalRequest): string =>
  req.category === "execute" ? tr("CodeMCP wants to run a command") : req.category === "network" ? tr("CodeMCP wants to use the network") : req.category === "control" ? tr("CodeMCP wants to change CodeMCP state") : tr("CodeMCP wants to change files");

export interface PreviewView { plan: PreviewPlan; links: PreviewLink[]; now: number }

export function detailModel(req: ApprovalRequest, where: Where, subject: SubjectDetail | undefined, managed?: ManagedApprovalInfo, view?: PreviewView): DetailModel {
  return {
    previews: view?.links ?? [],
    notes: view?.plan.notes ?? [],
    ...(view?.plan.exact !== undefined ? { exact: { heading: view.plan.exact.heading, text: view.plan.exact.text } } : {}),
    ...(subject?.stale === true ? { blocked: tr("This request is out of date, so allowing it is not offered. Deny it and ask the client for a new one.") } : {}),
    expiresAtUnixMs: req.expiresAtUnixMs,
    remainingText: remaining(req.expiresAtUnixMs - (view?.now ?? Date.now())),
    ...(req.managed !== undefined ? { managed: { agentId: req.managed.agentId, attempt: req.managed.attempt, known: managed !== undefined, summary: managed?.summary ?? "", claimedVia: managed?.claimedVia ?? "", scopes: managed?.scopes ?? [] } } : {}),
    title: titleOf(req),
    facts: [
      { label: tr("Action"), value: `${req.tool} (${req.category})` },
      { label: tr("Requested by"), value: tr("{0} via {1}", req.principal, req.transport) },
      { label: tr("Workspace"), value: `${where.workspace} — ${where.remote}` },
      ...(view?.plan.facts ?? []),
      { label: tr("Request ID"), value: req.fingerprint.slice(0, 12) },
    ],
    summary: req.summary,
    subject,
    sessionScope: req.sessionScope,
  };
}

export interface PageContext {
  cspSource: string;
  css: string;
  js: string;
  nonce: string;
  /** Display language of the editor (`vscode.env.language`). */
  lang?: string;
}

/** The detail page. Nothing is interpolated unescaped; the CSP forbids everything except our one nonce script and local styles. */
export function detailHtml(ctx: PageContext, m: DetailModel): string {
  const csp = [`default-src 'none'`, `style-src ${ctx.cspSource}`, `script-src 'nonce-${ctx.nonce}'`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  const e = (s: string): string => escapeHtml(visible(s));
  const diff = (t: string): string =>
    t.split("\n").map((l) => `<span class="${l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : ""}">${e(l)}</span>`).join("\n");
  const [before, after = ""] = tr("Expires in {0}. After that this request is denied.", "{0}").split("{0}");
  const facts = m.facts.map((f) => `<dt>${e(f.label)}</dt><dd>${e(f.value)}</dd>`).join("");
  const mg = m.managed;
  const managed = mg !== undefined
    ? `<section class="managed" aria-labelledby="managed-h"><h2 id="managed-h">${e(tr("Managed agent"))}</h2><p class="warn">${e(tr("This was requested by an autonomous ChatGPT child agent, not by you or a connected client directly."))}</p><dl><dt>${e(tr("Agent"))}</dt><dd>${e(mg.agentId)}</dd><dt>${e(tr("Attempt"))}</dt><dd>${mg.attempt === null ? e(tr("not reported")) : String(mg.attempt)}</dd><dt>${e(tr("Task"))}</dt><dd>${mg.summary !== "" ? e(mg.summary) : e(tr("not known to the gateway"))}</dd><dt>${e(tr("Connected through"))}</dt><dd>${mg.claimedVia !== "" ? e(mg.claimedVia) : e(tr("not reported"))}</dd><dt>${e(tr("Permissions"))}</dt><dd>${mg.known ? (mg.scopes.length > 0 ? e(mg.scopes.join(", ")) : e(tr("none"))) : e(tr("not known"))}</dd></dl></section>`
    : "";
  const summary = m.summary.length > 0 ? `<h2>${e(tr("Arguments"))}</h2><pre class="body" tabindex="0">${e(m.summary.join("\n"))}</pre>` : "";
  const subject = m.subject
    ? `<h2>${m.subject.kind === "proposal" ? e(tr("Edit proposal {0}", m.subject.id)) : e(tr("Commit plan {0}", m.subject.id))}</h2>${m.subject.stale ? `<p class="warn" role="alert">${e(tr("This is out of date: applying it will be refused."))}</p>` : ""}<pre class="body" tabindex="0">${diff(m.subject.text)}</pre>`
    : "";
  const exact = m.exact !== undefined ? `<h2>${e(m.exact.heading)}</h2><pre class="body" tabindex="0">${e(m.exact.text)}</pre>` : "";
  const previews = m.previews.length > 0 || m.notes.length > 0
    ? `<section aria-labelledby="preview-h"><h2 id="preview-h">${e(tr("Review in the editor"))}</h2><div class="actions">${m.previews.map((p) => `<button type="button" class="secondary" data-preview="${escapeHtml(p.previewId)}">${e(p.label)}</button>`).join("")}</div>${m.notes.map((n) => `<p class="hint">${e(n)}</p>`).join("")}</section>`
    : "";
  const blocked = m.blocked !== undefined ? `<p class="warn" role="alert">${e(m.blocked)}</p>` : "";
  const session = m.blocked === undefined && m.sessionScope !== null ? `<button type="button" class="secondary" data-choice="allowSession">${e(tr("Allow for this session"))}</button><span class="scope">${e(m.sessionScope)}</span>` : "";
  return `<!doctype html>
<html lang="${escapeHtml(ctx.lang ?? "en")}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(m.title)}</title><link rel="stylesheet" href="${ctx.css}"></head>
<body data-page="approval"><main><h1>${e(m.title)}</h1><dl>${facts}</dl>${managed}${exact}${summary}${subject}${previews}${blocked}
<div class="actions">${m.blocked === undefined ? `<button type="button" data-choice="allowOnce">${e(tr("Allow once"))}</button>` : ""}${session}<button type="button" class="secondary" data-choice="deny" autofocus>${e(tr("Deny"))}</button></div>
<p class="hint">${e(before ?? "")}<span id="countdown" data-expires="${Math.trunc(m.expiresAtUnixMs)}">${e(m.remainingText)}</span>${e(after)} ${e(tr("Closing this tab, pressing Escape or letting the request expire denies it."))}</p></main>
<script nonce="${ctx.nonce}" type="application/json" id="l10n">${bundleJson()}</script>
<script nonce="${ctx.nonce}" src="${ctx.js}"></script></body></html>`;
}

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
  /** What the gateway knows about a managed child agent that asks (its task, how it connected, its permissions); undefined when it cannot say. */
  managedAgent?(agentId: string): Promise<ManagedApprovalInfo | undefined>;
  /** Whether the request still belongs to the lease this window holds. */
  current(req: Readonly<ApprovalRequest>): boolean;
  where(): Where;
  /** Non-production test hook. */
  testDecision(): Decision | undefined;
  log(line: string): void;
}

/** Builds the `prompt` the {@link Approvals} queue calls, one request at a time. */
export function createApprovalPrompt(d: PromptDeps): (req: ApprovalRequest, signal: AbortSignal) => Promise<Decision> {
  const refuse = (req: ApprovalRequest, reason: string): Decision => {
    d.log(`approval ${req.approvalId.slice(0, 8)} denied: ${sanitizeDiagnostic(reason)}`);
    d.ui.notify(tr("CodeMCP denied {0}: {1}", req.tool, sanitizeDiagnostic(reason)));
    return "deny";
  };
  return async (req, signal) => {
    const test = d.testDecision();
    if (test) return test;
    const lapsed = (): boolean => signal.aborted || d.now() >= req.expiresAtUnixMs || !d.current(req);
    if (lapsed()) return "deny"; // stale: nothing is shown

    let subject: SubjectDetail | undefined;
    if (req.subject !== null || SUBJECT_TOOLS.has(req.tool)) {
      try {
        if (req.subject === null) throw new SubjectRefused(tr("the request does not identify what it applies to"));
        subject = validateSubject(req, await d.fetchSubject(req.subject.kind, req.subject.id));
      } catch (e) {
        return refuse(req, e instanceof SubjectRefused ? e.message : tr("the details could not be read from the workspace host ({0})", e instanceof Error ? e.message : "error"));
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

    // A managed child is described by what the gateway knows of it; if it cannot say, the page still says who asks.
    let managed: ManagedApprovalInfo | undefined;
    if (req.managed !== undefined && d.managedAgent !== undefined) {
      managed = await d.managedAgent(req.managed.agentId).catch(() => undefined);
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
        session = d.ui.openDetail(detailModel(req, d.where(), subject, managed, { plan, links, now: d.now() }), (from, raw) => {
          const target = previewGate.accept(from, raw);
          if (target !== undefined) { void session.openPreview(target).catch(() => undefined); return; }
          const c = gate.accept(from, raw);
          if (c !== undefined) { decision = c; ac.abort(); }
        }, ac.signal);
      } catch (e) {
        return refuse(req, tr("the approval page could not be opened ({0})", e instanceof Error ? e.message : "error"));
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
          if (again.stale || again.text !== subject.text) return refuse(req, tr("the details changed while the page was open"));
        } catch (e) {
          return refuse(req, e instanceof SubjectRefused ? e.message : tr("the details could not be read from the workspace host ({0})", e instanceof Error ? e.message : "error"));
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
