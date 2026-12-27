// The Subagent page: the runs MCP clients asked for, the model APIs they run on, and what applies to every run. Built from four
// separate answers of the gateway (status, runs, one run, endpoints): each part says for itself what it could not read, and a
// failure of one never hides another. Nothing here starts a run, and every text of a run or of the gateway is neutralised plain
// text: a result is what the model reported, never a fact CodeMCP vouches for.
import { t } from "../../i18n.js";
import { visible } from "../approval-detail.js";
import { BUDGET_KEYS, BUDGET_LABEL, WORKLOAD_LABEL, faultText, type EndpointsState, type Fault } from "../model-api.js";
import { redactReport, type UiState } from "../models.js";
import { routeKey } from "../routing/draft.js";
import { routingView } from "../routing/view.js";
import { isActive, reasonText, scopeWords, stateInfo, used, type Readiness, type Run, type RunDetail, type SubagentStatus } from "../subagent.js";
import type { Button } from "./actions.js";
import type { Badge, Block, PageHead, Row } from "./blocks.js";
import { capped, MAX_ROWS } from "./common.js";
import { ago, plain, span } from "./copy.js";
import { endpointsBlocks, type EndpointsView } from "./endpoints-page.js";
import { attached } from "./selectors.js";
import type { Topic } from "./store.js";

export const SUBAGENT_TABS = ["runs", "models", "routing"] as const;
export type SubagentTab = (typeof SUBAGENT_TABS)[number];
export const isSubagentTab = (v: unknown): v is SubagentTab => (SUBAGENT_TABS as readonly unknown[]).includes(v);
export function tabLabel(tab: SubagentTab): string {
  switch (tab) {
    case "runs": return t("presentation.subagent_page.runs");
    case "models": return t("presentation.subagent_page.models_and_providers");
    case "routing": return t("presentation.subagent_page.routing_and_limits");
  }
}

/** `problems` holds what ended any other way than completed. */
export const RUN_FILTERS = ["all", "running", "waiting", "completed", "problems"] as const;
export type RunFilter = (typeof RUN_FILTERS)[number];
export const isRunFilter = (v: unknown): v is RunFilter => (RUN_FILTERS as readonly unknown[]).includes(v);

export interface SubagentView {
  subagentTab: SubagentTab;
  runFilter: RunFilter;
  runQuery: string;
  selectedRun?: string | undefined;
  endpointsView?: EndpointsView | undefined;
}

/** The endpoint list is asked for only where it is shown. */
export function subagentTopics(v: Pick<SubagentView, "subagentTab" | "selectedRun">): Topic[] {
  switch (v.subagentTab) {
    case "runs": return ["subagent", "subagentRuns", "approvals", ...(v.selectedRun !== undefined ? ["subagentRun" as const] : [])];
    case "models": return ["subagent", "endpoints"];
    case "routing": return ["subagent", "endpoints"];
  }
}

/** The longest result shown on the page. */
export const MAX_SHOWN_RESULT = 50_000;

/** Bounded multi-line text that is safe to draw: control and bidirectional characters are escaped, a cut never splits a character. */
export function clip(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text: visible(text), cut: false };
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return { text: visible(text.slice(0, end)), cut: true };
}

const count = (n: number): string => n.toLocaleString("en-US");
const words = (text: string, max: number): string => plain(redactReport(text), max);
const failed = (title: string, why: string | undefined): Block => ({ t: "banner", tone: "warn", icon: "warning", title, ...(why ? { text: words(why, 240) } : {}) });
const checking = (): Block => ({ t: "status", status: { label: t("common.checking"), tone: "neutral", icon: "sync" } });
const faultBanner = (title: string, fault: Fault): Block => ({ t: "banner", tone: "error", icon: "error", title, text: `${faultText(fault)} ${t("presentation.subagent_page.nothing_was_deleted")}` });

/** Every button that would change something, switched off with the reason; the page stays readable. */
function changesOff(blocks: Block[]): Block[] {
  const off = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(off);
    if (typeof x !== "object" || x === null) return x;
    const o = Object.fromEntries(Object.entries(x).map(([k, v]) => [k, off(v)]));
    const action = o["action"];
    return typeof action === "string" && (/^(models|subagent)\./.test(action) || action === "ui.editor.routing") ? { ...o, disabledReason: t("presentation.subagent_page.settings_cannot_be_changed_now") } : o;
  };
  return off(blocks) as Block[];
}

// ------------------------------------------------------------------------------------------------ header

function readinessWord(r: Readiness): Badge {
  switch (r) {
    case "ready": return { label: t("common.ready"), tone: "ok", icon: "pass-filled" };
    case "off": return { label: t("common.off"), tone: "neutral", icon: "circle-outline" };
    case "fault": return { label: t("presentation.subagent_page.settings_unreadable"), tone: "error", icon: "error" };
    case "no_endpoint": return { label: t("presentation.subagent_page.no_model_endpoint"), tone: "warn", icon: "warning" };
    case "no_credential": return { label: t("presentation.subagent_page.no_api_key"), tone: "warn", icon: "key" };
    case "no_route": return { label: t("presentation.subagent_page.no_usable_model"), tone: "warn", icon: "warning" };
  }
}

/** What the gateway said last, or honestly that it said nothing. */
export function readinessBadge(st: UiState): Badge {
  if (!attached(st.snapshot)) return { label: t("common.unknown_gateway_not_attached"), tone: "neutral", icon: "question" };
  if (st.subagent) return readinessWord(st.subagent.readiness);
  return st.subagentError ? { label: t("common.unavailable"), tone: "warn", icon: "warning" } : { label: t("common.checking"), tone: "neutral", icon: "sync" };
}

export function subagentHead(st: UiState): PageHead {
  const s = st.subagent;
  const busy = s === undefined ? "" : [t("common.running_running", { running: s.running }), ...(s.queued > 0 ? [t("presentation.subagent_page.queued_of", { queued: s.queued, max: s.maxQueued })] : [])].join(" · ");
  return { status: readinessBadge(st), ...(busy !== "" ? { note: busy } : {}) };
}

// ------------------------------------------------------------------------------------------------ runs

/** The state of a run as the owner should read it: a run whose call waits for an answer says so. */
const waitsForApproval = (st: UiState, runId: string): boolean => st.gatewayApprovals?.some((a) => a.agentId === runId) === true || st.approvals.pending.some((p) => p.runId === runId);
const runBadge = (st: UiState, r: Run): Badge => (isActive(r.state) && waitsForApproval(st, r.runId) ? { label: t("presentation.subagent_page.waiting_for_approval"), tone: "warn", icon: "bell" } : stateInfo(r.state));

function matches(st: UiState, r: Run, f: RunFilter): boolean {
  switch (f) {
    case "all": return true;
    case "running": return r.state === "running";
    case "waiting": return r.state === "queued" || (isActive(r.state) && waitsForApproval(st, r.runId));
    case "completed": return r.state === "completed";
    case "problems": return !isActive(r.state) && r.state !== "completed";
  }
}

function filterLabel(f: RunFilter): string {
  switch (f) {
    case "all": return t("common.all");
    case "running": return t("common.running");
    case "waiting": return t("presentation.subagent_page.waiting");
    case "completed": return t("common.completed");
    case "problems": return t("presentation.subagent_page.not_completed");
  }
}

const titleOf = (r: Run): string => (r.title.trim() !== "" ? words(r.title, 120) : t("presentation.subagent_page.untitled_run", { id: r.runId.slice(0, 12) }));
const modelText = (r: Run): string => (r.route === null ? t("presentation.subagent_page.no_model_chosen_yet") : `${plain(r.route.model, 80)}${r.route.effort !== "" ? ` (${plain(r.route.effort, 32)})` : ""}`);
/** Running work is shown coarsely (it would otherwise change on every refresh); a run that never started took no time. */
const elapsed = (r: Run, now: number): string => (r.startedAtMs === null ? ago(now - r.createdAtMs) : span((r.finishedAtMs ?? now) - r.startedAtMs, r.finishedAtMs === null));

export const runRow = (st: UiState, r: Run, selected = false): Row => ({
  id: r.runId,
  icon: "hubot",
  title: titleOf(r),
  text: [modelText(r), WORKLOAD_LABEL(r.workload), elapsed(r, st.now)].join(" · "),
  status: runBadge(st, r),
  go: { label: titleOf(r), action: "ui.subagent.run", target: r.runId },
  selected,
});

function resultBlocks(d: RunDetail): Block[] {
  if (d.result === null) return isActive(d.state) ? [] : [{ t: "heading", text: t("common.result"), level: 2 }, { t: "text", text: t("presentation.subagent_page.it_ended_without_a_result") }];
  const body = clip(d.result.text, MAX_SHOWN_RESULT);
  return [
    { t: "heading", text: t("presentation.subagent_page.result_reported_by_the_model"), level: 2 },
    { t: "text", small: true, text: t("presentation.subagent_page.the_model_wrote_this") },
    { t: "pre", label: t("common.result"), text: body.text, collapsible: true },
    ...(body.cut || d.result.truncated ? [{ t: "text" as const, small: true, text: t("presentation.subagent_page.the_result_was_cut") }] : []),
  ];
}

function runBlocks(st: UiState, r: Run): Block[] {
  const d = st.subagentRun?.runId === r.runId ? st.subagentRun : undefined;
  const cancel: Button | undefined = isActive(r.state) ? { label: t("common.cancel"), icon: "stop-circle", action: "subagent.cancel", target: r.runId, danger: true } : undefined;
  const approval: Button | undefined = isActive(r.state) && waitsForApproval(st, r.runId) ? { label: t("presentation.subagent_page.review_the_approval"), icon: "bell", action: "ui.operation.tab", target: "approvals", primary: true } : undefined;
  const blocks: Block[] = [
    { t: "heading", text: titleOf(r), level: 3 },
    { t: "status", status: runBadge(st, r) },
  ];
  if (r.state === "unknown") blocks.push({ t: "text", tone: "error", text: t("presentation.subagent_page.the_outcome_could_not_be_verified") });
  if (r.reason !== "") blocks.push({ t: "text", ...(r.state === "failed" ? { tone: "error" as const } : {}), text: words(reasonText(r.reason), 300) });
  if (d?.detail) blocks.push({ t: "text", small: true, text: words(d.detail, 1000) });
  if (approval || cancel) blocks.push({ t: "buttons", label: t("presentation.subagent_page.run_actions"), items: [...(approval ? [approval] : []), ...(cancel ? [cancel] : [])] });
  if (r.progress !== "" && isActive(r.state)) blocks.push({ t: "facts", items: [{ k: t("common.progress"), v: words(r.progress, 600) }] });
  blocks.push({ t: "heading", text: t("presentation.subagent_page.usage_and_budget"), level: 2 });
  blocks.push({ t: "facts", items: BUDGET_KEYS.map((k) => {
    const n = used(r, k, st.now);
    // The clock of a running run is shown coarsely elsewhere; here it moves in half minutes.
    const shownUse = k === "maxWallSeconds" && r.state === "running" ? Math.floor(n / 30) * 30 : n;
    const max = r.budget[k];
    return { k: BUDGET_LABEL(k), v: max === undefined ? count(shownUse) : t("presentation.subagent_page.used_of_limit", { used: count(shownUse), limit: count(max) }) };
  }) });
  if (st.subagentRunError && !d) blocks.push(failed(t("common.details_unavailable"), st.subagentRunError));
  else if (d) blocks.push(...resultBlocks(d));
  else blocks.push(checking());
  blocks.push({ t: "disclosure", summary: t("presentation.subagent_page.run_details"), blocks: [{ t: "facts", items: [
    { k: t("presentation.subagent_page.run_id"), v: r.runId },
    { k: t("ui.approval_detail.requested_by"), v: words(r.principal, 80) },
    { k: t("presentation.subagent_page.kind_of_work"), v: WORKLOAD_LABEL(r.workload) },
    { k: t("presentation.model_api_page.model"), v: r.route === null ? t("presentation.subagent_page.no_model_chosen_yet") : [`${plain(r.route.endpoint, 80)} / ${modelText(r)}`, ...(r.route.account !== "" ? [plain(r.route.account, 40)] : [])].join(" · ") },
    { k: t("common.permissions"), v: scopeWords(r.scopes) },
    { k: t("presentation.subagent_page.tokens"), v: t("presentation.subagent_page.tokens_split", { input: count(r.usage.inputTokens), output: count(r.usage.outputTokens), cached: count(r.usage.cacheReadTokens), reasoning: count(r.usage.reasoningTokens) }) },
    { k: t("presentation.subagent_page.requested"), v: ago(st.now - r.createdAtMs) },
  ] }] });
  if (d && d.events.length > 0) blocks.push({ t: "disclosure", summary: t("common.events"), blocks: [{ t: "steps", label: t("common.events"), bullets: true, items: d.events.slice(-MAX_ROWS).map((e) => `${ago(st.now - e.atMs)}: ${[words(e.kind.replace(/_/g, " "), 64), words(e.note, 300)].filter(Boolean).join(" · ")}`) }] });
  return blocks;
}

/** The one next step before a run can work; nothing when it can. */
function setup(st: UiState, s: SubagentStatus): Block[] {
  const add: Button = { label: t("presentation.subagent_page.add_model_endpoint"), icon: "add", action: "models.endpoint.add" };
  switch (s.readiness) {
    case "ready": return [];
    case "fault": return [faultBanner(t("presentation.subagent_page.settings_unreadable"), s.fault ?? "other")];
    case "off":
      return st.endpoints?.endpoints.length === 0
        ? [{ t: "card", tone: "neutral", icon: "server-environment", title: t("presentation.subagent_page.no_model_endpoint"), text: t("presentation.subagent_page.subagents_run_on_your_own_model_apis"), button: add }]
        : [{ t: "card", tone: "neutral", icon: "circle-outline", title: t("presentation.subagent_page.subagents_are_off"), text: t("presentation.subagent_page.turn_them_on_to_let_clients_delegate"), button: { label: t("common.turn_on"), icon: "play", action: "subagent.enable" }, buttons: [add] }];
    case "no_endpoint":
      return [{ t: "card", tone: "warn", icon: "server-environment", title: t("presentation.subagent_page.no_model_endpoint"), text: t("presentation.subagent_page.subagents_run_on_your_own_model_apis"), button: add }];
    case "no_credential":
      return [{ t: "card", tone: "warn", icon: "key", title: t("presentation.subagent_page.no_api_key"), text: t("presentation.subagent_page.give_an_account_its_key"), button: { label: t("presentation.subagent_page.open_models_and_providers"), icon: "key", action: "ui.subagent.tab", target: "models" } }];
    case "no_route":
      return [{ t: "card", tone: "warn", icon: "warning", title: t("presentation.subagent_page.no_usable_model"), text: t("presentation.subagent_page.choose_models_for_the_work"), button: { label: t("presentation.subagent_page.open_routing_and_limits"), icon: "arrow-swap", action: "ui.subagent.tab", target: "routing" } }];
  }
}

function runs(st: UiState, v: SubagentView & { reveal?: number | undefined }): Block[] {
  const s = st.subagent;
  const blocks: Block[] = s ? setup(st, s) : st.subagentError ? [failed(t("presentation.subagent_page.readiness_unavailable"), st.subagentError)] : [];
  const list = st.subagentRuns;
  if (!list) return [...blocks, st.subagentRunsError ? failed(t("presentation.subagent_page.runs_unavailable"), st.subagentRunsError) : checking()];
  if (list.runs.length === 0) {
    if (s === undefined || s.readiness === "ready") blocks.push({ t: "rows", label: t("presentation.subagent_page.runs"), items: [], empty: s ? { title: t("presentation.subagent_page.ready_to_delegate"), text: t("presentation.subagent_page.how_a_client_delegates") } : { title: t("presentation.subagent_page.no_run_yet"), text: t("presentation.subagent_page.how_a_client_delegates") } });
  } else {
    const query = v.runQuery.trim().toLowerCase();
    const shown = list.runs.filter((r) => matches(st, r, v.runFilter) && (query === "" || `${titleOf(r)} ${modelText(r)} ${r.route?.endpoint ?? ""} ${r.runId}`.toLowerCase().includes(query)));
    // The chosen run stays open while a filter hides its row; only a run the gateway forgot has nothing to show.
    const selected = list.runs.find((r) => r.runId === v.selectedRun);
    blocks.push({ t: "toolbar", label: t("presentation.subagent_page.show_runs"), search: { label: t("presentation.subagent_page.search_runs"), value: v.runQuery }, filters: [{ t: "filters", label: t("presentation.subagent_page.show_runs"), items: RUN_FILTERS.map((f) => ({ label: filterLabel(f), count: list.runs.filter((r) => matches(st, r, f)).length, action: "ui.subagent.filter" as const, target: f, active: f === v.runFilter })) }] });
    blocks.push({
      t: "split", label: t("presentation.subagent_page.runs"),
      primary: [{ t: "rows", label: t("presentation.subagent_page.runs"), items: capped(shown, MAX_ROWS, (r) => r.runId === selected?.runId).map((r) => runRow(st, r, r.runId === selected?.runId)), empty: { title: t("presentation.subagent_page.no_run_matches"), text: t("presentation.subagent_page.choose_another_filter") } },
        ...(shown.length > MAX_ROWS ? [{ t: "text" as const, small: true, text: t("common.showing_of", { count: MAX_ROWS, total: shown.length }) }] : [])],
      detail: selected ? runBlocks(st, selected) : [],
      back: { label: t("presentation.subagent_page.back_to_runs"), icon: "arrow-left", action: "ui.subagent.run", target: "list" },
      ...(selected ? { detailKey: selected.runId } : {}),
      ...(v.reveal !== undefined ? { reveal: v.reveal } : {}),
    });
  }
  if (v.selectedRun !== undefined && !list.runs.some((r) => r.runId === v.selectedRun)) blocks.push({ t: "banner", tone: "neutral", icon: "info", title: t("ui.subagent_flow.that_run_is_no_longer_known"), text: t("presentation.subagent_page.runs_are_kept_in_memory") });
  if (list.dropped > 0) blocks.push({ t: "text", small: true, text: t("common.could_not_be_read_and_are", { dropped: list.dropped }) });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ routing and limits

/** The saved models of each kind of work, each edited in its own tab. */
function workModels(s: EndpointsState): Block {
  const view = routingView(s);
  const listed = new Set(view.models.map(routeKey));
  return { t: "rows", label: t("presentation.model_api_page.models_by_work"), items: view.workloads.map((w): Row => {
    const refs = view.saved[w.id];
    const attention = refs.some((r) => !listed.has(routeKey(r)) || view.notes[routeKey(r)] !== undefined);
    return {
      id: `routing-${w.id}`,
      title: w.label,
      text: refs.length === 0 ? t("ui.routing.automatic_choice") : refs.map((r, i) => `${i + 1}. ${plain(r.model, 120)} · ${r.effort ?? t("ui.routing.auto")}`).join(" → "),
      ...(attention ? { status: { label: t("presentation.model_api_page.needs_attention"), tone: "warn" as const, icon: "warning" } } : {}),
      button: { label: t("presentation.model_api_page.edit_models"), icon: "edit", action: "ui.editor.routing", target: w.id },
    };
  }) };
}

function routing(st: UiState): Block[] {
  const s = st.endpoints;
  const heading: Block = { t: "heading", text: t("presentation.model_api_page.models_by_work"), level: 2 };
  if (!s) return [heading, st.endpointsError ? failed(t("presentation.model_api_page.model_endpoints_unavailable"), st.endpointsError) : checking()];
  const blocks: Block[] = [
    workModels(s),
    { t: "facts", items: [{ k: t("presentation.model_api_page.default_effort"), v: s.defaultEffort ?? t("presentation.model_api_page.the_provider_s_default") }] },
    { t: "buttons", label: t("presentation.model_api_page.model_defaults_actions"), items: [{ label: t("presentation.model_api_page.set_default_effort"), icon: "settings", action: "models.routing.setEffort" }] },
  ];
  return s.fault === null ? [heading, ...blocks] : [heading, faultBanner(t("presentation.model_api_page.model_endpoints_unavailable"), s.fault), ...changesOff(blocks)];
}

function limits(st: UiState): Block[] {
  const s = st.subagent;
  const heading: Block = { t: "heading", text: t("presentation.subagent_page.limits_of_every_run"), level: 2 };
  if (!s) return [heading, st.subagentError ? failed(t("presentation.subagent_page.limits_unavailable"), st.subagentError) : checking()];
  const c = s.config;
  const blocks: Block[] = [
    { t: "rows", label: t("presentation.subagent_page.limits_of_every_run"), items: [
      { id: "limit.enabled", icon: "hubot", title: t("presentation.subagent_page.let_clients_start_runs"), text: c.enabled ? t("common.on") : t("common.off"), button: c.enabled ? { label: t("common.turn_off"), icon: "debug-stop", action: "subagent.disable" } : { label: t("common.turn_on"), icon: "play", action: "subagent.enable" } },
      { id: "limit.scopes", icon: "shield", title: t("ui.subagent_flow.scope_ceiling"), text: scopeWords(c.scopeCeiling), button: { label: t("common.change"), icon: "edit", action: "subagent.setScopeCeiling" } },
      { id: "limit.budget", icon: "dashboard", title: t("ui.subagent_flow.budget_of_a_run"), text: BUDGET_KEYS.flatMap((k) => (c.budget[k] === undefined ? [] : [`${BUDGET_LABEL(k)}: ${count(c.budget[k])}`])).join(" · "), button: { label: t("common.change"), icon: "edit", action: "subagent.setBudget" } },
      { id: "limit.running", icon: "list-ordered", title: t("ui.subagent_flow.runs_at_once"), text: t("presentation.subagent_page.runs_at_once_and_queue", { running: c.maxRunning, queued: s.maxQueued }), button: { label: t("common.change"), icon: "edit", action: "subagent.setMaxRunning" } },
    ] },
    { t: "heading", text: t("presentation.subagent_page.denied_paths"), level: 2 },
    c.pathDeny.length === 0
      ? { t: "text", small: true, text: t("ui.subagent_flow.no_path_is_denied") }
      : { t: "steps", label: t("presentation.subagent_page.denied_paths"), items: c.pathDeny.map((p) => plain(p, 256)), bullets: true },
    { t: "buttons", label: t("presentation.model_api_page.path_actions"), items: [
      { label: t("presentation.model_api_page.add_a_denied_path"), icon: "add", action: "subagent.addPathDeny" },
      { label: t("presentation.model_api_page.remove_a_denied_path"), icon: "trash", action: "subagent.removePathDeny", ...(c.pathDeny.length === 0 ? { disabledReason: t("ui.subagent_flow.no_path_is_denied") } : {}) },
    ] },
  ];
  // While the settings cannot be read the values are the gateway's safe fallback, not what the owner saved.
  return s.fault === null ? [heading, ...blocks] : [heading, faultBanner(t("presentation.subagent_page.settings_unreadable"), s.fault), ...changesOff(blocks)];
}

// ------------------------------------------------------------------------------------------------ the page

export function subagentBlocks(st: UiState, v: SubagentView & { reveal?: number | undefined }): Block[] {
  const tabs: Block = { t: "filters", tabs: true, label: t("presentation.subagent_page.sections"), items: SUBAGENT_TABS.map((id) => ({ label: tabLabel(id), action: "ui.subagent.tab" as const, target: id, active: id === v.subagentTab })) };
  switch (v.subagentTab) {
    case "runs": return [tabs, ...runs(st, v)];
    case "models": {
      const blocks = endpointsBlocks(st, v.endpointsView ?? {});
      const fault = st.endpoints?.fault ?? null;
      return fault === null ? [tabs, ...blocks] : [tabs, faultBanner(t("presentation.model_api_page.model_endpoints_unavailable"), fault), ...changesOff(blocks)];
    }
    case "routing": return [tabs, ...routing(st), ...limits(st)];
  }
}
