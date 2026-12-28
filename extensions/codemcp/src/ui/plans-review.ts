// The review of a work plan: the one place a plan is approved. Free of `vscode` so the rules are testable.
//   - Approval is a human decision made on this dedicated page, which shows the FULL Markdown (exact source and a safe preview),
//     the full ledger, the lint result and, when an earlier revision was approved, what changed since. It is not a gateway
//     approval: it is opened by this editor itself, so no gateway approval, Telegram button, session grant or Full Control mode
//     can reach it.
//   - The page can post exactly `{type:"decide", choice:"approve"|"reject"|"close"}` (reject may carry a comment); a message
//     counts only from the page opened for THIS review, once. The hashes and revisions sent to the store are the ones the page
//     showed; the store re-checks them against the current heads in one transaction. A Conflict approves nothing and reloads
//     the page with a notice. Closing the page, Escape, a different workspace or an editor restart decide nothing.
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { decisionLabels } from "./approval-detail.js";
import type { DecisionView, FactView, SectionView } from "./decision-model.js";
import { isConflict, loadPlanDetail, parseSessions, type Ledger, type PlanDetail, type PlanLint } from "./plans.js";

export const MAX_COMMENT = 4000;

export interface ReviewModel {
  /** The workspace the plan belongs to; every call goes there, and a window that moved on decides nothing. */
  identity: string;
  workspaceLabel: string;
  planId: string;
  title: string;
  status: string;
  revision: number;
  ledgerVersion: number;
  bodyHash: string;
  ledgerHash: string;
  bodyBytes: number;
  author: string;
  body: string;
  ledger: Ledger;
  lint: PlanLint;
  /** What was approved before, to compare with. */
  previous?: { revision: number; ledgerVersion: number; body: string; ledger: Ledger };
  /** The folder whose own store holds the plan. */
  project?: string;
  /** Why the page was opened again (the plan changed while it was open). */
  notice?: string;
  /** The plan-mode session that submitted the plan, when it is listed now and still planning: Approve can end its Plan Mode. */
  endSession?: { handle: string };
}

export function reviewModel(detail: PlanDetail, identity: string, workspaceLabel: string, notice?: string, endHandle?: string): ReviewModel {
  const r = detail.read;
  const a = detail.approved;
  const prev = a ? { revision: a.revision, ledgerVersion: a.ledgerVersion, body: a.body, ledger: a.ledger } : undefined;
  return {
    identity, workspaceLabel, ...(r.plan.project !== undefined ? { project: r.plan.project } : {}), planId: r.plan.planId, title: r.plan.title, status: r.plan.status, revision: r.revision, ledgerVersion: r.ledgerVersion, bodyHash: r.bodyHash, ledgerHash: r.ledgerHash,
    bodyBytes: r.bodyBytes, author: r.author, body: r.body, ledger: r.ledger, lint: detail.lint, ...(prev ? { previous: prev } : {}), ...(notice !== undefined ? { notice } : {}),
    ...(endHandle !== undefined ? { endSession: { handle: endHandle } } : {}),
  };
}

// ------------------------------------------------------------------------------------------------ text of the page

const bullets = (items: readonly string[]): string => items.map((x) => `  - ${x}`).join("\n");

/** The whole ledger as plain text: every field the store holds, in the order the plan's sections use. */
export function ledgerText(l: Ledger): string {
  const out: string[] = [];
  out.push(`${t("ui.plans_review.goal")}: ${l.goal.text}`);
  if (l.goal.successCriteria.length > 0) out.push(`${t("ui.plans_review.success_criteria")}:\n${bullets(l.goal.successCriteria)}`);
  if (l.constraints.fixed.length > 0) out.push(`${t("ui.plans_review.fixed_constraints")}:\n${bullets(l.constraints.fixed)}`);
  if (l.constraints.userSet.length > 0) out.push(`${t("ui.plans_review.constraints_you_set")}:\n${bullets(l.constraints.userSet)}`);
  out.push(`${t("ui.plans_review.locked_decisions")} (${l.lockedDecisions.length}):`);
  for (const d of l.lockedDecisions) out.push(`  ${d.id}: ${d.decision}\n    ${t("ui.plans_review.why")}: ${d.why}\n    ${t("ui.plans_review.rejected")}: ${d.rejectedAlternatives.join("; ")}\n    ${t("ui.plans_review.source")}: ${d.source}`);
  out.push(`${t("ui.plans_review.open_items")} (${l.openItems.length}):`);
  for (const o of l.openItems) out.push(`  ${o.id}${o.blocking ? ` [${t("ui.plans_review.blocking")}]` : ""}: ${o.text}${o.recommendedDefault !== undefined ? `\n    ${t("ui.plans_review.recommended_default")}: ${o.recommendedDefault}` : ""}`);
  out.push(`${t("ui.plans_review.assumptions")} (${l.assumptions.length}):`);
  for (const a of l.assumptions) out.push(`  [${a.tag}] ${a.text}`);
  out.push(`${t("ui.plans_review.risks")} (${l.risks.length}):`);
  for (const k of l.risks) out.push(`  ${k.risk}\n    ${t("ui.plans_review.mitigation")}: ${k.mitigation}`);
  out.push(`${t("ui.plans_review.sources")} (${l.sources.length}):`);
  for (const s of l.sources) out.push(`  [${s.tag}] ${s.url} (${s.readOn}): ${s.supports}`);
  out.push(`${t("ui.plans_review.steps")} (${l.steps.length}):`);
  for (const s of l.steps) {
    out.push(`  ${s.id}: ${s.title}${s.parallelizable ? ` [${t("ui.plans_review.parallel")}]` : ""}${s.dependsOn.length > 0 ? `\n    ${t("ui.plans_review.depends_on")}: ${s.dependsOn.join(", ")}` : ""}`);
    if (s.description !== undefined && s.description !== "") out.push(`    ${s.description}`);
    for (const c of s.acceptanceCriteria) out.push(`    ${t("ui.plans_review.accept")}: ${c}`);
    for (const v of s.verification) out.push(`    ${t("ui.plans_review.verify")} (${v.type}): ${v.value}`);
  }
  return out.join("\n");
}

const MAX_DIFF_CELLS = 4_000_000;

/**
 * A line diff of two texts in unified style (`+` added, `-` removed, a space for the three lines of context around a change),
 * or the whole old text removed and the whole new text added when the changed middle is too large to compare cheaply.
 */
export function diffText(before: string, after: string): string {
  const a = before.split("\n");
  const b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const ma = a.slice(head, a.length - tail);
  const mb = b.slice(head, b.length - tail);
  const ops: { op: " " | "+" | "-"; text: string }[] = a.slice(0, head).map((text) => ({ op: " " as const, text }));
  if (ma.length * mb.length > MAX_DIFF_CELLS) {
    for (const text of ma) ops.push({ op: "-", text });
    for (const text of mb) ops.push({ op: "+", text });
  } else {
    const w = mb.length + 1;
    const lcs = new Uint32Array((ma.length + 1) * w);
    for (let i = ma.length - 1; i >= 0; i -= 1) for (let j = mb.length - 1; j >= 0; j -= 1) lcs[i * w + j] = ma[i] === mb[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < ma.length && j < mb.length) {
      if (ma[i] === mb[j]) { ops.push({ op: " ", text: ma[i]! }); i += 1; j += 1; }
      else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) { ops.push({ op: "-", text: ma[i]! }); i += 1; }
      else { ops.push({ op: "+", text: mb[j]! }); j += 1; }
    }
    for (; i < ma.length; i += 1) ops.push({ op: "-", text: ma[i]! });
    for (; j < mb.length; j += 1) ops.push({ op: "+", text: mb[j]! });
  }
  for (const text of a.slice(a.length - tail)) ops.push({ op: " ", text });
  if (!ops.some((o) => o.op !== " ")) return "";
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((o, k) => { if (o.op !== " ") for (let n = Math.max(0, k - 3); n <= Math.min(ops.length - 1, k + 3); n += 1) keep[n] = true; });
  const out: string[] = [];
  let gap = false;
  ops.forEach((o, k) => {
    if (!keep[k]) { gap = true; return; }
    if (gap && out.length > 0) out.push("@@");
    gap = false;
    out.push(`${o.op}${o.text}`);
  });
  return out.join("\n");
}

const findings = (items: { code: string; message: string; where?: string }[], kind: string): string[] => items.map((f) => `${kind} ${f.code}${f.where !== undefined ? ` (${f.where})` : ""}: ${f.message}`);

/** What the review page shows, as the model the page renders. */
export function reviewView(m: ReviewModel): DecisionView {
  const canApprove = m.status === "in_review";
  const facts: FactView[] = [
    { label: t("ui.plans_review.plan"), value: `${m.title} (${m.planId})`, strong: true },
    { label: t("common.workspace"), value: m.workspaceLabel },
    ...(m.project !== undefined ? [{ label: t("ui.approval_preview.workspace_folder"), value: m.project, strong: true }] : []),
    { label: t("ui.plans_review.status"), value: m.status },
    { label: t("ui.plans_review.revision"), value: `${m.revision}` },
    { label: t("ui.plans_review.ledger_version"), value: `${m.ledgerVersion}` },
    { label: t("ui.plans_review.body_hash"), value: m.bodyHash },
    { label: t("ui.plans_review.ledger_hash"), value: m.ledgerHash },
    { label: t("ui.plans_review.size"), value: t("ui.plans_review.bytes", { value: m.bodyBytes }) },
    { label: t("ui.plans_review.written_by"), value: m.author },
  ];
  const lintLines = [...findings(m.lint.errors, t("ui.plans_review.error")), ...findings(m.lint.warnings, t("ui.plans_review.warning"))];
  const sections: SectionView[] = [];
  if (m.notice !== undefined) sections.push({ kind: "alert", role: "alert", text: m.notice });
  if (!canApprove) sections.push({ kind: "alert", role: "alert", text: t("ui.plans_review.this_plan_is_not_waiting_for_review", { status: m.status }) });
  sections.push({ kind: "alert", role: "note", text: t("ui.plans_review.the_plan_was_written_by_an_agent") });
  sections.push({ kind: "facts", facts });
  sections.push(m.lint.errors.length > 0
    ? { kind: "code", heading: t("ui.plans_review.lint"), text: lintLines.join("\n"), diff: false, alert: t("ui.plans_review.lint_found_errors_the_plan_cannot_be_approved_as_submitted") }
    : lintLines.length > 0
      ? { kind: "code", heading: t("ui.plans_review.lint"), text: lintLines.join("\n"), diff: false }
      : { kind: "alert", role: "note", text: t("ui.plans_review.lint_found_nothing_to_report") });
  sections.push({ kind: "markdown", heading: t("ui.plans_review.preview"), text: m.body });
  sections.push({ kind: "code", heading: t("ui.plans_review.markdown_source"), text: m.body, diff: false });
  sections.push({ kind: "code", heading: t("ui.plans_review.ledger"), text: ledgerText(m.ledger), diff: false });
  if (m.previous) {
    const { revision, ledgerVersion } = m.previous;
    const text = diffText(m.previous.body, m.body);
    const ledger = diffText(ledgerText(m.previous.ledger), ledgerText(m.ledger));
    if (text === "" && ledger === "") sections.push({ kind: "alert", role: "note", text: t("ui.plans_review.nothing_changed_since_the_approved_revision", { revision }) });
    else {
      sections.push({ kind: "code", heading: t("ui.plans_review.changes_since_revision", { revision }), text: text === "" ? t("ui.plans_review.the_text_is_the_same_only_the_ledger_changed") : text, diff: text !== "" });
      sections.push({ kind: "code", heading: t("ui.plans_review.ledger_changes_since_version", { version: ledgerVersion }), text: ledger === "" ? t("ui.plans_review.the_ledger_is_the_same_only_the_text_changed") : ledger, diff: ledger !== "" });
    }
  } else sections.push({ kind: "alert", role: "note", text: t("ui.plans_review.no_earlier_revision_was_approved") });
  return {
    page: "work-plan",
    title: t("ui.plans_review.review_plan", { title: m.title }),
    lead: t("ui.plans_review.read_all_of_it_approving_pins_revision_and_both_hashes", { revision: m.revision }),
    sections,
    actions: {
      ...(canApprove ? { positive: { label: t("common.approve") } } : {}),
      ...(canApprove && m.endSession ? { approveEnd: { label: t("ui.plans_review.approve_and_end_that_session_s_plan_mode") } } : {}),
      deny: { label: t("ui.plans_review.reject") },
      close: { label: t("ui.plans_review.close_without_deciding") },
      comment: { label: t("ui.plans_review.comment_for_the_agent"), placeholder: t("ui.plans_review.what_should_change") },
    },
    footer: t("ui.plans_review.closing_this_tab_escape_changing_workspace_or_restarting_decide_nothing"),
    labels: decisionLabels(),
  };
}

// ------------------------------------------------------------------------------------------------ the gate

export type ReviewChoice = { choice: "approve" | "approveEnd" } | { choice: "reject"; comment?: string } | { choice: "close" };

/** The host's one-shot validation of what the page posts. */
export class ReviewGate {
  private bound: object | undefined;
  private done = false;

  constructor(private readonly canApprove: boolean, private readonly canEnd = false) {}

  bind(panel: object): void { this.bound = panel; }

  /** After this nothing is accepted (the page closed or the decision was taken). */
  close(): void { this.done = true; }

  accept(from: object, raw: unknown): ReviewChoice | undefined {
    if (this.done || this.bound === undefined || from !== this.bound) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const keys = Object.keys(raw).sort();
    const type: unknown = Reflect.get(raw, "type");
    const choice: unknown = Reflect.get(raw, "choice");
    const comment: unknown = Reflect.get(raw, "comment");
    if (type !== "decide") return undefined;
    if (choice === "reject") {
      if (!(keys.length === 2 || (keys.length === 3 && keys[1] === "comment")) || (comment !== undefined && (typeof comment !== "string" || comment.length > MAX_COMMENT))) return undefined;
      this.done = true;
      const text = typeof comment === "string" ? comment.trim() : "";
      return text === "" ? { choice } : { choice, comment: text };
    }
    if (keys.length !== 2 || (choice !== "approve" && choice !== "approveEnd" && choice !== "close")) return undefined;
    if (choice === "approve" && !this.canApprove) return undefined;
    if (choice === "approveEnd" && !(this.canApprove && this.canEnd)) return undefined;
    this.done = true;
    return { choice };
  }
}

// ------------------------------------------------------------------------------------------------ the flow

export interface ReviewPage {
  /** Identity of the page; messages are accepted only from this object. */
  panel: object;
  /** Settles when the page is gone (closed by the user or by us). */
  closed: Promise<void>;
  reveal(): void;
}

export interface ReviewUi {
  /** Opens the themed page; throws when it cannot be opened or rendered (nothing is decided then). */
  open(model: ReviewModel, onMessage: (from: object, raw: unknown) => void, signal: AbortSignal): ReviewPage;
  say(level: "info" | "warn", text: string): void;
}

export interface ReviewDeps {
  /** The workspace host (`plans.call` acts as the signed-in user). */
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The gateway (`plansession.list`, `plansession.end`). */
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The workspace identity of this window now. */
  identity(): string | undefined;
  workspaceLabel(): string;
  ui: ReviewUi;
  /** Redraws what shows plans. */
  refresh(): Promise<void>;
  log(line: string): void;
}

interface Open { page: ReviewPage; ac: AbortController; gate: ReviewGate }

/** The review pages of this window: one per plan. */
export class PlanReviews {
  private readonly open = new Map<string, Open>();

  constructor(private readonly d: ReviewDeps) {}

  /** Opens (or reveals) the review of a plan, reading its current revision and ledger now. */
  async review(planId: string): Promise<void> {
    const open = this.open.get(planId);
    if (open) { open.page.reveal(); return; }
    await this.show(planId, undefined);
  }

  /** Closes every page without deciding anything. */
  dispose(): void {
    for (const o of [...this.open.values()]) { o.gate.close(); o.ac.abort(); }
    this.open.clear();
  }

  private async show(planId: string, notice: string | undefined): Promise<void> {
    const identity = this.d.identity();
    if (identity === undefined) { this.d.ui.say("warn", t("ui.plans_review.no_workspace_is_active_in_this_window")); return; }
    const detail = await loadPlanDetail((method, args) => this.d.host("plans.call", { identity, method, args }), planId);
    // The submitting session is offered only while the gateway still lists it as planning; a failed lookup just means no such button.
    const handle = detail.read.plan.submittedSessionHandle;
    const live = handle === null ? undefined : (parseSessions(await this.d.gateway("plansession.list", {}).catch(() => ({}))) ?? []).find((s) => s.handle === handle);
    const model = reviewModel(detail, identity, this.d.workspaceLabel(), notice, live?.handle);
    const gate = new ReviewGate(model.status === "in_review", model.endSession !== undefined);
    const ac = new AbortController();
    const page = this.d.ui.open(model, (from, raw) => { void this.onMessage(model, gate, from, raw); }, ac.signal);
    gate.bind(page.panel);
    const entry: Open = { page, ac, gate };
    this.open.set(planId, entry);
    void page.closed.then(() => { gate.close(); if (this.open.get(planId) === entry) this.open.delete(planId); });
  }

  private async onMessage(m: ReviewModel, gate: ReviewGate, from: object, raw: unknown): Promise<void> {
    const choice = gate.accept(from, raw);
    if (choice === undefined) return;
    const entry = this.open.get(m.planId);
    const end = (): void => { entry?.ac.abort(); if (entry && this.open.get(m.planId) === entry) this.open.delete(m.planId); };
    if (choice.choice === "close") { end(); return; }
    if (this.d.identity() !== m.identity) {
      end();
      this.d.ui.say("warn", t("ui.plans_review.the_workspace_changed_so_nothing_was_decided"));
      return;
    }
    const call = (method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => this.d.host("plans.call", { identity: m.identity, method, args });
    try {
      if (choice.choice === "approve" || choice.choice === "approveEnd") {
        // Exactly what the page showed: the store refuses when any of it is no longer the head or the submitted record.
        await call("approve", { planId: m.planId, bodyRevision: m.revision, bodyHash: m.bodyHash, ledgerVersion: m.ledgerVersion, ledgerHash: m.ledgerHash });
        end();
        this.d.ui.say("info", t("ui.plans_review.approved_revision_agents_can_now_read_it", { title: m.title, revision: m.revision }));
        if (choice.choice === "approveEnd" && m.endSession) {
          // The approval stands whatever happens here.
          try {
            await this.d.gateway("plansession.end", { handle: m.endSession.handle });
            this.d.ui.say("info", t("ui.plans_review.plan_mode_ended_for_the_session_that_submitted_the_plan"));
          } catch (e) {
            this.d.ui.say("warn", t("ui.plans_review.approved_but_plan_mode_was_not_ended", { detail: sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed")) }));
          }
        }
      } else if (choice.choice === "reject") {
        await call("reject", { planId: m.planId, ...(choice.comment !== undefined ? { comment: choice.comment } : {}) });
        end();
        this.d.ui.say("info", t("ui.plans_review.sent_back_to_draft", { title: m.title }));
      }
    } catch (e) {
      end();
      if (isConflict(e)) {
        // The plan changed since it was submitted: nothing was approved. The page is replaced with the current version.
        this.d.ui.say("warn", t("ui.plans_review.the_plan_changed_since_it_was_submitted_nothing_was_decided"));
        await this.show(m.planId, t("ui.plans_review.the_plan_changed_while_this_page_was_open")).catch((err: unknown) => { this.d.log(`plan review reload failed: ${sanitizeDiagnostic(err instanceof Error ? err.message : "error")}`); });
      } else {
        const why = sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed"));
        this.d.log(`plan review: ${m.planId} ${choice.choice} failed: ${why}`);
        this.d.ui.say("warn", t("ui.plans_review.could_not_record_the_decision", { detail: why }));
      }
    }
    await this.d.refresh().catch(() => undefined);
  }
}
