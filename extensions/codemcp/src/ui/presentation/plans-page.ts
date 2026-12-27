// The Plans page of the Control Center: the work plans of this workspace (a list, and one plan's details in four sections) and the
// Plan Mode sessions. Everything is built from what the plan store and the gateway answered; every control is an in-page action
// or an allowlisted command. Approving is NOT a button here: Review opens the dedicated page that shows the whole plan first.
import { t } from "../../i18n.js";
import { redactReport, type UiState } from "../models.js";
import { PLAN_ID, blockedBy, maskHandle, shortWorkspace, type PlanDetail, type PlanSession, type PlanStatus, type PlanSummary } from "../plans.js";
import { visible } from "../escape.js";
import type { Button } from "./actions.js";
import type { Block, Cell, Item, PageHead, Row, Tone } from "./blocks.js";
import { capped } from "./common.js";
import { ago, agoBare, plain } from "./copy.js";
import type { ViewState } from "./pages.js";

export const PLAN_TABS = ["draft", "ledger", "history", "implement"] as const;
export type PlanTab = (typeof PLAN_TABS)[number];
export const isPlanTab = (v: unknown): v is PlanTab => typeof v === "string" && (PLAN_TABS as readonly string[]).includes(v);

/** The most Markdown shown on the page itself; the editor opens the whole plan. */
const MAX_BODY_CHARS = 60_000;
const MAX_ROWS = 200;

export const tabLabel = (tab: PlanTab): string => {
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

function sessionItem(st: UiState, s: PlanSession): Item {
  const state: Item["status"] = s.state === "awaiting-enrollment"
    ? { label: t("presentation.plans_page.waiting_to_be_enrolled"), icon: "question", tone: "warn" }
    : s.state === "enrolled" ? { label: t("presentation.plans_page.enrolled"), icon: "pass", tone: "ok" } : { label: t("presentation.plans_page.planning"), icon: "pass", tone: "ok" };
  const left = s.idleExpiresAtUnixMs - st.now;
  const actions: Button[] = [];
  if (s.state === "awaiting-enrollment") actions.push({ label: t("presentation.plans_page.enroll_as_main_agent"), icon: "account", action: "plans.session.enroll", target: s.handle });
  actions.push({ label: t("presentation.plans_page.end_plan_mode"), icon: "debug-stop", action: "plans.session.end", target: s.handle });
  return {
    id: `plansession.${s.handle}`,
    title: maskHandle(s.handle),
    subtitle: `${plain(s.principal, 40)} (${plain(s.transport, 30)}) · ${plain(shortWorkspace(s.workspace), 12)}`,
    meta: [`${t("presentation.plans_page.idle_expiry")}: ${left > 0 ? t("presentation.plans_page.in_value", { value: agoBare(left) }) : t("presentation.plans_page.expired")}`],
    status: state,
    actions,
  };
}

function sessionsBlocks(st: UiState): Block[] {
  const blocks: Block[] = [{ t: "heading", text: t("presentation.plans_page.plan_mode_sessions"), level: 2 }];
  if (!st.planSessions) return [...blocks, unavailable(t("presentation.plans_page.plan_mode_sessions"), st.planSessionsError)];
  blocks.push({ t: "list", label: t("presentation.plans_page.plan_mode_sessions"), items: st.planSessions.slice(0, MAX_ROWS).map((s) => sessionItem(st, s)),
    empty: { title: t("presentation.plans_page.no_session_is_in_plan_mode"), text: t("presentation.plans_page.an_agent_enters_plan_mode_with_plan_mode_enter_it_appears_here") } });
  return blocks;
}

const waitsForReview = (p: PlanSummary): boolean => p.status === "in_review" && !p.archived;

/** The plan the right side is about: the open one, else the first that waits for the person, else the first. */
function shownPlan(plans: PlanSummary[], selected: string | undefined): { plan: PlanSummary | undefined; open: boolean } {
  const open = selected !== undefined && PLAN_ID.test(selected) ? plans.find((p) => p.planId === selected) : undefined;
  return { plan: open ?? plans.find(waitsForReview) ?? plans[0], open: open !== undefined };
}

const planRow = (st: UiState, p: PlanSummary, selected: boolean): Row => ({
  id: `plan.${p.planId}`,
  title: plain(p.title, 80),
  text: [
    ...(p.project !== undefined ? [plain(p.project, 40)] : []),
    ...(waitsForReview(p) ? [] : [statusCell(p).text]),
    `${t("presentation.plans_page.revision")} ${p.approved ? `${p.revision} · ${t("presentation.plans_page.approved")} ${p.approved.revision}` : `${p.revision}`}`,
    ...(p.progress && p.progress.total > 0 ? [t("presentation.plans_page.value_of_value_done", { done: p.progress.done, total: p.progress.total })] : []),
    ...(p.updatedAtUnixMs > 0 ? [`${t("presentation.plans_page.updated")} ${when(st, p.updatedAtUnixMs)}`] : []),
  ].join(" · "),
  go: { label: plain(p.title, 80), action: "ui.plans.select", target: p.planId },
  selected,
});

/** The plans grouped by what they need: waiting for review first, then the ones at work, then the archive. */
function listColumn(st: UiState, plans: PlanSummary[], selected: string | undefined): Block[] {
  const listed = capped(plans, MAX_ROWS, (p) => p.planId === selected);
  const groups: [string, PlanSummary[]][] = [
    [t("presentation.plans_page.awaiting_review"), listed.filter(waitsForReview)],
    [t("common.active"), listed.filter((p) => !p.archived && p.status !== "in_review" && p.status !== "archived")],
    [t("presentation.plans_page.archived"), listed.filter((p) => p.archived || p.status === "archived")],
  ];
  return groups.filter(([, g]) => g.length > 0).flatMap(([label, g]): Block[] => [
    { t: "heading", text: `${label} · ${g.length}`, level: 2 },
    { t: "rows", label, items: g.map((p) => planRow(st, p, p.planId === selected)) },
  ]);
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

/** Comments that still need an answer come first: they are what is left to decide. */
function commentBlocks(st: UiState, d: PlanDetail): Block[] {
  const planId = d.read.plan.planId;
  const comments = d.comments.slice(0, MAX_ROWS);
  const open = comments.filter((c) => !c.resolved);
  const row = (c: (typeof comments)[number]): Row => ({
    id: `comment.${c.commentId}`,
    icon: "comment",
    title: plain(c.text, 300),
    text: `${plain(c.author, 40)} · ${when(st, c.createdAtUnixMs)} · ${t("presentation.plans_page.revision_value", { value: c.revision })}`,
    ...(c.resolved
      ? { status: { label: t("presentation.plans_page.resolved"), tone: "ok" as const, icon: "check" } }
      : { button: { label: t("presentation.plans_page.resolve"), icon: "check", action: "plans.resolveComment" as const, target: `${planId}:${c.commentId}` } }),
  });
  const blocks: Block[] = [
    { t: "heading", text: `${t("presentation.plans_page.open_comments")} · ${open.length}`, level: 2, link: { label: t("presentation.plans_page.add_comment"), icon: "comment", action: "plans.comment", target: planId } },
    { t: "rows", label: t("presentation.plans_page.comments"), items: open.map(row), empty: { title: t("presentation.plans_page.no_comments"), text: t("presentation.plans_page.comments_are_read_by_the_agent_with_the_plan") } },
  ];
  const resolved = comments.filter((c) => c.resolved);
  if (resolved.length > 0) blocks.push({ t: "disclosure", summary: `${t("presentation.plans_page.resolved")} · ${resolved.length}`, blocks: [{ t: "rows", label: t("presentation.plans_page.resolved"), items: resolved.map(row) }] });
  return blocks;
}

function ledgerTab(st: UiState, d: PlanDetail, actions: Block[]): Block[] {
  const r = d.read;
  const l = r.ledger;
  const blocks: Block[] = [];
  if (d.status.line !== "") blocks.push({ t: "text", text: plain(d.status.line, 300) });
  if (d.lint.errors.length > 0) blocks.push({ t: "banner", tone: "error", icon: "error", title: t("presentation.plans_page.the_plan_cannot_be_submitted_as_it_is"), text: t("presentation.plans_page.fix_these_first") }, { t: "steps", label: t("presentation.plans_page.errors"), bullets: true, items: d.lint.errors.map((f) => plain(`${f.code}: ${f.message}`, 300)) });
  if (d.lint.warnings.length > 0) blocks.push({ t: "disclosure", summary: t("presentation.plans_page.warnings_value", { value: d.lint.warnings.length }), open: d.lint.errors.length === 0, blocks: [{ t: "steps", label: t("presentation.plans_page.warnings"), bullets: true, items: d.lint.warnings.map((f) => plain(`${f.code}: ${f.message}`, 300)) }] });
  blocks.push(...commentBlocks(st, d), ...actions);
  blocks.push({ t: "heading", text: t("presentation.plans_page.open_items"), level: 2 });
  blocks.push({ t: "rows", label: t("presentation.plans_page.open_items"), items: l.openItems.map((x): Row => ({
    id: `open.${x.id}`,
    title: plain(`${x.id}: ${x.text}`, 200),
    ...(x.recommendedDefault !== undefined ? { text: t("presentation.plans_page.recommended_value", { value: plain(x.recommendedDefault, 300) }) } : {}),
    status: x.blocking ? { label: t("presentation.plans_page.blocking"), tone: "warn", icon: "warning" } : { label: t("presentation.plans_page.open"), tone: "neutral", icon: "circle-outline" },
  })), empty: { title: t("presentation.plans_page.nothing_is_open"), text: t("presentation.plans_page.every_question_is_decided") } });
  blocks.push({ t: "heading", text: t("presentation.plans_page.locked_decisions"), level: 2 });
  blocks.push({ t: "rows", label: t("presentation.plans_page.locked_decisions"), items: l.lockedDecisions.map((x): Row => {
    const why = [...(x.why !== "" ? [plain(x.why, 300)] : []), ...(x.rejectedAlternatives.length > 0 ? [t("presentation.plans_page.rejected_value", { value: plain(x.rejectedAlternatives.join("; "), 200) })] : [])];
    return {
      id: `decision.${x.id}`,
      title: plain(`${x.id}: ${x.decision}`, 200),
      ...(why.length > 0 ? { text: why.join(" · ") } : {}),
      status: x.source === "user" ? { label: t("presentation.plans_page.locked_by_you"), tone: "ok", icon: "lock" } : { label: t("presentation.plans_page.reported_by_the_agent"), tone: "neutral", icon: "question" },
      ...(x.source === "user" ? {} : { button: { label: t("presentation.plans_page.lock_decision"), icon: "lock", action: "plans.lockDecision" as const, target: `${r.plan.planId}:${x.id}` } }),
    };
  }), empty: { title: t("presentation.plans_page.no_decisions_yet"), text: t("presentation.plans_page.the_agent_records_what_was_decided_and_why") } });
  blocks.push({ t: "heading", text: t("presentation.plans_page.steps"), level: 2 });
  blocks.push({ t: "rows", label: t("presentation.plans_page.steps"), items: l.steps.slice(0, MAX_ROWS).map((s): Row => {
    const run = d.progress?.steps.find((x) => x.id === s.id)?.state;
    const waiting = blockedBy(s, d.progress);
    const status: Row["status"] = run !== undefined ? { label: plain(run, 20), tone: "neutral", icon: "circle-outline" }
      : d.read.plan.approved && waiting.length > 0 ? { label: t("presentation.plans_page.blocked_by_value", { value: plain(waiting.join(", "), 60) }), tone: "warn", icon: "watch" }
      : s.verification.length === 0 ? { label: t("presentation.plans_page.none_listed"), tone: "warn", icon: "warning" } : undefined;
    return {
      id: `step.${s.id}`,
      lead: plain(s.id, 40),
      title: plain(s.title, 160),
      text: `${t("presentation.plans_page.waits_for")}: ${s.dependsOn.length > 0 ? plain(s.dependsOn.join(", "), 80) : t("presentation.plans_page.nothing")} · ${t("presentation.plans_page.verification")}: ${s.verification.length > 0 ? t("presentation.plans_page.value_checks", { value: s.verification.length }) : t("presentation.plans_page.none_listed")}`,
      ...(status ? { status } : {}),
    };
  }), empty: { title: t("presentation.plans_page.no_steps_yet"), text: t("presentation.plans_page.the_steps_are_the_ledger_s_canonical_list_of_work") } });
  if (l.risks.length > 0) blocks.push({ t: "disclosure", summary: `${t("presentation.plans_page.risks")} · ${l.risks.length}`, blocks: [{ t: "rows", label: t("presentation.plans_page.risks"), items: l.risks.map((k, i): Row => ({ id: `risk.${i}`, title: plain(k.risk, 300), text: `${t("presentation.plans_page.mitigation_or_rollback")}: ${plain(k.mitigation, 300)}` })) }] });
  if (l.assumptions.length > 0) blocks.push({ t: "disclosure", summary: `${t("presentation.plans_page.assumptions")} · ${l.assumptions.length}`, blocks: [{ t: "rows", label: t("presentation.plans_page.assumptions"), items: l.assumptions.map((x, i): Row => ({ id: `assumption.${i}`, lead: plain(x.tag, 4), title: plain(x.text, 300) })) }] });
  if (l.sources.length > 0) blocks.push({ t: "disclosure", summary: `${t("presentation.plans_page.sources")} · ${l.sources.length}`, blocks: [{ t: "rows", label: t("presentation.plans_page.sources"), items: l.sources.map((x, i): Row => ({ id: `source.${i}`, lead: plain(x.tag, 4), title: plain(x.url, 200), text: `${t("presentation.plans_page.read_on")} ${plain(x.readOn, 20)} · ${plain(x.supports, 200)}` })) }] });
  blocks.push({ t: "disclosure", summary: t("presentation.plans_page.history"), blocks: [eventsBlock(st, d)] });
  return blocks;
}

const eventsBlock = (st: UiState, d: PlanDetail): Block => ({ t: "timeline", label: t("presentation.plans_page.events"), items: d.history.events.slice(-MAX_ROWS).map((e) => ({ title: plain(`${e.kind} · ${e.actor}${e.detail !== "" ? ` · ${e.detail}` : ""}`, 200), time: when(st, e.at), tone: "neutral" as const, icon: "circle-filled" })), empty: { title: t("presentation.plans_page.no_events"), text: "" } });

function historyTab(st: UiState, d: PlanDetail): Block[] {
  const h = d.history;
  return [
    { t: "text", small: true, text: t("presentation.plans_page.hashes_are_shortened_in_these_tables_the_draft_and_implement_sections_show_them_in_full") },
    { t: "heading", text: t("presentation.plans_page.revisions"), level: 2 },
    { t: "rows", label: t("presentation.plans_page.revisions"), items: [...h.revisions].reverse().slice(0, MAX_ROWS).map((x): Row => ({ id: `revision.${x.revision}`, title: t("presentation.plans_page.revision_value", { value: x.revision }), text: [shortHash(x.bodyHash), plain(x.author, 40), when(st, x.createdAtUnixMs), ...(x.note ? [plain(x.note, 120)] : [])].join(" · ") })),
      empty: { title: t("presentation.plans_page.no_revisions"), text: "" } },
    { t: "heading", text: t("presentation.plans_page.ledger_versions"), level: 2 },
    { t: "rows", label: t("presentation.plans_page.ledger_versions"), items: [...h.ledgerVersions].reverse().slice(0, MAX_ROWS).map((x): Row => ({ id: `ledger.${x.version}`, title: `${t("presentation.plans_page.version")} ${x.version}`, text: [shortHash(x.ledgerHash), plain(x.author, 40), when(st, x.createdAtUnixMs)].join(" · ") })),
      empty: { title: t("presentation.plans_page.no_ledger_versions"), text: "" } },
    { t: "heading", text: t("presentation.plans_page.events"), level: 2 },
    eventsBlock(st, d),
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
    { t: "buttons", label: t("presentation.plans_page.implement"), items: [{ label: t("presentation.plans_page.copy_implement_prompt"), icon: "copy", action: "plans.copyImplementPrompt", target: p.planId, primary: !waitsForReview(p) }] },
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
    blocks.push({ t: "rows", label: t("presentation.plans_page.progress"), items: prog.steps.map((s): Row => ({ id: `progress.${s.id}`, title: plain(s.id, 40), ...(s.evidence ? { text: plain(s.evidence, 200) } : {}), status: { label: plain(s.state, 20), tone: "neutral", icon: "circle-outline" } })) });
    if (prog.completion) blocks.push({ t: "text", tone: prog.completion.outcome === "done" ? "ok" : "warn", text: t("presentation.plans_page.completion_value_attested_by_the_agent_not_verified_value", { outcome: plain(prog.completion.outcome, 20), summary: plain(prog.completion.summary, 300) }) });
  }
  return blocks;
}

const implementPrompt = (p: PlanSummary): Button => ({ label: t("presentation.plans_page.copy_implement_prompt"), icon: "copy", action: "plans.copyImplementPrompt", target: p.planId, ...(p.approved ? {} : { disabledReason: t("presentation.plans_page.approve_the_plan_first") }) });

/** Review first when the plan waits for it; the ways that change the plan's life are folded. */
function actionBlocks(p: PlanSummary, tab: PlanTab): Block[] {
  const main: Button[] = waitsForReview(p) ? [reviewButton(p, true)] : [];
  if (tab !== "implement") main.push(implementPrompt(p));
  const manage: Button[] = [];
  if (waitsForReview(p)) manage.push({ label: t("presentation.plans_page.reject"), icon: "discard", action: "plans.reject", target: p.planId });
  manage.push(p.archived ? { label: t("presentation.plans_page.restore"), icon: "archive", action: "plans.restore", target: p.planId } : { label: t("presentation.plans_page.archive"), icon: "archive", action: "plans.archive", target: p.planId });
  manage.push({ label: t("presentation.plans_page.delete"), icon: "trash", action: "plans.delete", target: p.planId, danger: true });
  return [
    ...(main.length > 0 ? [{ t: "buttons" as const, label: t("presentation.plans_page.plan_actions"), items: main }] : []),
    { t: "disclosure", summary: t("presentation.plans_page.manage_plan"), blocks: [{ t: "buttons", label: t("presentation.plans_page.manage_plan"), items: manage }] },
  ];
}

function planHeading(p: PlanSummary): Block[] {
  const status = statusCell(p);
  return [
    { t: "status", status: { label: status.text, tone: status.tone ?? "neutral", icon: status.icon ?? "" } },
    { t: "heading", text: plain(p.title, 120), level: 3 },
    { t: "text", small: true, text: `${t("presentation.plans_page.revision")} ${p.revision} · ${p.planId}` },
  ];
}

function detailColumn(st: UiState, p: PlanSummary, tab: PlanTab): Block[] {
  const blocks: Block[] = [...planHeading(p)];
  const actions = actionBlocks(p, tab);
  const d = st.planDetail?.read.plan.planId === p.planId ? st.planDetail : undefined;
  if (!d) {
    blocks.push(st.planDetailError !== undefined ? unavailable(t("presentation.plans_page.the_plan"), st.planDetailError) : { t: "text", text: t("common.loading") }, ...actions);
    return blocks;
  }
  switch (tab) {
    case "draft": return [...blocks, ...actions, ...draftTab(st, d)];
    case "ledger": return [...blocks, ...ledgerTab(st, d, actions)];
    case "history": return [...blocks, ...actions, ...historyTab(st, d)];
    case "implement": return [...blocks, ...actions, ...implementTab(st, d)];
  }
}

/** Nothing is open yet: what needs the person, and the way to read it here. */
function previewColumn(p: PlanSummary): Block[] {
  const buttons: Button[] = [...(waitsForReview(p) ? [reviewButton(p, true)] : []), { label: t("presentation.plans_page.show_plan"), icon: "list-selection", action: "ui.plans.select", target: p.planId }];
  return [...planHeading(p), { t: "buttons", label: t("presentation.plans_page.plan_actions"), items: buttons }];
}

/** Open in editor, for the plan the page is about. */
export function plansHead(st: UiState, v: Pick<ViewState, "selectedPlan">): PageHead | undefined {
  const p = st.plans ? shownPlan(st.plans, v.selectedPlan).plan : undefined;
  return p ? { buttons: [{ label: t("presentation.plans_page.open_in_editor"), icon: "go-to-file", action: "plans.edit", target: p.planId }] } : undefined;
}

/** The Plans route. `v.selectedPlan` is set only while a plan the store listed is open. */
export function plansBlocks(st: UiState, v: Pick<ViewState, "selectedPlan" | "planTab" | "reveal">): Block[] {
  if (!st.plans) return [unavailable(t("presentation.plans_page.plans"), st.plansError ?? t("presentation.plans_page.plans_need_the_native_module")), { t: "buttons", label: t("presentation.plans_page.plan_actions"), items: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" }] }];
  const { plan, open } = shownPlan(st.plans, v.selectedPlan);
  if (!plan) return [{ t: "rows", label: t("presentation.plans_page.plans"), items: [], empty: { title: t("presentation.plans_page.no_plans_yet"), text: t("presentation.plans_page.an_agent_creates_a_plan_with_plan_create_it_appears_here_for_you_to_read_and_approve") } }, ...sessionsBlocks(st)];
  return [
    {
      t: "split", label: t("presentation.plans_page.plans"), primary: listColumn(st, st.plans, plan.planId), detail: open ? detailColumn(st, plan, v.planTab) : previewColumn(plan),
      ...(open ? { detailKey: plan.planId, head: [tabs(v.planTab)] } : {}),
      ...(v.reveal !== undefined ? { reveal: v.reveal } : {}),
    },
    ...sessionsBlocks(st),
  ];
}
