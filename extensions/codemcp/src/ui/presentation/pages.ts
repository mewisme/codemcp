// What the Control Center shows, as plain data: blocks of sanitized text and allowlisted buttons. Built from the same
// summaries as the sidebar. Only the facts of the page being shown are included (the host fetches nothing else), and no token,
// key, cookie, URL query or local path is ever put in a block.
import { aboutRows, diagnosticsChecks, elapsed, fallbacks, gatewayVersionMismatch, healthWord, redactReport, type Health, type UiState } from "../models.js";
import { t } from "../../i18n.js";
import type { Button, Route } from "./actions.js";
import { integrationStateWord, loginExplainer, manualChatNote, manualChatSteps, modeWord, plain, plainFull, ago, truncate } from "./copy.js";
import type { Badge, Block, Forms, GridRow, Item, NavGroup, Page, Shell, Tone } from "./blocks.js";
import { operationsPage, permissionsPage } from "./pages-core.js";
import { managedBlocks, managedDetailPage } from "./managed-page.js";
import { backendsBlocks } from "./backends-page.js";
import { traceCallPage, traceExplorer } from "./activity-page.js";
import { authenticationBlocks, oauthView, type AuthTab } from "./oauth-page.js";
import { connectionsBlocks, type ConnTab } from "./connections-page.js";
import { telegramBlocks, telegramTopics, type TelegramEphemeral, type TelegramTab } from "./telegram-page.js";
import { settingsBlocks } from "./settings-page.js";
import { runtimesBlocks } from "./runtimes-page.js";
import { agentSummaries, approvalsWaiting, browserSummary, connectionSummaries, gatewaySummary, groupLabel, modeWords, nextAction, operationsView, policyView, providerSummaries, readiness, workspaceSummary, type AgentGroup, type AgentSummary, type Summary } from "./selectors.js";
import type { Topic } from "./store.js";

export interface ViewState {
  agentFilter: AgentGroup | "all";
  selectedAgent?: string;
  activityFilter: string;
  /** Operations page: kind filter (`all` or an operation kind), state filter and the row whose details are open. */
  opKind: string;
  opState: "all" | "active" | "ended" | "unknown";
  selectedOperation?: string | undefined;
  /** Connections page: the first row of the authorized-clients page being shown. */
  oauthOffset: number;
  /** Managed agents page: the agent whose details are open. */
  selectedManaged?: string | undefined;
  /** Authentication page: the section being shown. */
  authTab: AuthTab;
  /** Connections page: the transport being shown. */
  connTab: ConnTab;
  /** Settings page: the search words. */
  settingsQuery: string;
  /** Telegram page: the section being shown, and the activity type filter (`all` or a type present on the page). */
  telegramTab: TelegramTab;
  telegramActivityType: string;
}
export const freshView = (): ViewState => ({ agentFilter: "all", activityFilter: "", opKind: "all", opState: "all", oauthOffset: 0, authTab: "overview", connTab: "overview", settingsQuery: "", telegramTab: "overview", telegramActivityType: "all" });

export function titleOf(route: Route): string {
  switch (route) {
    case "overview": return t("common.overview");
    case "operations": return t("common.operations");
    case "permissions": return t("common.permissions");
    case "connections": return t("presentation.connections_page.connections");
    case "authentication": return t("presentation.pages.authentication");
    case "settings": return t("presentation.pages.settings");
    case "runtimes": return t("presentation.pages.runtimes_assets");
    case "agents": return t("presentation.pages.chat_tasks_2");
    case "managed": return t("presentation.pages.managed_agents");
    case "backends": return t("presentation.pages.agent_backends");
    case "providers": return t("presentation.pages.providers");
    case "browser": return t("common.browser");
    case "telegram": return t("presentation.pages.telegram");
    case "diagnostics": return t("common.diagnostics");
    case "about": return t("presentation.pages.about");
    case "tools.activity": return t("presentation.pages.activity_approvals");
    case "tools.reviews": return t("presentation.pages.reviews_experiments");
    case "tools.changes": return t("presentation.activity_page.changes");
    case "tools.capabilities": return t("presentation.pages.capabilities");
    case "tools.skills": return t("presentation.pages.skills");
    case "tools.memory": return t("presentation.pages.memory");
    case "managed.detail": return t("presentation.pages.managed_agents");
    case "tools.call": return t("presentation.activity_page.tool_calls");
  }
}
/** The sections of "Tools & Data": one nav entry opens the first, tabs on each page switch between them. */
const MORE: { route: Route; icon: string }[] = [
  { route: "tools.activity", icon: "history" }, { route: "tools.reviews", icon: "checklist" }, { route: "tools.changes", icon: "git-compare" }, { route: "tools.capabilities", icon: "extensions" }, { route: "tools.skills", icon: "book" }, { route: "tools.memory", icon: "database" },
];
const isTools = (r: Route): boolean => r.startsWith("tools.");

const badge = (s: { status: string; tone: Tone; icon: string }): Badge => ({ label: s.status, tone: s.tone, icon: s.icon });
const MAX_ROWS = 100;

function itemOf(s: Summary, extra: Partial<Item> = {}): Item {
  return { id: s.id, title: s.title, status: badge(s), ...(s.detail ? { text: s.detail } : {}), ...(s.actions.length ? { actions: s.actions } : {}), ...extra };
}

/** "3 running" / "Nothing running", the same words wherever operations are summarised. */
function operationsStatus(st: UiState): { status: string; tone: Tone; icon: string } {
  const o = operationsView(st);
  if (o.state === "unavailable") return { status: t("common.unavailable"), tone: "neutral", icon: "warning" };
  if (o.state === "loading") return { status: t("common.checking"), tone: "neutral", icon: "sync" };
  if (o.unknown > 0) return { status: t("presentation.pages.unknown_outcomes", { count: o.unknown }), tone: "error", icon: "question" };
  return o.running > 0 ? { status: t("common.running_running", { running: o.running }), tone: o.blocking > 0 ? "warn" : "neutral", icon: "sync" } : { status: t("presentation.pages.nothing_running"), tone: "ok", icon: "pass" };
}

/** One line for the Runtimes & Assets card: only what the workspace host reported. */
function runtimesStatus(st: UiState): string {
  const f = st.runtimes;
  if (!f) return t("presentation.pages.open_it_to_check");
  const ready = f.runtimes.filter((r) => r.state === "ready").length;
  return t("presentation.pages.of_runtimes_ready", { ready, count: f.runtimes.length });
}

export function shellOf(st: UiState, route: Route): Shell {
  const r = readiness(st);
  const w = workspaceSummary(st.snapshot);
  const g = gatewaySummary(st.snapshot);
  const providers = providerSummaries(st);
  const needs = st.agents ? agentSummaries(st.agents, st.now).filter((a) => a.group === "needs").length : 0;
  const worst = (xs: Summary[]): Summary => xs.find((x) => x.tone === "error") ?? xs.find((x) => x.tone === "warn") ?? xs[0]!;
  const p = worst(providers);
  const pv = policyView(st);
  const ops = operationsStatus(st);
  const waiting = approvalsWaiting(st);
  const item = (to: Route, icon: string, badge?: number, badgeLabel?: string): NavGroup["items"][number] => ({ route: to, label: to === "tools.activity" ? t("presentation.pages.tools_data") : titleOf(to), icon, active: to === route || (to === "tools.activity" && isTools(route)), ...(badge ? { badge, ...(badgeLabel ? { badgeLabel } : {}) } : {}) });
  return {
    headline: r.headline,
    tone: r.tone,
    chips: [
      { label: t("common.workspace"), status: w.status, tone: w.tone, icon: w.icon, route: "overview" },
      { label: t("common.gateway"), status: g.status, tone: g.tone, icon: g.icon, route: g.health === "connected" ? "connections" : "diagnostics" },
      { label: t("presentation.pages.mode"), status: modeWords(pv), tone: pv.state === "ready" && pv.fullControl ? "warn" : "neutral", icon: pv.state === "ready" && pv.fullControl ? "warning" : "shield", route: "permissions" },
      { label: t("common.operations"), status: ops.status, tone: ops.tone, icon: ops.icon, route: "operations" },
      { label: t("presentation.pages.providers"), status: providers.every((x) => x.health === "connected") ? t("common.connected") : p.status, tone: p.tone, icon: p.icon, route: "providers" },
    ],
    nav: [
      { label: t("presentation.pages.core"), items: [item("overview", "home"), item("operations", "pulse", waiting, t("common.approvals_waiting", { count: waiting })), item("permissions", "shield"), item("connections", "plug"), item("authentication", "key", oauthView(st).pending, t("presentation.pages.oauth_connections_awaiting_approval", { count: oauthView(st).pending }))] },
      { label: t("presentation.pages.integrations"), items: [item("agents", "comment-discussion", needs, t("presentation.pages.need_you", { count: needs })), item("managed", "robot"), item("backends", "server-environment"), item("providers", "account"), item("browser", "browser"), item("telegram", "comment", st.telegram?.counts.pending, (st.telegram?.counts.pending ?? 0) === 1 ? t("presentation.pages.n_1_pairing_request_awaiting_review") : t("presentation.pages.pairing_requests_awaiting_review", { value: st.telegram?.counts.pending ?? 0 }))] },
      { label: t("presentation.pages.advanced"), items: [item("settings", "settings-gear"), item("runtimes", "server-process"), item("tools.activity", "tools"), item("diagnostics", "debug-alt"), item("about", "info")] },
    ],
  };
}

// ------------------------------------------------------------------------------------------------ overview

function overview(st: UiState): Block[] {
  const r = readiness(st);
  const w = workspaceSummary(st.snapshot);
  const blocks: Block[] = [{ t: "banner", tone: r.tone, icon: r.tone === "ok" ? "pass-filled" : r.tone === "error" ? "error" : "info", title: r.headline, text: r.detail }];
  const pv = policyView(st);
  const conn = connectionSummaries(st.snapshot);
  const next = nextAction(st);
  if (next && !r.attention.some((s) => s.actions.some((a) => a.action === next.action && a.route === next.route && a.target === next.target))) {
    blocks.push({ t: "heading", text: t("presentation.pages.next_step"), level: 2 });
    blocks.push({ t: "buttons", label: t("presentation.pages.next_step"), items: [{ ...next, primary: true }] });
  }
  const choose: Button = { label: t("presentation.pages.choose_workspace"), icon: "list-selection", action: "workspace.pick" };
  const wsListed = r.attention.some((a) => a.id === "workspace");
  if (r.attention.length) blocks.push({ t: "heading", text: t("presentation.pages.needs_your_attention"), level: 2 }, { t: "list", label: t("presentation.pages.needs_your_attention"), actionLayout: "card", items: r.attention.map((a) => itemOf(a, a.id === "workspace" ? { actions: [...a.actions, choose] } : {})) });
  // Keep the active workspace as a dedicated card with full-size actions.
  // When it needs attention the same card is already shown above; do not
  // duplicate activation/reconciliation buttons or a second workspace card.
  if (!wsListed) blocks.push(
    { t: "heading", text: t("common.this_workspace"), level: 2 },
    { t: "list", label: t("common.workspace"), actionLayout: "card", items: [itemOf(w, { actions: [...w.actions, choose] })] },
  );

  const others = st.snapshot.coordination.windows.filter((x) => x.windowId !== st.snapshot.coordination.youId);
  if (others.length) blocks.push({ t: "facts", items: others.map((o) => ({ k: plain(o.label, 40), v: `${o.isHolder ? t("common.active") : t("presentation.pages.not_active")} · ${plain(o.environment, 30)}${o.hostConnected ? "" : ` · ${t("presentation.pages.workspace_host_disconnected")}`}` })) });
  const agents = st.agents ? agentSummaries(st.agents, st.now) : undefined;
  const needs = agents?.filter((a) => a.group === "needs").length ?? 0;
  const providers = providerSummaries(st);
  const browser = browserSummary(st);
  const issues = diagnosticsChecks(st).filter((c) => c.health === "blocked" || c.health === "degraded").length;
  const opsStatus = operationsStatus(st);

  // A single compact Dice UI table covers Core, Integrations and Advanced;
  // workspace management stays in its own card. Host actions remain unchanged.
  const summaryRows: GridRow[] = [
    {
      id: "overview.operations",
      cells: [
        { text: t("common.operations"), strong: true },
        { text: t("presentation.pages.core") },
        { text: opsStatus.status, tone: opsStatus.tone },
        { text: t("presentation.pages.running_mcp_operations_and_approvals") },
      ],
      select: { label: t("common.details"), route: "operations" },
    },
    {
      id: "overview.permissions",
      cells: [
        { text: t("common.permissions"), strong: true },
        { text: t("presentation.pages.core") },
        { text: modeWords(pv), tone: pv.state === "ready" && pv.fullControl ? "warn" : "neutral" },
        { text: t("presentation.pages.control_what_tools_can_do") },
      ],
      select: { label: t("common.details"), route: "permissions" },
    },
    {
      id: "overview.connections",
      cells: [
        { text: t("presentation.connections_page.connections"), strong: true },
        { text: t("presentation.pages.core") },
        { text: t("presentation.pages.connected", { count: conn.filter((c) => c.health === "connected").length, count2: conn.length }),
          tone: conn.some((c) => c.tone === "error") ? "error" : "neutral" },
        { text: t("presentation.pages.mcp_transports_and_tunnels") },
      ],
      select: { label: t("common.details"), route: "connections" },
    },
    {
      id: "overview.agents",
      cells: [
        { text: t("presentation.pages.chat_tasks_2"), strong: true },
        { text: t("presentation.pages.integrations") },
        { text: !agents ? t("presentation.pages.not_loaded_yet") : agents.length === 0 ? t("common.no_chat_tasks_yet")
          : needs > 0 ? (t("presentation.pages.need_you", { count: needs }))
          : t("presentation.pages.nothing_waiting_for_you"), tone: needs > 0 ? "warn" : "neutral" },
        { text: t("presentation.pages.workflows_your_mcp_clients_start_you") },
      ],
      select: { label: t("common.details"), route: "agents" },
    },
    {
      id: "overview.providers",
      cells: [
        { text: t("presentation.pages.providers"), strong: true },
        { text: t("presentation.pages.integrations") },
        { text: t("presentation.pages.connected", { count: providers.filter((p) => p.health === "connected").length, count2: providers.length }),
          tone: providers.some((p) => p.tone === "error") ? "error"
            : providers.some((p) => p.tone === "warn") ? "warn" : "neutral" },
        { text: providers.map((p) => `${p.title}: ${p.status}`).join(" · ") },
      ],
      select: { label: t("common.details"), route: "providers" },
    },
    {
      id: "overview.browser",
      cells: [
        { text: t("common.browser"), strong: true },
        { text: t("presentation.pages.integrations") },
        { text: browser.status, tone: browser.tone },
        { text: browser.title },
      ],
      select: { label: t("common.details"), route: "browser" },
    },
  ];
  // Advanced items share the same Overview table, group and column layout.
  summaryRows.push(
    {
      id: "overview.tools",
      cells: [
        { text: t("presentation.pages.tools_data"), strong: true },
        { text: t("presentation.pages.advanced") },
        { text: "" },
        { text: t("presentation.pages.activity_reviews_skills_memory") },
      ],
      select: { label: t("common.details"), route: "tools.activity" },
    },
    {
      id: "overview.runtimes",
      cells: [
        { text: t("presentation.pages.runtimes_assets"), strong: true },
        { text: t("presentation.pages.advanced") },
        { text: runtimesStatus(st),
          tone: st.runtimes?.runtimes.every((r) => r.state === "ready") === true ? "ok" : "neutral" },
        { text: t("presentation.pages.what_eval_runs_on_the_programs") },
      ],
      select: { label: t("common.details"), route: "runtimes" },
    },
    {
      id: "overview.diagnostics",
      cells: [
        { text: t("common.diagnostics"), strong: true },
        { text: t("presentation.pages.advanced") },
        { text: issues === 0 ? t("presentation.pages.no_problems_found") : t("presentation.pages.to_look_at", { issues }),
          tone: issues === 0 ? "ok" : "warn" },
        { text: t("presentation.pages.versions_protocol_native_module_and_recent") },
      ],
      select: { label: t("common.details"), route: "diagnostics" },
    },
  );
  blocks.push({
    t: "grid", label: t("common.overview"), pagination: false, compact: true,
    head: [t("presentation.pages.name"), t("presentation.pages.group"), t("common.status"), t("common.details")], rows: summaryRows,
  });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ agents

const FILTERS: (AgentGroup | "all")[] = ["all", "needs", "active", "blocked", "finished"];
const filterLabel = (f: AgentGroup | "all"): string => (f === "all" ? t("common.all") : groupLabel(f));

function agentDetail(a: AgentSummary): Block[] {
  const b: Block[] = [{ t: "heading", text: a.purpose, level: 3 }];
  b.push({ t: "banner", tone: a.tone, icon: a.icon, title: a.status, ...(a.detail ? { text: a.detail } : {}) });
  b.push({ t: "facts", items: [
    { k: t("presentation.copy.provider"), v: a.providerName },
    { k: t("presentation.pages.chat_mode"), v: a.mode ?? t("presentation.pages.no_chat_opened_yet") },
    { k: t("ui.approval_detail.attempt"), v: String(a.attempt) },
    ...(a.updated ? [{ k: t("common.updated"), v: a.updated }] : []),
    { k: t("presentation.pages.task_id"), v: plain(a.agentId, 40) },
    ...(a.parentId ? [{ k: t("presentation.pages_core.subtask_of"), v: plain(a.parentId, 40) }] : []),
    { k: t("presentation.pages.reply"), v: a.hasResult ? t("presentation.pages.stored_as_untrusted_text_it_cannot") : t("presentation.managed_page.none_yet") },
  ] });
  if (a.actions.length || a.hasResult) b.push({ t: "buttons", label: t("presentation.pages.task_actions"), items: [...a.actions.filter((x) => x.action !== undefined && x.action !== "ui.agent.select"), ...(a.hasResult ? [{ label: t("presentation.pages.view_reply"), icon: "eye", action: "agent.viewResult" as const, target: a.agentId }] : [])] });
  b.push({ t: "steps", label: t("presentation.pages.how_a_chat_task_works"), items: manualChatSteps() });
  return b;
}

function agents(st: UiState, v: ViewState): Block[] {
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: t("presentation.pages.you_send_the_messages"), text: manualChatNote() }];
  if (!st.agents) {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages.chat_tasks_are_unavailable"), text: st.agentsError ? plain(redactReport(st.agentsError), 200) : t("presentation.pages.the_workspace_host_has_not_answered"), actions: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" }] });
    return blocks;
  }
  const all = agentSummaries(st.agents, st.now);
  if (all.length === 0) {
    blocks.push({ t: "list", label: t("presentation.pages.chat_tasks"), items: [], empty: { title: t("common.no_chat_tasks_yet"), text: t("presentation.pages.when_an_mcp_client_starts_a"), actions: [{ label: t("presentation.pages.set_up_a_provider"), icon: "account", route: "providers" }] } });
    return blocks;
  }
  const count = (f: AgentGroup | "all"): number => (f === "all" ? all.length : all.filter((a) => a.group === f).length);
  blocks.push({ t: "filters", label: t("presentation.pages.show"), items: FILTERS.map((f) => ({ label: filterLabel(f), count: count(f), action: "ui.agent.filter" as const, target: f, active: v.agentFilter === f })) });
  const shown = all.filter((a) => v.agentFilter === "all" || a.group === v.agentFilter);
  const selected = shown.find((a) => a.agentId === v.selectedAgent) ?? shown[0];
  const taskList: Block = {
    t: "list", label: t("presentation.pages.chat_tasks"),
    items: shown.slice(0, MAX_ROWS).map((a): Item => ({ id: a.id, title: a.purpose, subtitle: `${a.providerName}${a.updated ? ` · ${a.updated}` : ""}`, status: badge(a), selected: a.agentId === selected?.agentId, select: { label: t("common.details"), action: "ui.agent.select", target: a.agentId }, ...(a.actions[0]?.primary === true ? { actions: [a.actions[0]] } : {}) })),
    empty: { title: t("presentation.pages.nothing_in_this_group"), text: t("presentation.pages.choose_another_group_above") },
  };
  const more: Block[] = shown.length > MAX_ROWS ? [{ t: "text", small: true, text: t("common.showing_of", { count: MAX_ROWS, total: shown.length }) }] : [];
  blocks.push({ t: "split", label: t("presentation.pages.chat_tasks"), primary: [taskList, ...more], detail: selected ? agentDetail(selected) : [] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ providers and browser

function providers(st: UiState, forms: Forms): Block[] {
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: t("presentation.pages.you_sign_in_yourself"), text: t("presentation.pages.codemcp_opens_the_provider_s_sign") }];
  const list = providerSummaries(st);
  blocks.push({
    t: "grid", label: t("presentation.pages.providers"), pagination: false,
    head: [t("presentation.copy.provider"), t("common.status"), t("presentation.pages.sign_in"), t("common.details")],
    rows: list.map((p): GridRow => {
      const row = st.providers?.find((r) => `provider.${r.id}` === p.id);
      const known = row !== undefined && row.status !== "not_connected";
      const mode = row?.privacyMode ? (modeWord(row.privacyMode) ?? plain(row.privacyMode, 40)) : undefined;
      const id = p.id.slice("provider.".length);
      const extra: Button[] = known && st.providers ? [
        { label: t("common.disconnect"), icon: "debug-disconnect", action: "provider.disconnect", target: id },
        { label: t("presentation.pages.forget_sign_in_data"), icon: "trash", action: "provider.forget", target: id, danger: true },
      ] : [];
      return {
        id: p.id, cells: [
          { text: p.title, strong: true },
          { text: p.status, tone: p.tone },
          { text: mode ?? t("common.not_set") },
          { text: p.detail ?? t("presentation.pages.you_sign_in_yourself") },
        ],
        actions: [...p.actions, ...extra],
      };
    }),
  });
  blocks.push({ t: "text", small: true, text: t("presentation.pages.unattended_use_is_blocked_by_the") });
  blocks.push({ t: "disclosure", summary: t("presentation.pages.what_do_these_buttons_do"), open: false, blocks: [{ t: "terms", items: loginExplainer() }] });
  const form = forms.get("settings.providers");
  if (form) blocks.push({ t: "form", form });
  return blocks;
}

function browser(st: UiState, forms: Forms): Block[] {
  const s = browserSummary(st);
  const b = st.browser;
  const blocks: Block[] = [{ t: "banner", tone: s.tone, icon: s.icon, title: `${s.title}: ${s.status}`, ...(s.detail ? { text: s.detail } : {}) }];
  blocks.push({ t: "text", text: t("presentation.pages.the_integrated_browser_the_editor_s") });
  if (b) {
    blocks.push({ t: "facts", items: [
      { k: t("presentation.pages.backend"), v: b.backend === "external" ? t("presentation.pages.installed_browser_you_chose_it") : t("presentation.pages.integrated_browser_default") },
      ...b.adapters.map((a) => ({ k: a.adapter === "integrated" ? t("common.integrated_browser") : t("common.installed_browser"), v: `${integrationStateWord(a.state)}${a.reason ? `: ${plain(a.reason, 120)}` : ""}` })),
      { k: t("presentation.pages.open_sessions"), v: String(b.sessions.length) },
    ] });
  }
  const acts: Button[] = [
    { label: t("presentation.pages.choose_backend"), icon: "settings-gear", action: "browser.chooseBackend", primary: true, group: "backend" },
    { label: t("presentation.pages.test"), icon: "beaker", action: "browser.test", group: "backend" },
    { label: t("presentation.pages.choose_installed_browser"), icon: "folder-opened", action: "browser.chooseInstalled", group: "installed" },
    { label: t("presentation.pages.rescan_installed_browsers"), icon: "refresh", action: "browser.rescan", group: "installed" },
    { label: t("presentation.pages.turn_installed_browsers_off"), icon: "circle-slash", action: "browser.disableInstalled", group: "installed" },
    ...(b && b.sessions.length > 0 ? [{ label: t("presentation.pages.close_all_sessions"), icon: "close-all", action: "browser.closeAll" as const, danger: true }] : []),
  ];
  blocks.push({ t: "buttons", label: t("presentation.pages.browser_actions"), items: acts });
  const form = forms.get("settings.browser");
  if (form) blocks.push({ t: "heading", text: t("presentation.pages.settings"), level: 2 }, { t: "form", form });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ diagnostics

const CHECK_TONE: Record<Health, Tone> = { connected: "ok", degraded: "warn", blocked: "error", inactive: "neutral", unsupported: "neutral", notConfigured: "neutral" };

const CHECK_ICON: Record<Health, string> = { connected: "pass", degraded: "warning", blocked: "error", inactive: "circle-outline", unsupported: "circle-slash", notConfigured: "gear" };

function diagnostics(st: UiState): Block[] {
  const checks = diagnosticsChecks(st);
  const bad = checks.filter((c) => c.health === "blocked" || c.health === "degraded");
  const blocks: Block[] = [];
  if (bad.length > 0) blocks.push({ t: "banner", tone: bad.some((c) => c.health === "blocked") ? "error" : "warn", icon: "warning", title: t("presentation.pages.to_look_at", { issues: bad.length }), text: bad.map((c) => c.name).join(", ") });
  blocks.push({ t: "table", label: t("presentation.pages.checks"), head: [t("presentation.managed_page.check"), t("common.state"), t("presentation.pages.detail")], rows: checks.map((c) => [c.name, { text: healthWord(c.health), tone: CHECK_TONE[c.health], icon: CHECK_ICON[c.health], strong: true }, plainFull(redactReport(c.detail))]) });
  const fb = fallbacks(checks);
  if (fb.length) blocks.push({ t: "heading", text: t("presentation.pages.expected_fallbacks"), level: 2 }, { t: "steps", label: t("presentation.pages.fallbacks"), items: fb });
  const i = st.info;
  if (i) {
    blocks.push({ t: "heading", text: t("common.gateway"), level: 2 }, { t: "facts", items: [
      { k: t("common.version"), v: t("ui.models.protocol", { version: i.version, protocolVersion: i.protocolVersion }) },
      { k: t("presentation.pages.local_mcp_http"), v: i.bindAddress === null ? t("presentation.pages.off_no_listening_socket") : t("presentation.pages.loopback_only", { value: plain(i.bindAddress, 40) }) },
      { k: t("presentation.pages.mcp_versions"), v: i.mcpVersions.join(", ") },
      { k: t("presentation.pages.transports"), v: i.transports.join(", ") },
      { k: t("presentation.pages.tools"), v: String(i.toolCount) },
      { k: t("presentation.pages.recent_requests"), v: t("presentation.pages.total_errors_not_ok", { total: i.metrics.total, errors: i.metrics.errors }) },
      { k: t("presentation.pages.uptime"), v: elapsed(i.uptimeMs) },
    ] });
  }
  blocks.push({ t: "buttons", label: t("presentation.pages.diagnostics_actions"), items: [
    { label: t("presentation.pages.copy_diagnostics"), icon: "copy", action: "diagnostics.copy", primary: true },
    { label: t("presentation.pages_core.refresh"), icon: "refresh", action: "data.refresh" },
    { label: t("common.open_settings"), icon: "gear", action: "settings.open" },
    { label: t("common.restart_gateway"), icon: "debug-restart", action: "gateway.restart", danger: true },
  ] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ about

function about(st: UiState): Block[] {
  const a = st.features.about;
  const version = a?.version ?? st.snapshot.componentVersion;
  const commit = a && a.commit !== "unknown" ? ` · ${a.commit}${a.dirty ? "+" : ""}` : "";
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: `CodeMCP ${version}${commit}`, text: t("presentation.pages.gives_mcp_clients_controlled_access_to") }];
  if (gatewayVersionMismatch(st)) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages.the_gateway_is_a_different_version"), text: t("presentation.pages.the_extension_and_the_gateway_must"), actions: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" }] });
  blocks.push({ t: "facts", items: aboutRows(st).map((r) => ({ k: r.k, v: plain(r.k === t("ui.models.repository") ? r.v : redactReport(r.v), 240) })) });
  blocks.push({ t: "buttons", label: t("presentation.pages.about_actions"), items: [
    { label: t("presentation.pages.copy_about_info"), icon: "copy", action: "about.copy", primary: true },
    { label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" },
    { label: t("common.open_settings"), icon: "gear", action: "settings.open" },
  ] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ tools and data

const tabs = (route: Route): Block => ({ t: "tabs", label: t("presentation.pages.tools_and_data"), items: MORE.map((m) => ({ label: titleOf(m.route), route: m.route, active: m.route === route })) });
const unavailable = (what: string, why: string | undefined): Block => ({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages.unavailable", { what }), text: why ? plain(redactReport(why), 200) : t("presentation.pages.the_host_has_not_answered_yet") });

function activity(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.activity")];
  blocks.push({ t: "heading", text: t("presentation.activity_page.tool_calls"), level: 2 });
  blocks.push(...traceExplorer(st));
  const pend = st.approvals.pending;
  blocks.push({ t: "heading", text: t("presentation.pages.approval_queue"), level: 2 });
  blocks.push({ t: "list", label: t("presentation.pages.approval_queue"), items: pend.map((p, i): Item => ({ id: `pending.${i}`, title: plain(p.tool, 60), subtitle: t("presentation.pages_core.value_waiting_waiting", { value: plain(p.principal, 40), waiting: elapsed(st.now - p.sinceUnixMs) }), status: { label: t("common.waiting_for_you"), tone: "warn", icon: "bell" } })), empty: { title: t("presentation.pages.nothing_waiting"), text: t("presentation.pages.what_asks_first_depends_on_the") } });
  blocks.push({ t: "heading", text: t("presentation.pages.recent_decisions_in_this_window"), level: 2 });
  blocks.push({ t: "table", label: t("presentation.pages.recent_approvals"), head: [t("presentation.activity_page.tool"), t("presentation.pages.decision"), t("common.caller"), t("common.time")], rows: st.approvals.history.slice(0, 30).map((h) => [plain(h.tool, 40), { text: h.result, icon: h.result === "allowOnce" || h.result === "allowSession" ? "pass" : h.result === "expired" ? "clock" : "circle-slash", tone: h.result === "allowOnce" || h.result === "allowSession" ? "ok" : "warn" }, plain(h.principal, 40), new Date(h.atUnixMs).toLocaleTimeString()]) });
  return blocks;
}

function reviews(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.reviews")];
  const w = st.work;
  if (!w) return [...blocks, unavailable(t("presentation.pages.reviews_and_experiments"), st.workError)];
  const items: Item[] = [];
  for (const r of w.reviews) {
    const blocking = (r.counts["P0"] ?? 0) + (r.counts["P1"] ?? 0) > 0;
    items.push({ id: `review.${r.id}`, title: t("presentation.pages.review_review", { review: plain(r.id, 30) }), subtitle: plain(r.description, 120), status: { label: blocking ? t("presentation.pages.has_blocking_findings") : t("presentation.pages.no_blocking_findings"), tone: blocking ? "error" : "ok", icon: blocking ? "error" : "pass" }, meta: [r.mode === "static-only" ? t("presentation.pages.static_checks_only_no_model_reviewed") : t("presentation.pages.reviewer_agents_started_collected_failed", { started: r.reviewers.started, collected: r.reviewers.collected, failed: r.reviewers.failed }), ["P0", "P1", "P2", "P3"].map((s) => `${s}: ${r.counts[s] ?? 0}`).join("  ")] });
  }
  for (const e of w.experiments) {
    items.push({ id: `experiment.${e.id}`, title: `${plain(e.name, 40)} (${plain(e.id, 20)})`, subtitle: e.metric.direction === "min" ? t("presentation.pages.lower_is_better", { value: plain(e.metric.name, 40) }) : t("presentation.pages.higher_is_better", { value: plain(e.metric.name, 40) }), status: { label: t("presentation.pages.experiment"), tone: "neutral", icon: "beaker" }, meta: e.labels.map((l) => (l.median !== null ? t("presentation.pages.measured_median", { value: plain(l.label, 30), state: l.state, measured: l.measured, expected: l.expected, median: Number(l.median.toPrecision(4)) }) : t("presentation.pages.measured", { value: plain(l.label, 30), state: l.state, measured: l.measured, expected: l.expected }))) });
  }
  blocks.push({ t: "list", label: t("presentation.pages.reviews_and_experiments"), items, empty: { title: t("presentation.pages.no_reviews_or_experiments"), text: t("presentation.pages.mcp_clients_start_them_they_are") } });
  return blocks;
}

const EVIDENCE: Record<string, Badge> = {
  verified: { label: t("presentation.pages.verified_edit"), tone: "ok", icon: "verified" },
  observed: { label: t("presentation.pages.not_confirmed"), tone: "warn", icon: "question" },
};

function changes(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.changes")];
  const c = st.changes;
  if (!c) return [...blocks, unavailable(t("presentation.activity_page.changes"), st.changesError)];
  blocks.push({ t: "text", small: true, text: t("presentation.pages.edits_codemcp_applied_for_a_caller") });
  blocks.push({ t: "facts", items: [
    { k: t("presentation.pages.recorded_edits"), v: String(c.records) },
    { k: t("presentation.pages.files_tracked_line_by_line"), v: String(c.trackedFiles) },
    { k: t("presentation.pages.lines_tracked"), v: String(c.trackedLines) },
  ] });
  blocks.push({ t: "heading", text: t("presentation.pages.recent_edits"), level: 2 });
  const recent: GridRow[] = c.recent.slice(0, MAX_ROWS).map((r) => {
    const who = r.agentId !== undefined ? t("presentation.pages.managed_agent", { value: plain(r.caller, 40), agent: plain(r.agentId, 30) }) : plain(r.caller, 40);
    const evidence = r.state === "partial"
      ? { label: t("presentation.pages.partly_applied"), tone: "error" as const, icon: "error" }
      : (EVIDENCE[r.evidence] ?? EVIDENCE["observed"]!);
    const paths = r.files.slice(0, 8).map((f) =>
      `${plain(f.path, 120)} (+${f.added} −${f.removed})${f.dirty === true ? ` · ${t("presentation.pages.unsaved_in_the_editor")}` : ""}${f.tracked ? "" : ` · ${t("presentation.pages.lines_not_tracked")}`}`,
    ).join(" · ");
    return {
      id: `change.${r.id}`,
      cells: [
        { text: t("presentation.pages.value_detail_file_s", { value: plain(r.tool, 40), detail: r.files.length + (r.filesOmitted ?? 0) }), strong: true },
        { text: who },
        { text: ago(st.now - r.at) },
        { text: evidence.label, icon: evidence.icon, tone: evidence.tone },
        { text: paths },
      ],
      actions: r.files.slice(0, 3).filter((f) => f.kind === "modify" || f.kind === "create")
        .map((f): Button => ({ label: t("presentation.pages.show_diff"), icon: "diff", action: "change.diff", target: `${f.root}:${f.path}` })),
    };
  });
  blocks.push({ t: "grid", label: t("presentation.pages.recent_edits"),
    head: [t("presentation.activity_page.tool"), t("common.caller"), t("common.time"), t("common.status"), t("presentation.activity_page.changed_files")],
    rows: recent, compact: true, nowrap: true,
    empty: { title: t("presentation.pages.no_recorded_edits"), text: t("presentation.pages.nothing_has_been_edited_through_codemcp") },
  });
  blocks.push({ t: "heading", text: t("presentation.pages.commit_drafts"), level: 2 });
  blocks.push({
    t: "grid", label: t("presentation.pages.commit_drafts"), pagination: false, compact: true,
    head: [t("presentation.pages.commit_drafts"), t("common.caller"), t("presentation.pages.expires_in"), t("common.status"), t("common.details")],
    rows: c.drafts.map((d): GridRow => ({
      id: `draft.${d.id}`,
      cells: [
        { text: t("presentation.pages.draft_draft", { draft: plain(d.id, 40) }), strong: true },
        { text: d.agent ? t("presentation.pages.managed_agent", { value: plain(d.caller, 40), agent: plain(d.agent.agentId, 30) }) : plain(d.caller, 40) },
        { text: elapsed(d.expiresInMs) },
        { text: t("presentation.pages.of_file_s_selected", { selectedFiles: d.selectedFiles, files: d.files }), tone: d.selectedFiles > 0 ? "ok" : "neutral" },
        { text: t("presentation.pages.hunks_own_another_caller_s_to", { own: d.own, other: d.other, review: d.review, unattributed: d.unattributed }) },
      ],
    })),
    empty: { title: t("presentation.pages.no_drafts"), text: t("presentation.pages.a_caller_makes_a_draft_to") },
  });
  return blocks;
}

const CAP_TONE: Record<string, Tone> = { available: "ok", degraded: "warn", unavailable: "error", disabled: "neutral" };
/** Shared capability table: source, state and explanation are visible without opening a card. */
function capabilities(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.capabilities")];
  const rows: GridRow[] = [];
  const add = (group: string, id: string, label: string,
    state: "available" | "degraded" | "unavailable" | "disabled",
    source: string, reason?: string): void => {
    rows.push({ id: `cap.${id}`, cells: [
      { text: group }, { text: label, strong: true },
      { text: state === "available" ? t("common.available") : state === "degraded" ? t("presentation.pages.degraded") : state === "disabled" ? t("common.off") : t("common.unavailable"), tone: CAP_TONE[state]! },
      { text: source }, { text: reason ? plain(redactReport(reason), 240) : "" },
    ] });
  };
  const i = st.info;
  if (i) {
    add(t("presentation.connections_page.connections"), "conn.local", t("presentation.pages.local_mcp_http"), i.bindAddress === null ? "disabled" : "available",
      t("presentation.pages.gateway"), i.bindAddress === null ? t("presentation.pages.off_no_listening_socket_2") : t("presentation.pages.loopback_only_2"));
    i.transports.forEach((item) => add(t("presentation.connections_page.connections"), `conn.${item}`, plain(item, 40), "available", t("presentation.pages.gateway")));
    add(t("presentation.pages.tools"), "tools.count", t("presentation.pages.mcp_tools", { toolCount: i.toolCount }), "available", t("presentation.pages.gateway"), t("presentation.pages.each_call_is_checked_against_the"));
  }
  const oa = st.oauth;
  if (oa) add(t("presentation.pages.authentication"), "auth.oauth", t("presentation.pages.oauth_for_mcp_clients"),
    oa.enabled ? (oa.state === "ready" ? "available" : "degraded") : "disabled",
    t("presentation.pages.gateway"), oa.enabled ? undefined : t("presentation.pages.off"));
  const cap = st.capabilities;
  if (cap) for (const r of cap.rows) add(t("presentation.pages.capabilities"), r.id, plain(r.label, 80), r.state,
    r.source === "native-module" ? t("presentation.pages.native_module") : r.source === "editor" ? t("presentation.pages.editor") : t("presentation.pages.workspace_host"), r.reason);
  const m = st.managed;
  if (m) add(t("presentation.managed_page.agents"), "agents.managed", t("common.managed_agents"),
    m.enabled ? (m.ready ? "available" : "degraded") : "disabled", t("presentation.pages.gateway"),
    m.enabled ? (m.ready ? undefined : t("presentation.pages.not_ready_see_the_managed_agents")) : t("presentation.pages.off"));
  const o = operationsView(st);
  if (o.state === "ready") add(t("common.operations"), "ops.registry", t("presentation.pages.operations_registry"),
    "available", t("presentation.pages.gateway"), t("common.running_running", { running: o.running }));

  blocks.push({ t: "text", small: true,
    text: t("presentation.pages.listed_capabilities_do_not_grant_access") });
  blocks.push({ t: "grid", label: t("presentation.pages.capabilities"), pagination: false,
    head: [t("presentation.pages.group"), t("common.capability"), t("common.status"), t("presentation.pages.source"), t("common.details")], rows,
    empty: { title: t("presentation.pages.nothing_to_show"), text: t("presentation.activity_page.the_gateway_has_not_answered_yet") } });
  if (st.capabilitiesError) blocks.push(unavailable(t("presentation.pages.capabilities"), st.capabilitiesError));
  blocks.push({ t: "disclosure", summary: t("presentation.pages.help_for_models"), open: false, blocks: [
    { t: "text", small: true, text: t("presentation.pages.tool_descriptions_are_short_longer_guides") },
    { t: "buttons", label: t("presentation.pages.help"), items: [{ label: t("presentation.pages.open_a_help_guide"), icon: "book", action: "help.openGuide" }] },
  ] });
  if (cap?.parseCache) {
    const p = cap.parseCache;
    blocks.push({ t: "disclosure", summary: t("presentation.pages.syntax_parse_cache_diagnostics"), blocks: [{ t: "facts", items: [
      { k: t("presentation.pages.requests_answered_from_the_cache"), v: String(p.hits) }, { k: t("presentation.pages.parses"), v: t("presentation.pages.incremental", { parses: p.parses, incremental: p.incremental }) }, { k: t("presentation.pages.entries"), v: String(p.entries) }, { k: t("presentation.pages.estimated_memory"), v: t("common.value_kib", { value: Math.round(p.retainedBytes / 1024) }) }, { k: t("presentation.pages.evictions"), v: String(p.evictions) },
    ] }] });
  }
  return blocks;
}

function skills(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.skills")];
  if (!st.skills) return [...blocks, unavailable(t("presentation.pages.skills"), st.skillsError)];
  blocks.push({ t: "grid", label: t("presentation.pages.skills"), pagination: false,
    head: [t("presentation.pages.skill"), t("presentation.activity_page.scope"), t("presentation.pages.description"), t("presentation.pages.visibility"), t("presentation.pages.invocation"), t("common.details"), t("common.status")],
    hideByDefault: { col: 6, values: [t("presentation.pages.problem")] },
    rows: [...st.skills.list.map((s): GridRow => ({
      id: `skill.${s.scope}.${s.name}`,
      cells: [
        { text: plain(s.name, 80), strong: true },
        { text: plain(s.scope, 50) },
        { text: plain(s.description, 220) },
        { text: s.userInvocable ? t("common.available") : t("presentation.pages.hidden_from_the_menu") },
        { text: s.disableModelInvocation ? t("presentation.pages.manual_only") : t("common.available") },
        { text: s.shadows.length ? t("ui.manage.hides_hides", { hides: s.shadows.map((x) => plain(x, 30)).join(", ") }) : "" },
        { text: t("presentation.pages.loaded") },
      ],
    })), ...st.skills.problems.map((p, i): GridRow => ({
      id: `skill.bad.${i}`,
      cells: [
        { text: plain(p.location.split(/[\\/]/).pop() ?? p.location, 80), strong: true },
        { text: p.location.startsWith("~/") ? "personal" : "project" },
        { text: plain(redactReport(p.reason), 220) },
        { text: "" },
        { text: "" },
        { text: "" },
        { text: t("presentation.pages.problem"), tone: "warn", icon: "warning" },
      ],
    }))],
    empty: { title: t("presentation.pages.no_skills_found"), text: t("presentation.pages.codemcp_looks_in_github_skills_claude") },
  });
  return blocks;
}

function memory(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.memory")];
  if (!st.memory) return [...blocks, unavailable(t("presentation.pages.memory"), st.memoryError ?? t("presentation.pages.memory_needs_the_native_module")), { t: "buttons", label: t("presentation.pages.memory_actions"), items: [{ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" }] }];
  blocks.push({ t: "text", small: true, text: t("presentation.pages.memory_is_private_to_this_workspace") });
  blocks.push({ t: "buttons", label: t("presentation.pages.memory_actions"), items: [{ label: t("presentation.pages.manage_memory"), icon: "edit", action: "memory.manage", primary: true }] });
  blocks.push({ t: "list", label: t("presentation.pages.memories"), items: st.memory.slice(0, MAX_ROWS).map((m): Item => ({ id: `memory.${m.id}`, title: truncate(plain(m.text, 200), 120), subtitle: `${plain(m.kind, 30)} · ${ago(st.now - m.createdAtUnixMs)}`, status: m.verified ? { label: t("presentation.pages.verified_by_you"), tone: "ok", icon: "verified" } : { label: t("presentation.pages.unverified_claim_from", { value: plain(m.source, 30) }), tone: "warn", icon: "question" } })), empty: { title: t("presentation.pages.no_memories"), text: t("presentation.pages.nothing_is_remembered_for_this_workspace") } });
  return blocks;
}

/** `eph` is what a page may show that never lives in the shared state (the Telegram pairing code): given only while that page is on screen. */
export function pageOf(route: Route, st: UiState, v: ViewState, forms: Forms = new Map(), eph: TelegramEphemeral = {}): Page {
  const blocks: Block[] = (() => {
    switch (route) {
      case "overview": return overview(st);
      case "operations": return operationsPage(st, v);
      case "permissions": return permissionsPage(st);
      case "agents": return agents(st, v);
      case "managed": return managedBlocks(st, forms);
      case "backends": return backendsBlocks(st);
      case "providers": return providers(st, forms);
      case "browser": return browser(st, forms);
      case "telegram": return telegramBlocks(st, v.telegramTab, forms, eph, v.telegramActivityType);
      case "connections": return connectionsBlocks(st, v.connTab, forms);
      case "authentication": return authenticationBlocks(st, v.authTab);
      case "settings": return settingsBlocks(v.settingsQuery, forms);
      case "runtimes": return runtimesBlocks(st, forms);
      case "diagnostics": return diagnostics(st);
      case "about": return about(st);
      case "tools.activity": return activity(st);
      case "tools.reviews": return reviews(st);
      case "tools.changes": return changes(st);
      case "tools.capabilities": return capabilities(st);
      case "tools.skills": return skills(st);
      case "tools.memory": return memory(st);
      case "managed.detail": return managedDetailPage(st, v.selectedManaged).blocks;
      case "tools.call": return traceCallPage(st).blocks;
    }
  })();
  const title = route === "managed.detail" ? managedDetailPage(st, v.selectedManaged).title : route === "tools.call" ? traceCallPage(st).title : titleOf(route);
  return { route, title, blocks };
}

/** The shell of a details tab: the page alone. */
export const detailShell = (): Shell => ({ headline: "", tone: "neutral", chips: [], nav: [], detail: true });

/** Which remote facts a page needs: the host fetches only these while it is shown. */
export function topicsFor(route: Route, v?: Pick<ViewState, "telegramTab">): Topic[] {
  switch (route) {
    case "overview": return ["agents", "providers", "info", "operations", "policy", "approvals"];
    case "operations": return ["operations", "approvals", "logs"];
    case "permissions": return ["policy"];
    case "agents": return ["agents", "providers"];
    case "managed": return ["managed"];
    case "backends": return ["managed", "endpoints"];
    case "managed.detail": return ["managed", "managedDetail"];
    case "tools.call": return ["trace", "changes", "logs"];
    case "providers": return ["providers"];
    case "browser": return ["providers"];
    case "telegram": return telegramTopics(v?.telegramTab ?? "overview");
    case "connections": return ["info"];
    case "authentication": return ["info", "oauth", "oauthGrants", "oauthClients"];
    case "settings": return [];
    case "runtimes": return ["runtimes"];
    case "diagnostics": return ["info", "providers"];
    case "about": return ["info"];
    case "tools.activity": return ["trace", "changes", "logs"];
    case "tools.reviews": return ["work"];
    case "tools.changes": return ["changes"];
    case "tools.capabilities": return ["capabilities", "info", "oauth", "operations"];
    case "tools.skills": return ["skills"];
    case "tools.memory": return ["memory"];
  }
}

export type { Health };