// What the Managed agents page and the sidebar say about managed agents, as plain data derived from the gateway's `managed.*` and
// `agents.managed.*` answers. A managed agent works on its own in ChatGPT; it is never merged with Chat Tasks (where the person
// sends each prompt) and is labelled "managed (autonomous)" wherever it is listed. Nothing is "Ready" unless the gateway said
// ready and every readiness item passed. The canonical result (what the child reported) and the last visible ChatGPT reply
// (untrusted page text) are separate blocks, and neither is ever interpreted: everything here is neutralised plain text.
import { t } from "../../i18n.js";
import { visible } from "../approval-detail.js";
import { isTerminal, canCancel, canDelete, childAttested, managedExplainer, managedTerms, PAGE_LIMIT, READINESS_LABELS, READINESS_ORDER, resultStatusWord, STATE_INFO, stateMeaning, untrustedReplyNote, firstProblem, type AgentAttempt, type ManagedAgent, type ManagedStatus } from "../managed.js";
import type { UiState } from "../models.js";
import { shown } from "../oauth-consent.js";
import { scopeInfo } from "../oauth.js";
import type { Button } from "./actions.js";
import type { Badge, Block, Forms, GridRow, Tone } from "./blocks.js";
import { ago, ingressLabel, plain, providerName } from "./copy.js";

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

/** "endpoint / model (effort)": where an API attempt ran; empty when the attempt has no route (a browser backend). */
export function routeText(r: AgentAttempt["route"]): string {
  if (r === null || (r.endpoint === "" && r.model === "")) return "";
  return `${plain(r.endpoint, 48)} / ${plain(r.model, 80)}${r.effort !== "" ? ` (${plain(r.effort, 32)})` : ""}${r.account !== "" ? ` · ${plain(r.account, 32)}` : ""}`;
}

/** The indentation of a sub-agent in the execution tree. */
const treePrefix = (depth: number): string => (depth > 0 ? `${"· ".repeat(Math.min(depth - 1, 6))}↳ ` : "");

function agentRow(a: ManagedAgent, st: UiState): GridRow {
  const info = STATE_INFO[a.state];
  const last = a.attempts[a.attempts.length - 1];
  const route = last === undefined ? "" : routeText(last.route);
  return {
    id: `managed.${a.id}`,
    cells: [
      { text: `${treePrefix(a.depth)}${agentTitle(a, 120)}`, strong: true },
      { text: info.label, tone: info.tone, icon: info.icon },
      { text: `${providerName(a.backend)}${route !== "" ? ` · ${route}` : ""}` },
      { text: t("presentation.managed_page.attempt_turn", { attempt: a.attempt, turn: a.turn }) },
      { text: ago(st.now - a.updatedMs) },
      { text: a.lastCompletedResponseMs === null ? "" : ago(st.now - a.lastCompletedResponseMs) },
    ],
    select: { label: t("common.details"), action: "ui.managed.select", target: a.id },
    ...(canDelete(a) ? { actions: [{ label: t("ui.manage.delete"), icon: "trash", action: "managed.delete" as const, target: a.id, danger: true }] } : {}),
  };
}

function agentsSection(st: UiState, s: ManagedStatus): Block[] {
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
  blocks.push({ t: "grid", label: t("common.managed_agents"), head: [t("common.managed_agent"), t("common.state"), t("presentation.managed_page.backend_and_model"), t("presentation.managed_page.attempt_and_turn"), t("common.updated"), t("presentation.managed_page.last_completed_response")], rows: ordered.map((a) => agentRow(a, st)), empty: { title: t("presentation.managed_page.no_managed_agent_has_run_yet"), text: t("presentation.managed_page.an_mcp_client_starts_one_with") } });
  // Said only when the list is cut: older agents are not listed or some rows could not be read.
  if (page.total > PAGE_LIMIT || page.dropped > 0) blocks.push({ t: "text", small: true, text: `${t("common.showing_of", { count: page.agents.length, total: page.total })}${page.total > PAGE_LIMIT ? ` ${t("presentation.managed_page.older_agents_are_not_listed")}` : ""}${page.dropped > 0 ? ` ${t("presentation.managed_page.could_not_be_read_and_are", { dropped: page.dropped })}` : ""}` });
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

const tokens = (n: number): string => n.toLocaleString("en-US");

/** One row per attempt: where it ran and what it used; a failover (a later attempt on another backend) is also said in words below. */
export function attemptBlocks(a: ManagedAgent): Block[] {
  if (a.attempts.length === 0) return [];
  const rows: GridRow[] = a.attempts.map((x, i): GridRow => {
    const u = x.usage;
    return {
      id: `attempt.${a.id}.${x.attempt}.${i}`,
      cells: [
        { text: String(x.attempt), strong: true },
        { text: `${providerName(x.backend)} · ${plain(x.state.replace(/_/g, " "), 32)}` },
        { text: routeText(x.route) },
        { text: u === null ? "" : t("presentation.managed_page.usage_of_attempt", { requests: u.requests, calls: u.toolCalls, input: tokens(u.inputTokens), output: tokens(u.outputTokens) }) },
      ],
    };
  });
  const failovers = a.attempts.flatMap((x, i) => { const prev = a.attempts[i - 1]; return prev !== undefined && prev.backend !== x.backend ? [t("presentation.managed_page.attempt_ended_and_continued_on", { attempt: prev.attempt, from: providerName(prev.backend), state: plain(prev.state.replace(/_/g, " "), 32), next: x.attempt, to: providerName(x.backend) })] : []; });
  return [
    { t: "heading", text: t("presentation.managed_page.attempts"), level: 3 },
    { t: "grid", label: t("presentation.managed_page.attempts_of_the_agent"), pagination: false, compact: true,
      head: [t("presentation.managed_page.attempt"), t("presentation.managed_page.backend_and_state"), t("presentation.managed_page.route"), t("presentation.managed_page.usage")], rows },
    ...(failovers.length > 0 ? [{ t: "steps" as const, label: t("presentation.managed_page.failover_history"), items: failovers, bullets: true }] : []),
  ];
}

/** The sub-agents under this agent (the execution tree), each opening its own details. */
export function childBlocks(a: ManagedAgent, st: UiState): Block[] {
  const all = st.managedAgents?.agents ?? [];
  const below = inTreeOrder(all.filter((x) => x.rootId === a.rootId)).filter((x) => x.id !== a.id && x.depth > a.depth && isUnder(x, a, all));
  if (below.length === 0) return [];
  return [
    { t: "heading", text: t("presentation.managed_page.sub_agents"), level: 3 },
    { t: "grid", label: t("presentation.managed_page.sub_agents_of_the_agent"), pagination: false, compact: true, head: [t("common.managed_agent"), t("common.state"), t("presentation.managed_page.backend_and_model")], rows: below.map((x): GridRow => {
      const info = STATE_INFO[x.state];
      const last = x.attempts[x.attempts.length - 1];
      return { id: `child.${a.id}.${x.id}`, cells: [{ text: `${treePrefix(x.depth - a.depth)}${agentTitle(x, 100)}`, strong: true }, { text: info.label, tone: info.tone, icon: info.icon }, { text: `${providerName(x.backend)}${last !== undefined && routeText(last.route) !== "" ? ` · ${routeText(last.route)}` : ""}` }], select: { label: t("common.details"), action: "ui.managed.select", target: x.id } };
    }) },
  ];
}

function isUnder(x: ManagedAgent, ancestor: ManagedAgent, all: readonly ManagedAgent[]): boolean {
  const byId = new Map(all.map((y) => [y.id, y]));
  for (let cur = x, hops = 0; hops < 64; hops += 1) {
    if (cur.parentId === ancestor.id) return true;
    const next = cur.parentId === null ? undefined : byId.get(cur.parentId);
    if (next === undefined) return false;
    cur = next;
  }
  return false;
}

function detail(a: ManagedAgent, st: UiState): Block[] {
  const info = STATE_INFO[a.state];
  const b: Block[] = [{ t: "heading", text: agentTitle(a, Number.MAX_SAFE_INTEGER), level: 3 }];
  b.push({ t: "banner", tone: info.tone, icon: info.icon, title: info.label, text: `${stateMeaning(a.state, providerName(a.backend))}${a.statusReason !== "" ? ` ${t("presentation.managed_page.reason_reason", { reason: plain(a.statusReason, 240) })}` : ""}` });
  b.push({ t: "facts", items: [
    { k: t("common.kind"), v: t("presentation.managed_page.managed_agent_autonomous_backend", { backend: providerName(a.backend) }) },
    { k: t("presentation.managed_page.agent_id"), v: a.id },
    ...(a.parentId !== null ? [{ k: t("presentation.managed_page.subagent_of"), v: a.parentId }, { k: t("presentation.managed_page.root_agent"), v: a.rootId }] : []),
    ...(a.candidates.length > 0 ? [{ k: t("presentation.managed_page.may_run_on"), v: a.candidates.map((c) => providerName(c)).join(" → ") }] : []),
    ...(a.attempts.length > 0 ? [{ k: t("presentation.managed_page.current_route"), v: `${providerName(a.attempts[a.attempts.length - 1]?.backend ?? a.backend)}${routeText(a.attempts[a.attempts.length - 1]?.route ?? null) !== "" ? ` · ${routeText(a.attempts[a.attempts.length - 1]?.route ?? null)}` : ""}` }] : []),
    ...(a.policySummary !== "" ? [{ k: t("presentation.managed_page.limits"), v: plain(a.policySummary, 600) }] : []),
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
  b.push(...attemptBlocks(a));
  b.push(...childBlocks(a, st));
  b.push(...resultBlocks(a));
  const reply = a.lastVisibleReply;
  const replyText = reply === null ? undefined : clip(reply.text, MAX_SHOWN_REPLY);
  const chatgpt = a.backend === "chatgpt-web";
  // An agent on a model API has no page to read a reply from.
  if (reply !== null || st.managed?.backends.find((x) => x.id === a.backend)?.kind !== "native") b.push({ t: "disclosure", summary: chatgpt ? t("presentation.managed_page.last_visible_chatgpt_reply_untrusted_not") : t("presentation.managed_page.last_visible_reply_untrusted_not_the_result"), blocks: [
    { t: "text", small: true, tone: "warn", text: chatgpt ? untrustedReplyNote() : t("presentation.managed_page.read_from_the_provider_s_page_it_is_diagnostic_text_only") },
    reply === null || replyText === undefined ? { t: "text", small: true, text: t("presentation.managed_page.no_reply_has_been_read_from") } : { t: "pre", label: chatgpt ? t("presentation.managed_page.last_visible_chatgpt_reply") : t("presentation.managed_page.last_visible_reply"), text: replyText.text },
  ] });
  const actions: Button[] = [
    ...(canCancel(a.state) ? [{ label: t("ui.managed_flow.cancel_agent"), icon: "stop-circle", action: "managed.cancel" as const, target: a.id, danger: true }] : []),
    ...(a.result !== null ? [{ label: t("presentation.managed_page.copy_result"), icon: "copy", action: "managed.copyResult" as const, target: a.id }] : []),
    ...(canDelete(a) ? [{ label: t("ui.manage.delete"), icon: "trash", action: "managed.delete" as const, target: a.id, danger: true }] : []),
    { label: t("presentation.managed_page.open_in_operations"), icon: "pulse", route: "operations" as const },
  ];
  b.push({ t: "buttons", label: t("presentation.managed_page.managed_agent_actions"), items: actions });
  return b;
}

export function managedBlocks(st: UiState, forms: Forms = new Map()): Block[] {
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: t("presentation.managed_page.managed_agents_work_on_their_own"), text: managedExplainer() }];
  const v = managedView(st);
  const s = v.status;
  if (!s) {
    blocks.push({ t: "banner", tone: v.badge.tone, icon: v.badge.icon, title: t("presentation.managed_page.managed_agents", { label: v.badge.label }), ...(st.managedError ? { text: plain(st.managedError, 240) } : {}), actions: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" }] });
    return blocks;
  }
  blocks.push(...setup(st, s, forms));
  blocks.push(...agentsSection(st, s));
  return blocks;
}

/** The details tab of one managed agent: its own page, built from the agent the gateway returned for that id. */
export function managedDetailPage(st: UiState, selected: string | undefined): { title: string; blocks: Block[] } {
  const chosen = selected === undefined ? undefined : (st.managedDetail?.id === selected ? st.managedDetail : st.managedAgents?.agents.find((a) => a.id === selected));
  if (chosen) return { title: agentTitle(chosen, 80), blocks: detail(chosen, st) };
  const failed = st.managedDetailError !== undefined;
  return { title: t("presentation.pages.managed_agents"), blocks: [{ t: "banner", tone: failed ? "warn" : "neutral", icon: failed ? "warning" : "sync", title: failed ? t("presentation.managed_page.details_unavailable") : t("presentation.managed_page.loading_details"), ...(failed ? { text: plain(st.managedDetailError ?? "", 240) } : {}) }] };
}
