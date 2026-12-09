// How an approval request is put in front of the user, without the editor: a native Quick Pick for simple requests and a
// trusted detail page (a CSP-restricted webview, rendered here from data the extension host fetched) for requests that carry a
// stored proposal/plan or long arguments. This module is deliberately free of `vscode` so the rules can be tested:
//   - FAIL CLOSED: a request that must show its subject (what `edit_apply` / `git_commit_apply` would do) and cannot show it
//     completely and verified is answered Deny and the user is told, never offered Allow;
//   - only the host decides: the page can post `{type:"decide", choice}` and nothing else, and the message counts only when it
//     comes from the page opened for THIS request, while the request is still pending, unexpired and still the window's;
//   - dismissing, closing, Escape, expiry, a handoff and a host disconnect are all Deny.
import { sanitizeDiagnostic } from "@codemcp/protocol";
import type { ApprovalRequest, Decision } from "./approvals.js";
import type { ManagedApprovalInfo } from "./managed.js";
import { bundleJson, tr } from "../i18n.js";

/** Largest subject (proposal diff or plan) the page will show. Anything bigger is refused: the user must be able to read all of it. */
export const MAX_SUBJECT_BYTES = 512 * 1024;
/** Arguments longer than this are shown on the detail page instead of a Quick Pick. */
export const MAX_QUICK_SUMMARY_CHARS = 400;
export const MAX_QUICK_SUMMARY_LINES = 6;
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
}

export const titleOf = (req: ApprovalRequest): string =>
  req.category === "execute" ? tr("CodeMCP wants to run a command") : req.category === "network" ? tr("CodeMCP wants to use the network") : req.category === "control" ? tr("CodeMCP wants to change CodeMCP state") : tr("CodeMCP wants to change files");

export function detailModel(req: ApprovalRequest, where: Where, subject: SubjectDetail | undefined, managed?: ManagedApprovalInfo): DetailModel {
  return {
    ...(req.managed !== undefined ? { managed: { agentId: req.managed.agentId, attempt: req.managed.attempt, known: managed !== undefined, summary: managed?.summary ?? "", claimedVia: managed?.claimedVia ?? "", scopes: managed?.scopes ?? [] } } : {}),
    title: titleOf(req),
    facts: [
      { label: tr("Action"), value: `${req.tool} (${req.category})` },
      { label: tr("Requested by"), value: tr("{0} via {1}", req.principal, req.transport) },
      { label: tr("Workspace"), value: `${where.workspace} — ${where.remote}` },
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
  const facts = m.facts.map((f) => `<dt>${e(f.label)}</dt><dd>${e(f.value)}</dd>`).join("");
  const mg = m.managed;
  const managed = mg !== undefined
    ? `<section class="managed" aria-labelledby="managed-h"><h2 id="managed-h">${e(tr("Managed agent"))}</h2><p class="warn">${e(tr("This was requested by an autonomous ChatGPT child agent, not by you or a connected client directly."))}</p><dl><dt>${e(tr("Agent"))}</dt><dd>${e(mg.agentId)}</dd><dt>${e(tr("Attempt"))}</dt><dd>${mg.attempt === null ? e(tr("not reported")) : String(mg.attempt)}</dd><dt>${e(tr("Task"))}</dt><dd>${mg.summary !== "" ? e(mg.summary) : e(tr("not known to the gateway"))}</dd><dt>${e(tr("Connected through"))}</dt><dd>${mg.claimedVia !== "" ? e(mg.claimedVia) : e(tr("not reported"))}</dd><dt>${e(tr("Permissions"))}</dt><dd>${mg.known ? (mg.scopes.length > 0 ? e(mg.scopes.join(", ")) : e(tr("none"))) : e(tr("not known"))}</dd></dl></section>`
    : "";
  const summary = m.summary.length > 0 ? `<h2>${e(tr("Arguments"))}</h2><pre class="body" tabindex="0">${e(m.summary.join("\n"))}</pre>` : "";
  const subject = m.subject
    ? `<h2>${m.subject.kind === "proposal" ? e(tr("Edit proposal {0}", m.subject.id)) : e(tr("Commit plan {0}", m.subject.id))}</h2>${m.subject.stale ? `<p class="warn" role="alert">${e(tr("This is out of date: applying it will be refused."))}</p>` : ""}<pre class="body" tabindex="0">${diff(m.subject.text)}</pre>`
    : "";
  const session = m.sessionScope !== null ? `<button type="button" class="secondary" data-choice="allowSession">${e(tr("Allow for this session"))}</button><span class="scope">${e(m.sessionScope)}</span>` : "";
  return `<!doctype html>
<html lang="${escapeHtml(ctx.lang ?? "en")}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(m.title)}</title><link rel="stylesheet" href="${ctx.css}"></head>
<body><main><h1>${e(m.title)}</h1><dl>${facts}</dl>${managed}${summary}${subject}
<div class="actions"><button type="button" data-choice="allowOnce">${e(tr("Allow once"))}</button>${session}<button type="button" class="secondary" data-choice="deny" autofocus>${e(tr("Deny"))}</button></div>
<p class="hint">${e(tr("Closing this tab, pressing Escape or letting the request expire denies it."))}</p></main>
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

  constructor(req: ApprovalRequest, private readonly live: (req: Readonly<ApprovalRequest>) => boolean) {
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
    if (!this.live(this.req)) { this.done = true; return "deny"; } // expired or no longer this window's: whatever was clicked, the answer is Deny
    this.done = true;
    return choice as Decision;
  }
}

export interface QuickPickItemSpec {
  choice: Decision;
  label: string;
  description?: string;
  detail: string;
}
export interface QuickPickSpec {
  title: string;
  placeholder: string;
  /** Read-only context lines shown above the choices. */
  context: string[];
  items: QuickPickItemSpec[];
}

export interface DetailSession {
  /** Identity of the page; messages are accepted only from this object. */
  panel: object;
  /** Settles when the page is gone (closed by the user or by us). */
  closed: Promise<void>;
}

/** The editor side. Both surfaces must close when `signal` aborts and must restore the user's previous focus when they close. */
export interface ApprovalUi {
  /** Resolves with the chosen item, or undefined when dismissed or aborted. */
  quickPick(spec: QuickPickSpec, signal: AbortSignal): Promise<Decision | undefined>;
  openDetail(model: DetailModel, onMessage: (from: object, raw: unknown) => void, signal: AbortSignal): DetailSession;
  /** A non-modal message. */
  notify(text: string): void;
}

export interface PromptDeps {
  now(): number;
  ui: ApprovalUi;
  /** Asks the workspace host for the stored proposal or plan (`inspect.subject`). */
  fetchSubject(kind: "proposal" | "plan", id: string): Promise<unknown>;
  /** What the gateway knows about a managed child agent that asks (its task, how it connected, its permissions); undefined when it cannot say. */
  managedAgent?(agentId: string): Promise<ManagedApprovalInfo | undefined>;
  /** Whether the request still belongs to the lease this window holds. */
  current(req: Readonly<ApprovalRequest>): boolean;
  where(): Where;
  /** Non-production test hook. */
  testDecision(): Decision | undefined;
  log(line: string): void;
}

export function quickPickSpec(req: ApprovalRequest, where: Where): QuickPickSpec {
  const detail = `${req.tool} · ${tr("{0} via {1}", req.principal, req.transport)} · ${where.workspace} (${where.remote})`;
  const items: QuickPickItemSpec[] = [{ choice: "allowOnce", label: tr("Allow once"), detail }];
  if (req.sessionScope !== null) items.push({ choice: "allowSession", label: tr("Allow for this session"), description: req.sessionScope, detail });
  items.push({ choice: "deny", label: tr("Deny"), detail });
  return { title: titleOf(req), placeholder: req.summary.join(" ⏎ "), context: req.summary, items };
}

export const needsDetailPage = (req: ApprovalRequest): boolean =>
  req.managed !== undefined || req.subject !== null || SUBJECT_TOOLS.has(req.tool) || req.summary.length > MAX_QUICK_SUMMARY_LINES || req.summary.reduce((n, l) => n + l.length, 0) > MAX_QUICK_SUMMARY_CHARS;

/** Builds the `prompt` the {@link Approvals} queue calls, one request at a time. */
export function createApprovalPrompt(d: PromptDeps): (req: ApprovalRequest, signal: AbortSignal) => Promise<Decision> {
  const refuse = (req: ApprovalRequest, reason: string): Decision => {
    d.log(`approval ${req.approvalId.slice(0, 8)} denied: ${reason}`);
    d.ui.notify(tr("CodeMCP denied {0}: {1}", req.tool, sanitizeDiagnostic(reason)));
    return "deny";
  };
  return async (req, signal) => {
    const test = d.testDecision();
    if (test) return test;
    if (signal.aborted || d.now() >= req.expiresAtUnixMs || !d.current(req)) return "deny"; // stale: nothing is shown

    let subject: SubjectDetail | undefined;
    if (req.subject !== null || SUBJECT_TOOLS.has(req.tool)) {
      try {
        if (req.subject === null) throw new SubjectRefused(tr("the request does not identify what it applies to"));
        subject = validateSubject(req, await d.fetchSubject(req.subject.kind, req.subject.id));
      } catch (e) {
        return refuse(req, e instanceof SubjectRefused ? e.message : tr("the details could not be read from the workspace host ({0})", e instanceof Error ? e.message : "error"));
      }
      if (signal.aborted || d.now() >= req.expiresAtUnixMs || !d.current(req)) return "deny";
    }

    // A managed child is described by what the gateway knows of it; if it cannot say, the page still says who asks.
    let managed: ManagedApprovalInfo | undefined;
    if (req.managed !== undefined && d.managedAgent !== undefined) {
      managed = await d.managedAgent(req.managed.agentId).catch(() => undefined);
      if (signal.aborted || d.now() >= req.expiresAtUnixMs || !d.current(req)) return "deny";
    }

    // One controller closes the surface for every reason: the queue's signal, expiry, or the answer itself.
    const ac = new AbortController();
    const onAbort = (): void => ac.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(onAbort, Math.max(0, req.expiresAtUnixMs - d.now()));
    const where = d.where();
    try {
      if (!subject && !needsDetailPage(req)) {
        const pick = await d.ui.quickPick(quickPickSpec(req, where), ac.signal);
        if (pick === undefined || ac.signal.aborted || d.now() >= req.expiresAtUnixMs) return "deny";
        return pick === "allowSession" && req.sessionScope === null ? "deny" : pick;
      }
      const gate = new DecisionGate(req, (r) => !ac.signal.aborted && d.now() < r.expiresAtUnixMs && d.current(r));
      let decision: Decision = "deny";
      const session = d.ui.openDetail(detailModel(req, where, subject, managed), (from, raw) => {
        const c = gate.accept(from, raw);
        if (c !== undefined) { decision = c; ac.abort(); }
      }, ac.signal);
      gate.bind(session.panel);
      await session.closed;
      gate.close();
      return decision;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      ac.abort();
    }
  };
}
