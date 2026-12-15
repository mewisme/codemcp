// What the Managed agents page and the sidebar say about managed agents, as plain data derived from the gateway's `managed.*` and
// `agents.managed.*` answers. A managed agent works on its own in ChatGPT; it is never merged with Chat Tasks (where the person
// sends each prompt) and is labelled "managed (autonomous)" wherever it is listed. Nothing is "Ready" unless the gateway said
// ready and every readiness item passed. The canonical result (what the child reported) and the last visible ChatGPT reply
// (untrusted page text) are separate blocks, and neither is ever interpreted: everything here is neutralised plain text.
import { t } from "../../i18n.js";
import { visible } from "../approval-detail.js";
import { isTerminal, canCancel, childAttested, managedExplainer, managedTerms, PAGE_LIMIT, READINESS_LABELS, READINESS_ORDER, resultStatusWord, STATE_INFO, untrustedReplyNote, firstProblem, type ManagedAgent, type ManagedStatus } from "../managed.js";
import type { UiState } from "../models.js";
import { shown } from "../oauth-consent.js";
import { scopeInfo } from "../oauth.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Forms, Item, Tone } from "./blocks.js";
import { ago, ingressLabel, plain } from "./copy.js";

const attached = (st: UiState): boolean => st.snapshot.companion.state === "connected" && st.snapshot.link.state === "attached";
const fixed = (label: string, tone: Tone, icon: string): Badge => ({ label, tone, icon });

/** The longest result or reply shown on the page; Copy result still copies all of the result. */
export const MAX_SHOWN_RESULT = 50_000;
const MAX_SHOWN_REPLY = 2_000;

/** One agent's title: its summary as one neutralised line, or its id. */
export const agentTitle = (a: ManagedAgent, max = 80): string => (a.summary.trim() !== "" ? shown(a.summary, max) : a.id);

/** Bounded multi-line text that is safe to draw: control and bidirectional characters are escaped, a cut never splits a character. */
export function clip(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text: visible(text), cut: false };
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return { text: visible(text.slice(0, end)), cut: true };
}

export interface ManagedView {
  /** `unknown` = the gateway has not said (not attached, not asked yet, unavailable or an unreadable answer). */
  state: "unknown" | "known";
  badge: Badge;
  status?: ManagedStatus;
  running: number;
}

/** The honest badge: "Ready" only when the gateway says ready, every item passed and storage has no error. */
export function managedBadge(s: ManagedStatus): Badge {
  if (!s.enabled) return fixed(t("presentation.managed_page.not_enabled"), "neutral", "circle-outline");
  const problem = s.storageError !== undefined ? t("ui.managed.managed_agent_storage_has_a_problem") : firstProblem(s);
  if (problem !== undefined || !s.ready) return fixed(t("presentation.managed_page.not_ready", { ready: problem ?? t("presentation.managed_page.the_gateway_has_not_verified_every") }), s.storageError !== undefined ? "error" : "warn", s.storageError !== undefined ? "error" : "warning");
  return fixed(t("common.ready"), "ok", "pass-filled");
}

export function managedView(st: UiState): ManagedView {
  if (!attached(st)) return { state: "unknown", badge: fixed(t("presentation.managed_page.unknown_gateway_not_attached"), "neutral", "question"), running: 0 };
  const s = st.managed;
  if (!s) return { state: "unknown", badge: st.managedError ? fixed(t("common.unavailable"), "warn", "warning") : fixed(t("common.checking"), "neutral", "sync"), running: 0 };
  return { state: "known", badge: managedBadge(s), status: s, running: s.agents.running };
}

/** The sidebar's Workspace row: only once the gateway has reported the managed agents state. */
export function managedRow(st: UiState): { description: string; tooltip: string; tone: Tone; icon: string } | undefined {
  const v = managedView(st);
  if (v.status === undefined) return undefined;
  const s = v.status;
  const running = s.enabled ? (s.agents.running === 0 ? t("presentation.managed_page.none_running") : t("common.running_running", { running: s.agents.running })) : "";
  const queued = s.enabled && s.agents.queued > 0 ? t("presentation.managed_page.queued_queued", { queued: s.agents.queued }) : "";
  const description = [v.badge.label, running, queued].filter(Boolean).join(" · ");
  const tooltip = [t("presentation.managed_page.managed_agents_2", { label: v.badge.label }), s.enabled ? t("presentation.managed_page.running_queued_in_total_2", { running: s.agents.running, queued: s.agents.queued, total: s.agents.total }) : "", t("presentation.managed_page.they_work_on_their_own_in")].filter(Boolean).join(" ");
  return { description, tooltip, tone: v.badge.tone, icon: v.badge.tone === "ok" ? (s.agents.running > 0 ? "sync" : "robot") : v.badge.icon };
}

// ------------------------------------------------------------------------------------------------ setup

function setup(st: UiState, s: ManagedStatus, forms: Forms): Block[] {
  const v = managedView(st);
  const blocks: Block[] = [{ t: "heading", text: t("presentation.managed_page.setup"), level: 2 }];
  blocks.push({ t: "banner", tone: v.badge.tone, icon: v.badge.icon, title: t("presentation.managed_page.managed_agents", { label: v.badge.label }), ...(s.enabled ? {} : { text: t("presentation.managed_page.off_nothing_is_automated_until_you") }) });
  if (s.storageError !== undefined) blocks.push({ t: "banner", tone: "error", icon: "error", title: t("presentation.managed_page.managed_agent_storage_has_a_problem"), text: plain(s.storageError, 300) });
  if (s.storageReset !== undefined) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.managed_page.earlier_managed_agents_were_reset"), text: plain(s.storageReset, 300) });
  const labels = READINESS_LABELS(s.config);
  blocks.push({ t: "grid", label: t("presentation.managed_page.readiness_checklist"), head: [t("presentation.managed_page.check"), t("common.status"), t("common.details")],
    pagination: false,
    rows: READINESS_ORDER.map((id) => {
      const item = s.readiness.find((r) => r.id === id);
      return { id: `readiness.${id}`, cells: [
        { text: plain(labels[id], 120), strong: true },
        { text: item === undefined ? t("common.not_reported") : item.ok ? t("presentation.managed_page.passed") : t("common.failed"),
          tone: item === undefined ? "neutral" as const : item.ok ? "ok" as const : "error" as const },
        { text: item !== undefined && !item.ok && item.detail !== "" ? plain(item.detail, 300) : "" },
      ] };
    }) });
  blocks.push({ t: "text", small: true, text: s.lastCheckedMs === null ? t("presentation.managed_page.the_sign_in_and_connector_checks") : t("presentation.managed_page.last_checked_check_readiness_opens_a", { checked: ago(st.now - s.lastCheckedMs) }) });
  const form = forms.get("managed.config");
  if (form) blocks.push({ t: "form", form });
  const check: Button = { label: t("presentation.managed_page.check_readiness"), icon: "beaker", action: "managed.check", ...(s.enabled ? { primary: !s.ready } : { disabledReason: t("presentation.managed_page.turn_managed_agents_on_first") }) };
  blocks.push({ t: "buttons", label: t("presentation.managed_page.managed_agents_setup"), items: [
    s.enabled ? { label: t("common.disable"), icon: "debug-stop", action: "managed.disable" } : { label: t("common.enable"), icon: "play", action: "managed.enable", primary: true },
    check,
  ] });
  if (!s.enabled) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.managed_page.before_you_turn_it_on"), text: managedTerms() });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ agents

/** Parents first, each followed by its children; a child whose parent is not in the list is shown as a root. */
export function inTreeOrder(agents: readonly ManagedAgent[]): ManagedAgent[] {
  const ids = new Set(agents.map((a) => a.id));
  const kids = new Map<string, ManagedAgent[]>();
  for (const a of agents) if (a.parentId !== null && ids.has(a.parentId)) kids.set(a.parentId, [...(kids.get(a.parentId) ?? []), a]);
  const out: ManagedAgent[] = [];
  const seen = new Set<string>();
  const walk = (a: ManagedAgent): void => {
    if (seen.has(a.id)) return;
    seen.add(a.id);
    out.push(a);
    for (const k of kids.get(a.id) ?? []) walk(k);
  };
  for (const a of agents) if (a.parentId === null || !ids.has(a.parentId)) walk(a);
  for (const a of agents) walk(a);
  return out;
}

export const stateBadge = (a: ManagedAgent): Badge => { const i = STATE_INFO[a.state]; return fixed(i.label, i.tone, i.icon); };

function agentItem(a: ManagedAgent, st: UiState, selected: boolean): Item {
  const info = STATE_INFO[a.state];
  const meta = [
    info.meaning,
    t("presentation.managed_page.attempt_turn", { attempt: a.attempt, turn: a.turn }),
    a.lastCompletedResponseMs === null ? t("presentation.managed_page.no_completed_response_yet") : t("presentation.managed_page.last_completed_response_2", { response: ago(st.now - a.lastCompletedResponseMs) }),
    ...(a.statusReason !== "" ? [t("presentation.managed_page.reason_reason", { reason: plain(a.statusReason, 200) })] : []),
    ...(a.claimedVia !== null ? [t("presentation.managed_page.connected_through", { through: ingressLabel(a.claimedVia.via) })] : []),
    ...(a.parentId !== null ? [t("presentation.managed_page.subagent_of_2", { parentId: a.parentId })] : []),
  ];
  return {
    id: `managed.${a.id}`,
    title: `${a.depth > 0 ? "↳ " : ""}${agentTitle(a, 4096)}`,
    subtitle: t("presentation.managed_page.chatgpt_web_managed_autonomous_updated", { updated: ago(st.now - a.updatedMs) }),
    status: stateBadge(a),
    meta,
    selected,
    select: { label: t("common.details"), action: "ui.managed.select", target: a.id },
  };
}

function agentsSection(st: UiState, s: ManagedStatus, selected: string | undefined): Block[] {
  const blocks: Block[] = [{ t: "heading", text: t("presentation.managed_page.managed_agents_autonomous"), level: 2 }];
  blocks.push({ t: "text", text: t("presentation.managed_page.these_work_on_their_own_in") });
  blocks.push({ t: "banner", tone: "neutral", icon: "comment-discussion", title: t("presentation.managed_page.chat_tasks_are_a_separate_thing"), text: t("presentation.managed_page.chat_tasks_you_send_and_paste"), actions: [{ label: t("presentation.managed_page.open_chat_tasks"), icon: "comment-discussion", route: "agents" }] });
  if (!s.enabled) { blocks.push({ t: "text", small: true, text: t("presentation.managed_page.managed_agents_are_off_so_there") }); return blocks; }
  const page = st.managedAgents;
  if (!page) {
    blocks.push({ t: "banner", tone: "neutral", icon: st.managedAgentsError ? "warning" : "sync", title: st.managedAgentsError ? t("presentation.managed_page.managed_agents_unavailable") : t("common.checking"), ...(st.managedAgentsError ? { text: plain(st.managedAgentsError, 240) } : {}) });
    return blocks;
  }
  // Separate active, queued and remaining states; the remainder is not
  // necessarily completed (it may be failed, stopped or recovering).
  blocks.push({
    t: "chart", kind: "shares", label: t("presentation.managed_page.agents"),
    summary: t("presentation.managed_page.running_queued_in_total", { running: s.agents.running, queued: s.agents.queued, total: s.agents.total }),
    items: [
      { label: t("common.running"), value: s.agents.running, tone: "ok" },
      { label: t("common.queued"), value: s.agents.queued, tone: "warn" },
      { label: t("common.not_running"), value: Math.max(0, s.agents.total - s.agents.running - s.agents.queued), tone: "neutral" },
    ],
  });
  const ordered = inTreeOrder(page.agents);
  blocks.push({ t: "list", label: t("common.managed_agents"), items: ordered.map((a) => agentItem(a, st, a.id === selected)), empty: { title: t("presentation.managed_page.no_managed_agent_has_run_yet"), text: t("presentation.managed_page.an_mcp_client_starts_one_with") } });
  blocks.push({ t: "text", small: true, text: page.total === 0 ? t("presentation.managed_page.no_agents") : `${t("common.showing_of", { count: page.agents.length, total: page.total })}${page.total > PAGE_LIMIT ? ` ${t("presentation.managed_page.older_agents_are_not_listed")}` : ""}${page.dropped > 0 ? ` ${t("presentation.managed_page.could_not_be_read_and_are", { dropped: page.dropped })}` : ""}` });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ details

function scopesText(a: ManagedAgent): string {
  return a.scopes.length === 0 ? t("presentation.managed_page.no_permissions") : a.scopes.map((x) => `${scopeInfo(x).word}${scopeInfo(x).high ? ` ${t("presentation.managed_page.high_risk")}` : ""}`).join(", ");
}

function resultBlocks(a: ManagedAgent): Block[] {
  const blocks: Block[] = [{ t: "heading", text: t("presentation.managed_page.result_reported_by_the_child_agent"), level: 3 }];
  const r = a.result;
  if (r === null) {
    blocks.push({ t: "text", text: isTerminal(a.state) ? t("presentation.managed_page.the_agent_ended_without_reporting_a") : t("presentation.managed_page.no_result_has_been_reported_yet") });
  } else {
    blocks.push({ t: "text", small: true, text: r.provenance === "child-attested" ? childAttested() : t("presentation.managed_page.provenance_codemcp_has_not_verified_this", { provenance: shown(r.provenance, 64) }) });
    blocks.push({ t: "facts", items: [
      { k: t("common.status"), v: resultStatusWord(r.status) ?? shown(r.status, 32) },
      { k: t("presentation.managed_page.summary"), v: r.summary !== "" ? plain(r.summary, 500) : t("common.none_2") },
      { k: t("presentation.managed_page.turn_and_attempt"), v: t("presentation.managed_page.turn_attempt", { turn: r.turn, attempt: r.attempt }) },
    ] });
    const body = clip(r.resultMarkdown !== "" ? r.resultMarkdown : r.summary, MAX_SHOWN_RESULT);
    blocks.push({ t: "pre", label: t("presentation.managed_page.result"), text: body.text });
    if (body.cut) blocks.push({ t: "text", small: true, text: t("presentation.managed_page.showing_the_first_characters_copy_result", { first: MAX_SHOWN_RESULT.toLocaleString("en-US") }) });
  }
  if (a.resultHistory.length > 1) blocks.push({ t: "text", small: true, text: a.resultHistory.length === 2 ? t("presentation.managed_page.n_1_earlier_result_from_earlier_turns") : t("presentation.managed_page.earlier_results_from_earlier_turns_are", { value: a.resultHistory.length - 1 }) });
  return blocks;
}

function detail(a: ManagedAgent, st: UiState): Block[] {
  const info = STATE_INFO[a.state];
  const b: Block[] = [{ t: "heading", text: agentTitle(a, Number.MAX_SAFE_INTEGER), level: 3 }];
  b.push({ t: "banner", tone: info.tone, icon: info.icon, title: info.label, text: `${info.meaning}${a.statusReason !== "" ? ` ${t("presentation.managed_page.reason_reason", { reason: plain(a.statusReason, 240) })}` : ""}` });
  b.push({ t: "facts", items: [
    { k: t("common.kind"), v: t("presentation.managed_page.managed_agent_autonomous_chatgpt_web") },
    { k: t("presentation.managed_page.agent_id"), v: a.id },
    ...(a.parentId !== null ? [{ k: t("presentation.managed_page.subagent_of"), v: a.parentId }] : []),
    { k: t("presentation.managed_page.attempt_and_turn"), v: t("presentation.managed_page.attempt_turn_2", { attempt: a.attempt, turn: a.turn }) },
    { k: t("common.permissions"), v: scopesText(a) },
    { k: t("ui.approval_detail.connected_through"), v: a.claimedVia !== null ? `${ingressLabel(a.claimedVia.via)} (${ago(st.now - a.claimedVia.atMs)})` : t("presentation.managed_page.has_not_connected_yet") },
    { k: t("presentation.managed_page.last_completed_response"), v: a.lastCompletedResponseMs === null ? t("presentation.managed_page.none_yet") : ago(st.now - a.lastCompletedResponseMs) },
    { k: t("common.started"), v: ago(st.now - a.createdMs) },
    { k: t("common.updated"), v: ago(st.now - a.updatedMs) },
  ] });
  b.push({ t: "heading", text: t("presentation.managed_page.progress"), level: 3 });
  b.push({ t: "facts", items: [{ k: t("presentation.managed_page.checkpoint"), v: a.progress.hasCheckpoint ? t("presentation.managed_page.saved") : t("presentation.managed_page.none_yet") }, { k: t("presentation.managed_page.journal"), v: t("presentation.managed_page.facts_recorded", { count: a.journal.facts }) }] });
  b.push(a.progress.reasoning.length > 0
    ? { t: "steps", label: t("presentation.managed_page.latest_progress_lines_from_the_agent"), items: a.progress.reasoning.map((l) => shown(l, 300)), bullets: true }
    : { t: "text", small: true, text: t("presentation.managed_page.the_agent_has_not_reported_progress") });
  if (a.journal.recent.length > 0) b.push({ t: "steps", label: t("presentation.managed_page.recent_journal_facts"), items: a.journal.recent.map((f) => `${shown(f.kind, 32)}: ${shown(f.text, 300)}`), bullets: true });
  if (a.events.length > 0) b.push({ t: "disclosure", summary: t("presentation.managed_page.events"), blocks: [{ t: "steps", label: t("presentation.managed_page.events"), items: a.events.map((e) => `${ago(st.now - e.atMs)}: ${shown(e.note, 200)}`), bullets: true }] });
  b.push(...resultBlocks(a));
  const reply = a.lastVisibleReply;
  const replyText = reply === null ? undefined : clip(reply.text, MAX_SHOWN_REPLY);
  b.push({ t: "disclosure", summary: t("presentation.managed_page.last_visible_chatgpt_reply_untrusted_not"), blocks: [
    { t: "text", small: true, tone: "warn", text: untrustedReplyNote() },
    reply === null || replyText === undefined ? { t: "text", small: true, text: t("presentation.managed_page.no_reply_has_been_read_from") } : { t: "pre", label: t("presentation.managed_page.last_visible_chatgpt_reply"), text: replyText.text },
  ] });
  const actions: Button[] = [
    ...(canCancel(a.state) ? [{ label: t("ui.managed_flow.cancel_agent"), icon: "stop-circle", action: "managed.cancel" as const, target: a.id, danger: true }] : []),
    ...(a.result !== null ? [{ label: t("presentation.managed_page.copy_result"), icon: "copy", action: "managed.copyResult" as const, target: a.id }] : []),
    { label: t("presentation.managed_page.open_in_operations"), icon: "pulse", route: "operations" as const },
  ];
  b.push({ t: "buttons", label: t("presentation.managed_page.managed_agent_actions"), items: actions });
  return b;
}

export function managedBlocks(st: UiState, selected: string | undefined, forms: Forms = new Map()): Block[] {
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: t("presentation.managed_page.managed_agents_work_on_their_own"), text: managedExplainer() }];
  const v = managedView(st);
  const s = v.status;
  if (!s) {
    blocks.push({ t: "banner", tone: v.badge.tone, icon: v.badge.icon, title: t("presentation.managed_page.managed_agents", { label: v.badge.label }), ...(st.managedError ? { text: plain(st.managedError, 240) } : {}), actions: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" }] });
    return blocks;
  }
  blocks.push(...setup(st, s, forms));
  const entries = st.managedAgents?.agents ?? [];
  const effectiveSelection = selected ?? inTreeOrder(entries)[0]?.id;
  const section = agentsSection(st, s, effectiveSelection);
  const listAt = section.findIndex((b) => b.t === "list" && b.label === t("common.managed_agents"));
  if (listAt < 0) return [...blocks, ...section];
  blocks.push(...section.slice(0, listAt));
  const list = entries;
  const chosen = effectiveSelection === undefined ? undefined : (st.managedDetail?.id === effectiveSelection ? st.managedDetail : list.find((a) => a.id === effectiveSelection));
  const details: Block[] = [];
  if (selected !== undefined && chosen === undefined && s.enabled) details.push({ t: "banner", tone: st.managedDetailError ? "warn" : "neutral", icon: st.managedDetailError ? "warning" : "sync", title: st.managedDetailError ? t("presentation.managed_page.details_unavailable") : t("presentation.managed_page.loading_details"), ...(st.managedDetailError ? { text: plain(st.managedDetailError, 240) } : {}) });
  if (chosen) details.push(...detail(chosen, st));
  blocks.push({ t: "split", label: t("common.managed_agents"), primary: section.slice(listAt), detail: details });
  return blocks;
}