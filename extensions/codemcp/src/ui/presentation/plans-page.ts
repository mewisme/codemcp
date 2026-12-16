// The Plans page of the Control Center: the work plans of this workspace (a list, and one plan's details in four sections) and the
// Plan Mode sessions. Everything is built from what the plan store and the gateway answered; every control is an in-page action
// or an allowlisted command. Approving is NOT a button here: Review opens the dedicated page that shows the whole plan first.
import { t } from "../../i18n.js";
import { redactReport, type UiState } from "../models.js";
import { PLAN_ID, blockedBy, maskHandle, shortWorkspace, type PlanDetail, type PlanSession, type PlanStatus, type PlanSummary } from "../plans.js";
import { visible } from "../escape.js";
import type { Button } from "./actions.js";
import type { Block, Cell, GridRow, Item, Tone } from "./blocks.js";
import { ago, agoBare, plain } from "./copy.js";
import type { ViewState } from "./pages.js";

export const PLAN_TABS = ["draft", "ledger", "history", "implement"] as const;
export type PlanTab = (typeof PLAN_TABS)[number];
export const isPlanTab = (v: unknown): v is PlanTab => typeof v === "string" && (PLAN_TABS as readonly string[]).includes(v);

/** The most Markdown shown on the page itself; the editor opens the whole plan. */
const MAX_BODY_CHARS = 60_000;
const MAX_ROWS = 200;

const tabLabel = (tab: PlanTab): string => {
  switch (tab) {
    case "draft": return t("presentation.plans_page.draft");
    case "ledger": return t("presentation.plans_page.ledger_and_review");
    case "history": return t("presentation.plans_page.history");
    case "implement": return t("presentation.plans_page.implement");
  }
};

const unavailable = (what: string, why: string | undefined): Block => ({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages.unavailable", { what }), text: why ? plain(redactReport(why), 200) : t("presentation.pages.the_host_has_not_answered_yet") });

const shortHash = (h: string): string => (h.length > 19 ? h.slice(0, 19) : h);

function statusCell(p: PlanSummary): Cell {
  if (p.archived) return { text: t("presentation.plans_page.archived"), icon: "archive", tone: "neutral" };
  const words: Record<PlanStatus, { text: string; icon: string; tone: Tone }> = {
    draft: { text: t("presentation.plans_page.draft"), icon: "edit", tone: "neutral" },
    in_review: { text: t("presentation.plans_page.waiting_for_your_review"), icon: "bell-dot", tone: "warn" },
    approved: { text: p.hasNewerDraft ? t("presentation.plans_page.approved_newer_draft") : t("presentation.plans_page.approved"), icon: "verified-filled", tone: "ok" },
    archived: { text: t("presentation.plans_page.archived"), icon: "archive", tone: "neutral" },
  };
  return words[p.status];
}

const when = (st: UiState, ms: number): string => (ms > 0 ? ago(st.now - ms) : "");

function reviewButton(p: PlanSummary, primary: boolean): Button {
  return { label: t("presentation.plans_page.review"), icon: "eye", action: "plans.review", target: p.planId, primary };
}

// ------------------------------------------------------------------------------------------------ the list

function sessionRow(st: UiState, s: PlanSession): GridRow {
  const state: Cell = s.state === "awaiting-enrollment"
    ? { text: t("presentation.plans_page.waiting_to_be_enrolled"), icon: "question", tone: "warn" }
    : s.state === "enrolled" ? { text: t("presentation.plans_page.enrolled"), icon: "pass", tone: "ok" } : { text: t("presentation.plans_page.planning"), icon: "pass", tone: "ok" };
  const left = s.idleExpiresAtUnixMs - st.now;
  const actions: Button[] = [];
  if (s.state === "awaiting-enrollment") actions.push({ label: t("presentation.plans_page.enroll_as_main_agent"), icon: "account", action: "plans.session.enroll", target: s.handle });
  actions.push({ label: t("presentation.plans_page.end_plan_mode"), icon: "debug-stop", action: "plans.session.end", target: s.handle });
  return {
    id: `plansession.${s.handle}`,
    cells: [
      { text: maskHandle(s.handle), strong: true },
      { text: `${plain(s.principal, 40)} (${plain(s.transport, 30)})` },
      { text: plain(shortWorkspace(s.workspace), 12) },
      state,
      { text: left > 0 ? t("presentation.plans_page.in_value", { value: agoBare(left) }) : t("presentation.plans_page.expired") },
    ],
    actions,
  };
}

function sessionsBlocks(st: UiState): Block[] {
  const blocks: Block[] = [{ t: "heading", text: t("presentation.plans_page.plan_mode_sessions"), level: 3 }, { t: "text", small: true, text: t("presentation.plans_page.plan_mode_belongs_to_one_conversation_of_one_main_agent_it_never_locks_the_workspace_and_other_agents_keep_working") }];
  if (!st.planSessions) return [...blocks, unavailable(t("presentation.plans_page.plan_mode_sessions"), st.planSessionsError)];
  blocks.push({ t: "grid", label: t("presentation.plans_page.plan_mode_sessions"), pagination: false, compact: true,
    head: [t("presentation.plans_page.session"), t("presentation.plans_page.agent"), t("common.workspace"), t("presentation.plans_page.state"), t("presentation.plans_page.idle_expiry")],
    rows: st.planSessions.slice(0, MAX_ROWS).map((s) => sessionRow(st, s)),
    empty: { title: t("presentation.plans_page.no_session_is_in_plan_mode"), text: t("presentation.plans_page.an_agent_enters_plan_mode_with_plan_mode_enter_it_appears_here") } });
  return blocks;
}

function listBlocks(st: UiState, plans: PlanSummary[]): Block[] {
  const blocks: Block[] = [];
  const waiting = plans.filter((p) => p.status === "in_review" && !p.archived);
  if (waiting.length > 0) {
    blocks.push({ t: "banner", tone: "warn", icon: "bell-dot", title: t("presentation.plans_page.plans_are_waiting_for_your_review", { value: waiting.length }), text: t("presentation.plans_page.an_agent_submitted_them_nothing_is_approved_until_you_read_the_whole_plan_and_approve"), actions: waiting.slice(0, 3).map((p) => ({ ...reviewButton(p, true), label: t("presentation.plans_page.review_plan", { title: plain(p.title, 40) }) })) });
  }
  blocks.push({ t: "text", small: true, text: t("presentation.plans_page.plans_belong_to_this_workspace_agents_write_them_you_approve_them_and_another_agent_implements_the_approved_revision") });
  blocks.push({ t: "grid", label: t("presentation.plans_page.plans"), pagination: false,
    head: [t("presentation.plans_page.plan"), t("presentation.plans_page.status"), t("presentation.plans_page.revision"), t("presentation.plans_page.progress"), t("presentation.plans_page.updated")],
    rows: plans.slice(0, MAX_ROWS).map((p): GridRow => ({
      id: `plan.${p.planId}`,
      select: { label: plain(p.title, 80), icon: "chevron-right", action: "ui.plans.select", target: p.planId },
      cells: [
        { text: plain(p.title, 80), strong: true },
        statusCell(p),
        { text: p.approved ? `${p.revision} · ${t("presentation.plans_page.approved")} ${p.approved.revision}` : `${p.revision}` },
        { text: p.progress && p.progress.total > 0 ? t("presentation.plans_page.value_of_value_done", { done: p.progress.done, total: p.progress.total }) : "" },
        { text: when(st, p.updatedAtUnixMs) },
      ],
      ...(p.status === "in_review" && !p.archived ? { actions: [reviewButton(p, false)] } : {}),
    })),
    empty: { title: t("presentation.plans_page.no_plans_yet"), text: t("presentation.plans_page.an_agent_creates_a_plan_with_plan_create_it_appears_here_for_you_to_read_and_approve") } });
  return [...blocks, ...sessionsBlocks(st)];
}

// ------------------------------------------------------------------------------------------------ one plan

const tabs = (tab: PlanTab): Block => ({ t: "filters", tabs: true, label: t("presentation.plans_page.plan_sections"), items: PLAN_TABS.map((id) => ({ label: tabLabel(id), action: "ui.plans.tab" as const, target: id, active: id === tab })) });

function draftTab(st: UiState, d: PlanDetail): Block[] {
  const r = d.read;
  const blocks: Block[] = [{ t: "facts", items: [
    { k: t("presentation.plans_page.revision"), v: `${r.revision}` },
    { k: t("presentation.plans_page.body_hash"), v: r.bodyHash },
    { k: t("presentation.plans_page.written_by"), v: plain(r.author, 60) },
    { k: t("presentation.plans_page.size"), v: t("presentation.plans_page.value_bytes", { value: r.bodyBytes }) },
    { k: t("presentation.plans_page.saved"), v: when(st, r.createdAtUnixMs) },
  ] }];
  if (r.plan.hasNewerDraft) blocks.push({ t: "text", tone: "warn", text: t("presentation.plans_page.this_draft_is_newer_than_the_approved_revision_the_approved_one_is_unchanged") });
  const shown = r.body.length > MAX_BODY_CHARS ? r.body.slice(0, MAX_BODY_CHARS) : r.body;
  if (r.body.length > MAX_BODY_CHARS) blocks.push({ t: "text", small: true, tone: "warn", text: t("presentation.plans_page.only_the_first_characters_are_shown_here_open_the_plan_in_the_editor_for_all_of_it", { value: MAX_BODY_CHARS }) });
  blocks.push({ t: "pre", label: t("presentation.plans_page.markdown_source"), text: visible(shown) });
  return blocks;
}

function ledgerTab(st: UiState, d: PlanDetail): Block[] {
  const r = d.read;
  const l = r.ledger;
  const blocks: Block[] = [];
  if (d.status.line !== "") blocks.push({ t: "text", text: plain(d.status.line, 300) });
  if (d.lint.errors.length > 0) blocks.push({ t: "banner", tone: "error", icon: "error", title: t("presentation.plans_page.the_plan_cannot_be_submitted_as_it_is"), text: t("presentation.plans_page.fix_these_first") }, { t: "steps", label: t("presentation.plans_page.errors"), bullets: true, items: d.lint.errors.map((f) => plain(`${f.code}: ${f.message}`, 300)) });
  if (d.lint.warnings.length > 0) blocks.push({ t: "disclosure", summary: t("presentation.plans_page.warnings_value", { value: d.lint.warnings.length }), open: d.lint.errors.length === 0, blocks: [{ t: "steps", label: t("presentation.plans_page.warnings"), bullets: true, items: d.lint.warnings.map((f) => plain(`${f.code}: ${f.message}`, 300)) }] });
  blocks.push({ t: "heading", text: t("presentation.plans_page.locked_decisions"), level: 3 });
  blocks.push({ t: "list", label: t("presentation.plans_page.locked_decisions"), items: l.lockedDecisions.map((x): Item => ({
    id: `decision.${x.id}`,
    title: plain(`${x.id}: ${x.decision}`, 200),
    ...(x.why !== "" ? { text: plain(x.why, 300) } : {}),
    meta: [...(x.rejectedAlternatives.length > 0 ? [t("presentation.plans_page.rejected_value", { value: plain(x.rejectedAlternatives.join("; "), 200) })] : [])],
    status: x.source === "user" ? { label: t("presentation.plans_page.locked_by_you"), tone: "ok", icon: "lock" } : { label: t("presentation.plans_page.reported_by_the_agent"), tone: "neutral", icon: "question" },
    ...(x.source === "user" ? {} : { actions: [{ label: t("presentation.plans_page.lock_decision"), icon: "lock", action: "plans.lockDecision" as const, target: `${r.plan.planId}:${x.id}` }] }),
  })), empty: { title: t("presentation.plans_page.no_decisions_yet"), text: t("presentation.plans_page.the_agent_records_what_was_decided_and_why") } });
  blocks.push({ t: "heading", text: t("presentation.plans_page.open_items"), level: 3 });
  blocks.push({ t: "list", label: t("presentation.plans_page.open_items"), items: l.openItems.map((x): Item => ({
    id: `open.${x.id}`,
    title: plain(`${x.id}: ${x.text}`, 200),
    ...(x.recommendedDefault !== undefined ? { text: t("presentation.plans_page.recommended_value", { value: plain(x.recommendedDefault, 300) }) } : {}),
    status: x.blocking ? { label: t("presentation.plans_page.blocking"), tone: "warn", icon: "warning" } : { label: t("presentation.plans_page.open"), tone: "neutral", icon: "circle-outline" },
  })), empty: { title: t("presentation.plans_page.nothing_is_open"), text: t("presentation.plans_page.every_question_is_decided") } });
  if (l.risks.length > 0) blocks.push({ t: "table", label: t("presentation.plans_page.risks"), head: [t("presentation.plans_page.risk"), t("presentation.plans_page.mitigation_or_rollback")], rows: l.risks.map((k) => [plain(k.risk, 300), plain(k.mitigation, 300)]) });
  if (l.assumptions.length > 0) blocks.push({ t: "table", label: t("presentation.plans_page.assumptions"), head: [t("presentation.plans_page.tag"), t("presentation.plans_page.assumption")], rows: l.assumptions.map((a) => [plain(a.tag, 4), plain(a.text, 300)]) });
  if (l.sources.length > 0) blocks.push({ t: "table", label: t("presentation.plans_page.sources"), head: [t("presentation.plans_page.tag"), t("presentation.plans_page.source"), t("presentation.plans_page.read_on"), t("presentation.plans_page.supports")], rows: l.sources.map((s) => [plain(s.tag, 4), plain(s.url, 200), plain(s.readOn, 20), plain(s.supports, 200)]) });
  blocks.push({ t: "heading", text: t("presentation.plans_page.steps"), level: 3 });
  blocks.push({ t: "grid", label: t("presentation.plans_page.steps"), pagination: false, compact: true,
    head: [t("presentation.plans_page.step"), t("presentation.plans_page.title"), t("presentation.plans_page.waits_for"), t("presentation.plans_page.verification"), t("presentation.plans_page.state")],
    rows: l.steps.slice(0, MAX_ROWS).map((s): GridRow => {
      const run = d.progress?.steps.find((x) => x.id === s.id)?.state;
      const waiting = blockedBy(s, d.progress);
      return { id: `step.${s.id}`, cells: [
        { text: plain(s.id, 40), strong: true },
        { text: plain(s.title, 160) },
        { text: s.dependsOn.length > 0 ? plain(s.dependsOn.join(", "), 80) : t("presentation.plans_page.nothing") },
        { text: s.verification.length > 0 ? t("presentation.plans_page.value_checks", { value: s.verification.length }) : t("presentation.plans_page.none_listed"), ...(s.verification.length === 0 ? { tone: "warn" as const } : {}) },
        run !== undefined ? { text: plain(run, 20) } : { text: d.read.plan.approved && waiting.length > 0 ? t("presentation.plans_page.blocked_by_value", { value: plain(waiting.join(", "), 60) }) : "" },
      ] };
    }),
    empty: { title: t("presentation.plans_page.no_steps_yet"), text: t("presentation.plans_page.the_steps_are_the_ledger_s_canonical_list_of_work") } });
  blocks.push({ t: "heading", text: t("presentation.plans_page.comments"), level: 3 });
  blocks.push({ t: "buttons", label: t("presentation.plans_page.comment_actions"), items: [{ label: t("presentation.plans_page.add_comment"), icon: "comment", action: "plans.comment", target: r.plan.planId }] });
  blocks.push({ t: "list", label: t("presentation.plans_page.comments"), items: d.comments.slice(0, MAX_ROWS).map((c): Item => ({
    id: `comment.${c.commentId}`,
    title: plain(c.text, 300),
    subtitle: `${plain(c.author, 40)} · ${when(st, c.createdAtUnixMs)} · ${t("presentation.plans_page.revision_value", { value: c.revision })}`,
    status: c.resolved ? { label: t("presentation.plans_page.resolved"), tone: "ok", icon: "check" } : { label: t("presentation.plans_page.open"), tone: "warn", icon: "comment" },
    ...(c.resolved ? {} : { actions: [{ label: t("presentation.plans_page.resolve"), icon: "check", action: "plans.resolveComment" as const, target: `${r.plan.planId}:${c.commentId}` }] }),
  })), empty: { title: t("presentation.plans_page.no_comments"), text: t("presentation.plans_page.comments_are_read_by_the_agent_with_the_plan") } });
  return blocks;
}

function historyTab(st: UiState, d: PlanDetail): Block[] {
  const h = d.history;
  return [
    { t: "text", small: true, text: t("presentation.plans_page.hashes_are_shortened_in_these_tables_the_draft_and_implement_sections_show_them_in_full") },
    { t: "heading", text: t("presentation.plans_page.revisions"), level: 3 },
    { t: "grid", label: t("presentation.plans_page.revisions"), pagination: false, compact: true, head: [t("presentation.plans_page.revision"), t("presentation.plans_page.hash"), t("presentation.plans_page.written_by"), t("presentation.plans_page.saved"), t("presentation.plans_page.note")],
      rows: [...h.revisions].reverse().slice(0, MAX_ROWS).map((x): GridRow => ({ id: `revision.${x.revision}`, cells: [{ text: `${x.revision}`, strong: true }, { text: shortHash(x.bodyHash) }, { text: plain(x.author, 40) }, { text: when(st, x.createdAtUnixMs) }, { text: plain(x.note ?? "", 120) }] })),
      empty: { title: t("presentation.plans_page.no_revisions"), text: "" } },
    { t: "heading", text: t("presentation.plans_page.ledger_versions"), level: 3 },
    { t: "grid", label: t("presentation.plans_page.ledger_versions"), pagination: false, compact: true, head: [t("presentation.plans_page.version"), t("presentation.plans_page.hash"), t("presentation.plans_page.written_by"), t("presentation.plans_page.saved")],
      rows: [...h.ledgerVersions].reverse().slice(0, MAX_ROWS).map((x): GridRow => ({ id: `ledger.${x.version}`, cells: [{ text: `${x.version}`, strong: true }, { text: shortHash(x.ledgerHash) }, { text: plain(x.author, 40) }, { text: when(st, x.createdAtUnixMs) }] })),
      empty: { title: t("presentation.plans_page.no_ledger_versions"), text: "" } },
    { t: "heading", text: t("presentation.plans_page.events"), level: 3 },
    { t: "timeline", label: t("presentation.plans_page.events"), items: h.events.slice(-MAX_ROWS).map((e) => ({ title: plain(`${e.kind} · ${e.actor}${e.detail !== "" ? ` · ${e.detail}` : ""}`, 200), time: when(st, e.at), tone: "neutral" as const, icon: "circle-filled" })), empty: { title: t("presentation.plans_page.no_events"), text: "" } },
  ];
}

function implementTab(st: UiState, d: PlanDetail): Block[] {
  const p = d.read.plan;
  const a = p.approved;
  if (!a) {
    return [
      { t: "text", text: t("presentation.plans_page.this_plan_has_no_approved_revision_yet_the_implement_prompt_names_the_approved_revision_so_approve_it_first") },
      { t: "buttons", label: t("presentation.plans_page.implement"), items: [{ label: t("presentation.plans_page.copy_implement_prompt"), icon: "copy", action: "plans.copyImplementPrompt", target: p.planId, disabledReason: t("presentation.plans_page.approve_the_plan_first") }] },
    ];
  }
  const blocks: Block[] = [
    { t: "text", text: t("presentation.plans_page.another_agent_implements_the_approved_revision_the_prompt_pins_it_so_the_agent_reads_exactly_what_you_approved_and_stops_if_it_differs") },
    { t: "buttons", label: t("presentation.plans_page.implement"), items: [{ label: t("presentation.plans_page.copy_implement_prompt"), icon: "copy", action: "plans.copyImplementPrompt", target: p.planId, primary: true }] },
    { t: "facts", items: [
      { k: t("presentation.plans_page.approved_revision"), v: `${a.revision}` },
      { k: t("presentation.plans_page.approved"), v: when(st, a.approvedAtUnixMs) },
      { k: t("presentation.plans_page.body_hash"), v: a.bodyHash },
      { k: t("presentation.plans_page.ledger_hash"), v: a.ledgerHash },
    ] },
    { t: "copy", label: t("presentation.plans_page.pinned_resource"), text: `codemcp://plans/${p.planId}/revisions/${a.revision}` },
    { t: "copy", label: t("presentation.plans_page.body_hash"), text: a.bodyHash },
    { t: "copy", label: t("presentation.plans_page.ledger_hash"), text: a.ledgerHash },
  ];
  if (p.hasNewerDraft) blocks.push({ t: "text", small: true, tone: "warn", text: t("presentation.plans_page.a_newer_draft_exists_the_prompt_still_names_the_approved_revision") });
  const prog = d.progress;
  if (prog) {
    blocks.push({ t: "heading", text: t("presentation.plans_page.progress"), level: 3 });
    blocks.push({ t: "table", label: t("presentation.plans_page.progress"), head: [t("presentation.plans_page.step"), t("presentation.plans_page.state"), t("presentation.plans_page.evidence")], rows: prog.steps.map((s) => [plain(s.id, 40), plain(s.state, 20), plain(s.evidence ?? "", 200)]) });
    if (prog.completion) blocks.push({ t: "text", tone: prog.completion.outcome === "done" ? "ok" : "warn", text: t("presentation.plans_page.completion_value_attested_by_the_agent_not_verified_value", { outcome: plain(prog.completion.outcome, 20), summary: plain(prog.completion.summary, 300) }) });
  }
  return blocks;
}

function detailBlocks(st: UiState, p: PlanSummary, tab: PlanTab): Block[] {
  const status = statusCell(p);
  const blocks: Block[] = [
    { t: "buttons", label: t("presentation.plans_page.navigation"), items: [{ label: t("presentation.plans_page.back_to_plans"), icon: "arrow-left", action: "ui.plans.select", target: p.planId }] },
    { t: "heading", text: plain(p.title, 120), level: 2 },
    { t: "text", small: true, text: `${status.text} · ${t("presentation.plans_page.revision")} ${p.revision} · ${p.planId}` },
  ];
  const actions: Button[] = [];
  if (p.status === "in_review" && !p.archived) actions.push(reviewButton(p, true));
  actions.push({ label: t("presentation.plans_page.edit_in_editor"), icon: "edit", action: "plans.edit", target: p.planId });
  if (p.status === "in_review" && !p.archived) actions.push({ label: t("presentation.plans_page.reject"), icon: "discard", action: "plans.reject", target: p.planId });
  actions.push(p.archived ? { label: t("presentation.plans_page.restore"), icon: "archive", action: "plans.restore", target: p.planId } : { label: t("presentation.plans_page.archive"), icon: "archive", action: "plans.archive", target: p.planId });
  actions.push({ label: t("presentation.plans_page.delete"), icon: "trash", action: "plans.delete", target: p.planId, danger: true });
  blocks.push({ t: "buttons", label: t("presentation.plans_page.plan_actions"), layout: "fluid", items: actions });
  blocks.push(tabs(tab));
  const d = st.planDetail?.read.plan.planId === p.planId ? st.planDetail : undefined;
  if (!d) {
    blocks.push(st.planDetailError !== undefined ? unavailable(t("presentation.plans_page.the_plan"), st.planDetailError) : { t: "text", text: t("common.loading") });
    return blocks;
  }
  switch (tab) {
    case "draft": return [...blocks, ...draftTab(st, d)];
    case "ledger": return [...blocks, ...ledgerTab(st, d)];
    case "history": return [...blocks, ...historyTab(st, d)];
    case "implement": return [...blocks, ...implementTab(st, d)];
  }
}

/** The Plans route. `v.selectedPlan` is set only while a plan the store listed is open. */
export function plansBlocks(st: UiState, v: Pick<ViewState, "selectedPlan" | "planTab">): Block[] {
  if (!st.plans) return [unavailable(t("presentation.plans_page.plans"), st.plansError ?? t("presentation.plans_page.plans_need_the_native_module")), { t: "buttons", label: t("presentation.plans_page.plan_actions"), items: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" }] }];
  const open = v.selectedPlan !== undefined && PLAN_ID.test(v.selectedPlan) ? st.plans.find((p) => p.planId === v.selectedPlan) : undefined;
  return open ? detailBlocks(st, open, v.planTab) : listBlocks(st, st.plans);
}
