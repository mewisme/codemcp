// What the Control Center shows, as plain data: blocks of sanitized text and allowlisted buttons. Built from the same
// summaries as the sidebar. Only the facts of the page being shown are included (the host fetches nothing else), and no token,
// key, cookie, URL query or local path is ever put in a block.
import { aboutRows, diagnosticsChecks, elapsed, fallbacks, gatewayVersionMismatch, healthWord, redactReport, type Health, type UiState } from "../models.js";
import { tr } from "../../i18n.js";
import type { Button, Route } from "./actions.js";
import { devOnlySuffix, loginExplainer, manualChatNote, manualChatSteps, modeWord, vocabulary, plain, plainFull, ago, truncate } from "./copy.js";
import type { Badge, Block, Forms, Item, NavGroup, Page, Shell, Tone } from "./blocks.js";
import { operationsPage, permissionsPage } from "./pages-core.js";
import { managedBlocks } from "./managed-page.js";
import { traceExplorer } from "./activity-page.js";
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
    case "overview": return tr("Overview");
    case "operations": return tr("Operations");
    case "permissions": return tr("Permissions");
    case "connections": return tr("Connections");
    case "authentication": return tr("Authentication");
    case "settings": return tr("Settings");
    case "runtimes": return tr("Runtimes & Assets");
    case "agents": return tr("Chat Tasks");
    case "managed": return tr("Managed Agents");
    case "providers": return tr("Providers");
    case "browser": return tr("Browser");
    case "telegram": return tr("Telegram");
    case "diagnostics": return tr("Diagnostics");
    case "about": return tr("About");
    case "tools.activity": return tr("Activity & Approvals");
    case "tools.reviews": return tr("Reviews & Experiments");
    case "tools.changes": return tr("Changes");
    case "tools.capabilities": return tr("Capabilities");
    case "tools.skills": return tr("Skills");
    case "tools.memory": return tr("Memory");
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
  if (o.state === "unavailable") return { status: tr("Unavailable"), tone: "neutral", icon: "warning" };
  if (o.state === "loading") return { status: tr("Checking…"), tone: "neutral", icon: "sync" };
  if (o.unknown > 0) return { status: o.unknown === 1 ? tr("1 unknown outcome") : tr("{0} unknown outcomes", o.unknown), tone: "error", icon: "question" };
  return o.running > 0 ? { status: tr("{0} running", o.running), tone: o.blocking > 0 ? "warn" : "neutral", icon: "sync" } : { status: tr("Nothing running"), tone: "ok", icon: "pass" };
}

/** One line for the Runtimes & Assets card: only what the workspace host reported. */
function runtimesStatus(st: UiState): string {
  const f = st.runtimes;
  if (!f) return tr("Open it to check");
  const ready = f.runtimes.filter((r) => r.state === "ready").length;
  return tr("{0} of {1} runtimes ready", ready, f.runtimes.length);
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
  const item = (to: Route, icon: string, badge?: number, badgeLabel?: string): NavGroup["items"][number] => ({ route: to, label: to === "tools.activity" ? tr("Tools & Data") : titleOf(to), icon, active: to === route || (to === "tools.activity" && isTools(route)), ...(badge ? { badge, ...(badgeLabel ? { badgeLabel } : {}) } : {}) });
  return {
    headline: r.headline,
    tone: r.tone,
    chips: [
      { label: tr("Workspace"), status: w.status, tone: w.tone, icon: w.icon, route: "overview" },
      { label: tr("Gateway"), status: g.status, tone: g.tone, icon: g.icon, route: g.health === "connected" ? "connections" : "diagnostics" },
      { label: tr("Mode"), status: modeWords(pv), tone: pv.state === "ready" && pv.fullControl ? "warn" : "neutral", icon: pv.state === "ready" && pv.fullControl ? "warning" : "shield", route: "permissions" },
      { label: tr("Operations"), status: ops.status, tone: ops.tone, icon: ops.icon, route: "operations" },
      { label: tr("Providers"), status: providers.every((x) => x.health === "connected") ? tr("Connected") : p.status, tone: p.tone, icon: p.icon, route: "providers" },
    ],
    nav: [
      { label: tr("Core"), items: [item("overview", "home"), item("operations", "pulse", waiting, waiting === 1 ? tr("1 approval waiting") : tr("{0} approvals waiting", waiting)), item("permissions", "shield"), item("connections", "plug"), item("authentication", "key", oauthView(st).pending, oauthView(st).pending === 1 ? tr("1 OAuth connection awaiting approval") : tr("{0} OAuth connections awaiting approval", oauthView(st).pending))] },
      { label: tr("Integrations"), items: [item("agents", "comment-discussion", needs, needs === 1 ? tr("1 needs you") : tr("{0} need you", needs)), item("managed", "robot"), item("providers", "account"), item("browser", "browser"), item("telegram", "comment", st.telegram?.counts.pending, (st.telegram?.counts.pending ?? 0) === 1 ? tr("1 pairing request awaiting review") : tr("{0} pairing requests awaiting review", st.telegram?.counts.pending ?? 0))] },
      { label: tr("Advanced"), items: [item("settings", "settings-gear"), item("runtimes", "server-process"), item("tools.activity", "tools"), item("diagnostics", "debug-alt"), item("about", "info")] },
    ],
  };
}

// ------------------------------------------------------------------------------------------------ overview

function overview(st: UiState): Block[] {
  const r = readiness(st);
  const w = workspaceSummary(st.snapshot);
  const g = gatewaySummary(st.snapshot);
  const blocks: Block[] = [{ t: "banner", tone: r.tone, icon: r.tone === "ok" ? "pass-filled" : r.tone === "error" ? "error" : "info", title: r.headline, text: r.detail }];
  const pv = policyView(st);
  const ops = operationsView(st);
  const waiting = approvalsWaiting(st);
  const conn = connectionSummaries(st.snapshot);
  const connected = conn.filter((c) => c.health === "connected").length;
  blocks.push({ t: "metrics", label: tr("At a glance"), items: [
    { label: tr("Active workspace"), value: `${w.title}: ${w.status}`, icon: w.icon, tone: w.tone },
    { label: tr("Gateway"), value: g.status, icon: g.icon, tone: g.tone },
    { label: tr("Permission mode"), value: pv.state === "ready" ? pv.label : pv.state === "loading" ? tr("Checking…") : tr("Unknown (the gateway has not said)"), icon: "shield" },
    { label: tr("Operations"), value: ops.state === "ready" ? tr("{0} running", ops.running) : ops.state === "loading" ? tr("Checking…") : tr("Unknown (the gateway has not said)"), icon: "pulse", tone: ops.state === "ready" && ops.blocking > 0 ? "warn" : "neutral" },
    { label: tr("Approvals waiting"), value: String(waiting), icon: "bell", tone: waiting > 0 ? "warn" : "neutral" },
    { label: tr("Connections"), value: `${connected} / ${conn.length}`, icon: "plug" },
  ] });
  const next = nextAction(st);
  if (next && !r.attention.some((s) => s.actions.some((a) => a.action === next.action && a.route === next.route && a.target === next.target))) {
    blocks.push({ t: "heading", text: tr("Next step"), level: 2 });
    blocks.push({ t: "buttons", label: tr("Next step"), items: [{ ...next, primary: true }] });
  }
  const choose: Button = { label: tr("Choose workspace…"), icon: "list-selection", action: "workspace.pick" };
  const wsListed = r.attention.some((a) => a.id === "workspace");
  if (r.attention.length) blocks.push({ t: "heading", text: tr("Needs your attention"), level: 2 }, { t: "list", label: tr("Needs your attention"), items: r.attention.map((a) => itemOf(a, a.id === "workspace" ? { actions: [...a.actions, choose] } : {})) });
  if (!wsListed) blocks.push({ t: "heading", text: tr("This workspace"), level: 2 }, { t: "list", label: tr("Workspace"), items: [itemOf(w, { actions: [...w.actions, choose] })] });
  const others = st.snapshot.coordination.windows.filter((x) => x.windowId !== st.snapshot.coordination.youId);
  if (others.length) blocks.push({ t: "facts", items: others.map((o) => ({ k: plain(o.label, 40), v: `${o.isHolder ? tr("Active") : tr("Not active")} · ${plain(o.environment, 30)}${o.hostConnected ? "" : ` · ${tr("workspace host disconnected")}`}` })) });
  const agents = st.agents ? agentSummaries(st.agents, st.now) : undefined;
  const needs = agents?.filter((a) => a.group === "needs").length ?? 0;
  const providers = providerSummaries(st);
  const browser = browserSummary(st);
  const issues = diagnosticsChecks(st).filter((c) => c.health === "blocked" || c.health === "degraded").length;
  const opsStatus = operationsStatus(st);
  blocks.push({ t: "heading", text: tr("Core"), level: 2 });
  blocks.push({ t: "cards", label: tr("Core"), items: [
    { title: tr("Operations"), route: "operations", icon: "pulse", status: opsStatus.status, tone: opsStatus.tone, text: tr("What MCP clients are running, and how to stop it.") },
    { title: tr("Permissions"), route: "permissions", icon: "shield", status: modeWords(pv), tone: pv.state === "ready" && pv.fullControl ? "warn" : "neutral", text: tr("What may run without asking you first.") },
    { title: tr("Connections"), route: "connections", icon: "plug", status: conn.map((c) => `${c.title.replace(devOnlySuffix(), "")}: ${c.status}`).slice(0, 2).join(" · "), tone: conn.some((c) => c.tone === "error") ? "error" : "neutral", text: tr("Local MCP, OpenAI Secure Tunnel and Cloudflare tunnels: how MCP clients reach CodeMCP.") },
  ] });
  blocks.push({ t: "heading", text: tr("Integrations"), level: 2 });
  blocks.push({ t: "cards", label: tr("Integrations"), items: [
    { title: tr("Chat Tasks"), route: "agents", icon: "comment-discussion", status: !agents ? tr("Not loaded yet") : agents.length === 0 ? tr("No chat tasks yet") : needs > 0 ? (needs === 1 ? tr("1 needs you") : tr("{0} need you", needs)) : tr("Nothing waiting for you"), tone: needs > 0 ? "warn" : "neutral", text: tr("Workflows your MCP clients start. You send each prompt yourself.") },
    { title: tr("Providers"), route: "providers", icon: "account", status: new Set(providers.map((p) => p.status)).size === 1 ? `${providers.map((p) => p.title).join(tr(" and "))}: ${providers[0]!.status}` : providers.map((p) => `${p.title}: ${p.status}`).join(" · "), tone: providers.some((p) => p.tone === "error") ? "error" : providers.some((p) => p.tone === "warn") ? "warn" : "neutral", text: tr("Sign in to ChatGPT Web or Claude Chat.") },
    { title: tr("Browser"), route: "browser", icon: "browser", status: `${browser.title}: ${browser.status}`, tone: browser.tone, text: tr("Integrated Browser by default; an installed browser only if you turn it on.") },
  ] });
  blocks.push({ t: "heading", text: tr("Advanced"), level: 2 });
  blocks.push({ t: "cards", label: tr("Advanced"), items: [
    { title: tr("Tools & Data"), route: "tools.activity", icon: "tools", status: tr("Activity, reviews, skills, memory"), tone: "neutral", text: tr("Everything that used to have its own list in the sidebar.") },
    { title: tr("Runtimes & Assets"), route: "runtimes", icon: "server-process", status: runtimesStatus(st), tone: st.runtimes?.runtimes.every((r) => r.state === "ready") === true ? "ok" : "neutral", text: tr("What eval runs on, the programs CodeMCP downloaded and the running kernels.") },
    { title: tr("Diagnostics"), route: "diagnostics", icon: "debug-alt", status: issues === 0 ? tr("No problems found") : tr("{0} to look at", issues), tone: issues === 0 ? "ok" : "warn", text: tr("Versions, protocol, native module and recent requests.") },
  ] });
  blocks.push({ t: "disclosure", summary: tr("Words used in CodeMCP"), open: false, blocks: [{ t: "terms", items: vocabulary() }] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ agents

const FILTERS: (AgentGroup | "all")[] = ["all", "needs", "active", "blocked", "finished"];
const filterLabel = (f: AgentGroup | "all"): string => (f === "all" ? tr("All") : groupLabel(f));

function agentDetail(a: AgentSummary): Block[] {
  const b: Block[] = [{ t: "heading", text: a.purpose, level: 3 }];
  b.push({ t: "banner", tone: a.tone, icon: a.icon, title: a.status, ...(a.detail ? { text: a.detail } : {}) });
  b.push({ t: "facts", items: [
    { k: tr("Provider"), v: a.providerName },
    { k: tr("Chat mode"), v: a.mode ?? tr("No chat opened yet") },
    { k: tr("Attempt"), v: String(a.attempt) },
    ...(a.updated ? [{ k: tr("Updated"), v: a.updated }] : []),
    { k: tr("Task id"), v: plain(a.agentId, 40) },
    ...(a.parentId ? [{ k: tr("Subtask of"), v: plain(a.parentId, 40) }] : []),
    { k: tr("Reply"), v: a.hasResult ? tr("Stored as untrusted text (it cannot run tools, edit files or commit)") : tr("None yet") },
  ] });
  if (a.actions.length || a.hasResult) b.push({ t: "buttons", label: tr("Task actions"), items: [...a.actions.filter((x) => x.action !== undefined && x.action !== "ui.agent.select"), ...(a.hasResult ? [{ label: tr("View reply"), icon: "eye", action: "agent.viewResult" as const, target: a.agentId }] : [])] });
  b.push({ t: "steps", label: tr("How a chat task works"), items: manualChatSteps() });
  return b;
}

function agents(st: UiState, v: ViewState): Block[] {
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: tr("You send the messages"), text: manualChatNote() }];
  if (!st.agents) {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("Chat tasks are unavailable"), text: st.agentsError ? plain(redactReport(st.agentsError), 200) : tr("The workspace host has not answered yet."), actions: [{ label: tr("Open diagnostics"), icon: "pulse", route: "diagnostics" }] });
    return blocks;
  }
  const all = agentSummaries(st.agents, st.now);
  if (all.length === 0) {
    blocks.push({ t: "list", label: tr("Chat tasks"), items: [], empty: { title: tr("No chat tasks yet"), text: tr("When an MCP client starts a chat task it appears here and waits for you. Nothing is sent to ChatGPT or Claude unless you send it yourself."), actions: [{ label: tr("Set up a provider"), icon: "account", route: "providers" }] } });
    return blocks;
  }
  const count = (f: AgentGroup | "all"): number => (f === "all" ? all.length : all.filter((a) => a.group === f).length);
  blocks.push({ t: "filters", label: tr("Show"), items: FILTERS.map((f) => ({ label: filterLabel(f), count: count(f), action: "ui.agent.filter" as const, target: f, active: v.agentFilter === f })) });
  const shown = all.filter((a) => v.agentFilter === "all" || a.group === v.agentFilter);
  const selected = shown.find((a) => a.agentId === v.selectedAgent) ?? shown[0];
  const taskList: Block = {
    t: "list", label: tr("Chat tasks"),
    items: shown.slice(0, MAX_ROWS).map((a): Item => ({ id: a.id, title: a.purpose, subtitle: `${a.providerName}${a.updated ? ` · ${a.updated}` : ""}`, status: badge(a), selected: a.agentId === selected?.agentId, select: { label: tr("Details"), action: "ui.agent.select", target: a.agentId }, ...(a.actions[0]?.primary === true ? { actions: [a.actions[0]] } : {}) })),
    empty: { title: tr("Nothing in this group"), text: tr("Choose another group above.") },
  };
  const more: Block[] = shown.length > MAX_ROWS ? [{ t: "text", small: true, text: tr("Showing {0} of {1}.", MAX_ROWS, shown.length) }] : [];
  blocks.push({ t: "split", label: tr("Chat tasks"), primary: [taskList, ...more], detail: selected ? agentDetail(selected) : [] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ providers and browser

function providers(st: UiState, forms: Forms): Block[] {
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: tr("You sign in yourself"), text: tr("CodeMCP opens the provider's sign-in page; you log in, including any code or passkey. It never reads cookies, passwords or page text. Until a check succeeds the state stays not verified.") }];
  const list = providerSummaries(st);
  blocks.push({
    t: "list", label: tr("Providers"), layout: "tiles",
    items: list.map((p): Item => {
      const row = st.providers?.find((r) => `provider.${r.id}` === p.id);
      const known = row !== undefined && row.status !== "not_connected";
      const mode = row?.privacyMode ? (modeWord(row.privacyMode) ?? plain(row.privacyMode, 40)) : undefined;
      const id = p.id.slice("provider.".length);
      const extra: Button[] = known && st.providers ? [{ label: tr("Disconnect"), icon: "debug-disconnect", action: "provider.disconnect", target: id }, { label: tr("Forget sign-in data…"), icon: "trash", action: "provider.forget", target: id, danger: true }] : [];
      return itemOf(p, { meta: [...(row ? [tr("Chats open in {0}", mode ?? tr("a private chat")), tr("Unattended use is blocked by the provider's terms; you send each prompt")] : [])], actions: [...p.actions, ...extra] });
    }),
  });
  blocks.push({ t: "disclosure", summary: tr("What do these buttons do?"), open: true, blocks: [{ t: "terms", items: loginExplainer() }] });
  const form = forms.get("settings.providers");
  if (form) blocks.push({ t: "form", form });
  return blocks;
}

function browser(st: UiState, forms: Forms): Block[] {
  const s = browserSummary(st);
  const b = st.browser;
  const blocks: Block[] = [{ t: "banner", tone: s.tone, icon: s.icon, title: `${s.title}: ${s.status}`, ...(s.detail ? { text: s.detail } : {}) }];
  blocks.push({ t: "text", text: tr("The Integrated Browser (the editor's own browser tab) is the default. An installed Chrome, Edge or other Chromium browser is used only after you turn it on, choose it and it passes a connection test. It is never a fallback: if the chosen one cannot be used, browser tools say so.") });
  if (b) {
    blocks.push({ t: "facts", items: [
      { k: tr("Backend"), v: b.backend === "external" ? tr("Installed browser (you chose it)") : tr("Integrated Browser (default)") },
      ...b.adapters.map((a) => ({ k: a.adapter === "integrated" ? tr("Integrated Browser") : tr("Installed browser"), v: `${a.state.replace(/_/g, " ")}${a.reason ? `: ${plain(a.reason, 120)}` : ""}` })),
      { k: tr("Open sessions"), v: String(b.sessions.length) },
    ] });
  }
  const acts: Button[] = [
    { label: tr("Choose backend…"), icon: "settings-gear", action: "browser.chooseBackend", primary: true },
    { label: tr("Test"), icon: "beaker", action: "browser.test" },
    { label: tr("Choose installed browser…"), icon: "folder-opened", action: "browser.chooseInstalled" },
    { label: tr("Rescan installed browsers"), icon: "refresh", action: "browser.rescan" },
    { label: tr("Turn installed browsers off"), icon: "circle-slash", action: "browser.disableInstalled" },
    ...(b && b.sessions.length > 0 ? [{ label: tr("Close all sessions…"), icon: "close-all", action: "browser.closeAll" as const, danger: true }] : []),
  ];
  blocks.push({ t: "buttons", label: tr("Browser actions"), items: acts.filter((b, i) => i < 2 || b.action === "browser.closeAll") });
  blocks.push({ t: "disclosure", summary: tr("Advanced"), blocks: [{ t: "buttons", label: tr("Browser actions"), items: acts.slice(2).filter((b) => b.action !== "browser.closeAll") }] });
  const form = forms.get("settings.browser");
  if (form) blocks.push({ t: "heading", text: tr("Settings"), level: 2 }, { t: "form", form });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ diagnostics

const CHECK_TONE: Record<Health, Tone> = { connected: "ok", degraded: "warn", blocked: "error", inactive: "neutral", unsupported: "neutral", notConfigured: "neutral" };

const CHECK_ICON: Record<Health, string> = { connected: "pass", degraded: "warning", blocked: "error", inactive: "circle-outline", unsupported: "circle-slash", notConfigured: "gear" };

function diagnostics(st: UiState): Block[] {
  const checks = diagnosticsChecks(st);
  const bad = checks.filter((c) => c.health === "blocked" || c.health === "degraded");
  const blocks: Block[] = [{ t: "banner", tone: bad.some((c) => c.health === "blocked") ? "error" : bad.length ? "warn" : "ok", icon: bad.length ? "warning" : "pass-filled", title: bad.length === 0 ? tr("No problems found") : tr("{0} to look at", bad.length), text: bad.length ? bad.map((c) => c.name).join(", ") : tr("Every check below passed or is intentionally off.") }];
  blocks.push({ t: "table", label: tr("Checks"), head: [tr("Check"), tr("State"), tr("Detail")], rows: checks.map((c) => [c.name, { text: healthWord(c.health), tone: CHECK_TONE[c.health], icon: CHECK_ICON[c.health], strong: true }, plainFull(redactReport(c.detail))]) });
  const fb = fallbacks(checks);
  if (fb.length) blocks.push({ t: "heading", text: tr("Expected fallbacks"), level: 2 }, { t: "steps", label: tr("Fallbacks"), items: fb });
  const i = st.info;
  if (i) {
    blocks.push({ t: "heading", text: tr("Gateway"), level: 2 }, { t: "facts", items: [
      { k: tr("Version"), v: tr("{0} (protocol {1})", i.version, i.protocolVersion) },
      { k: tr("Local MCP HTTP"), v: i.bindAddress === null ? tr("Off (no listening socket)") : tr("{0} (loopback only)", plain(i.bindAddress, 40)) },
      { k: tr("MCP versions"), v: i.mcpVersions.join(", ") },
      { k: tr("Transports"), v: i.transports.join(", ") },
      { k: tr("Tools"), v: String(i.toolCount) },
      { k: tr("Recent requests"), v: tr("{0} ({1} not ok)", i.metrics.total, i.metrics.errors) },
      { k: tr("Uptime"), v: elapsed(i.uptimeMs) },
    ] });
  }
  blocks.push({ t: "buttons", label: tr("Diagnostics actions"), items: [
    { label: tr("Copy diagnostics"), icon: "copy", action: "diagnostics.copy", primary: true },
    { label: tr("Refresh"), icon: "refresh", action: "data.refresh" },
    { label: tr("Open settings"), icon: "gear", action: "settings.open" },
    { label: tr("Restart gateway…"), icon: "debug-restart", action: "gateway.restart", danger: true },
  ] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ about

function about(st: UiState): Block[] {
  const a = st.features.about;
  const version = a?.version ?? st.snapshot.componentVersion;
  const commit = a && a.commit !== "unknown" ? ` · ${a.commit}${a.dirty ? "+" : ""}` : "";
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: `CodeMCP ${version}${commit}`, text: tr("Gives MCP clients controlled access to the one active workspace of this editor.") }];
  if (gatewayVersionMismatch(st)) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("The gateway is a different version"), text: tr("The extension and the gateway must be the same version. Reload the window or reinstall the extension."), actions: [{ label: tr("Open diagnostics"), icon: "pulse", route: "diagnostics" }] });
  blocks.push({ t: "facts", items: aboutRows(st).map((r) => ({ k: r.k, v: plain(r.k === tr("Repository") ? r.v : redactReport(r.v), 240) })) });
  blocks.push({ t: "buttons", label: tr("About actions"), items: [
    { label: tr("Copy About info"), icon: "copy", action: "about.copy", primary: true },
    { label: tr("Open diagnostics"), icon: "pulse", route: "diagnostics" },
    { label: tr("Open settings"), icon: "gear", action: "settings.open" },
  ] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ tools and data

const tabs = (route: Route): Block => ({ t: "tabs", label: tr("Tools and data"), items: MORE.map((m) => ({ label: titleOf(m.route), route: m.route, active: m.route === route })) });
const unavailable = (what: string, why: string | undefined): Block => ({ t: "banner", tone: "warn", icon: "warning", title: tr("{0} unavailable", what), text: why ? plain(redactReport(why), 200) : tr("The host has not answered yet.") });

function activity(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.activity")];
  blocks.push({ t: "heading", text: tr("Tool calls"), level: 2 });
  blocks.push(...traceExplorer(st));
  const pend = st.approvals.pending;
  blocks.push({ t: "heading", text: tr("Approval queue"), level: 2 });
  blocks.push({ t: "list", label: tr("Approval queue"), items: pend.map((p, i): Item => ({ id: `pending.${i}`, title: plain(p.tool, 60), subtitle: tr("{0} · waiting {1}", plain(p.principal, 40), elapsed(st.now - p.sinceUnixMs)), status: { label: tr("Waiting for you"), tone: "warn", icon: "bell" } })), empty: { title: tr("Nothing waiting"), text: tr("What asks first depends on the permission mode. A request that asks opens in the editor and is listed here until you answer.") } });
  blocks.push({ t: "heading", text: tr("Recent decisions in this window"), level: 2 });
  blocks.push({ t: "table", label: tr("Recent approvals"), head: [tr("Tool"), tr("Decision"), tr("Caller"), tr("Time")], rows: st.approvals.history.slice(0, 30).map((h) => [plain(h.tool, 40), { text: h.result, icon: h.result === "allowOnce" || h.result === "allowSession" ? "pass" : h.result === "expired" ? "clock" : "circle-slash", tone: h.result === "allowOnce" || h.result === "allowSession" ? "ok" : "warn" }, plain(h.principal, 40), new Date(h.atUnixMs).toLocaleTimeString()]) });
  return blocks;
}

function reviews(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.reviews")];
  const w = st.work;
  if (!w) return [...blocks, unavailable(tr("Reviews and experiments"), st.workError)];
  const items: Item[] = [];
  for (const r of w.reviews) {
    const blocking = (r.counts["P0"] ?? 0) + (r.counts["P1"] ?? 0) > 0;
    items.push({ id: `review.${r.id}`, title: tr("Review {0}", plain(r.id, 30)), subtitle: plain(r.description, 120), status: { label: blocking ? tr("Has blocking findings") : tr("No blocking findings"), tone: blocking ? "error" : "ok", icon: blocking ? "error" : "pass" }, meta: [r.mode === "static-only" ? tr("Static checks only: no model reviewed this change") : tr("Reviewer agents: {0} started, {1} collected, {2} failed", r.reviewers.started, r.reviewers.collected, r.reviewers.failed), ["P0", "P1", "P2", "P3"].map((s) => `${s}: ${r.counts[s] ?? 0}`).join("  ")] });
  }
  for (const e of w.experiments) {
    items.push({ id: `experiment.${e.id}`, title: `${plain(e.name, 40)} (${plain(e.id, 20)})`, subtitle: e.metric.direction === "min" ? tr("{0}, lower is better", plain(e.metric.name, 40)) : tr("{0}, higher is better", plain(e.metric.name, 40)), status: { label: tr("Experiment"), tone: "neutral", icon: "beaker" }, meta: e.labels.map((l) => (l.median !== null ? tr("{0}: {1}, {2}/{3} measured, median {4}", plain(l.label, 30), l.state, l.measured, l.expected, Number(l.median.toPrecision(4))) : tr("{0}: {1}, {2}/{3} measured", plain(l.label, 30), l.state, l.measured, l.expected))) });
  }
  blocks.push({ t: "list", label: tr("Reviews and experiments"), items, empty: { title: tr("No reviews or experiments"), text: tr("MCP clients start them; they are kept in memory for this workspace session.") } });
  return blocks;
}

const EVIDENCE: Record<string, Badge> = {
  verified: { label: tr("Verified edit"), tone: "ok", icon: "verified" },
  observed: { label: tr("Not confirmed"), tone: "warn", icon: "question" },
};
const base = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

function changes(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.changes")];
  const c = st.changes;
  if (!c) return [...blocks, unavailable(tr("Changes"), st.changesError)];
  blocks.push({ t: "text", small: true, text: tr("Edits CodeMCP applied for a caller in this workspace session, read back from the editor. They are kept in memory only and never contain source text. Edits by commands, by you or before this window loaded are not listed: they show as unattributed when a caller drafts a commit.") });
  blocks.push({ t: "facts", items: [
    { k: tr("Recorded edits"), v: String(c.records) },
    { k: tr("Files tracked line by line"), v: String(c.trackedFiles) },
    { k: tr("Lines tracked"), v: String(c.trackedLines) },
  ] });
  blocks.push({ t: "heading", text: tr("Recent edits"), level: 2 });
  blocks.push({ t: "list", label: tr("Recent edits"), items: c.recent.slice(0, MAX_ROWS).map((r): Item => {
    const who = r.agentId !== undefined ? tr("{0} (managed agent {1})", plain(r.caller, 40), plain(r.agentId, 30)) : plain(r.caller, 40);
    const shown = r.files.slice(0, 3);
    return {
      id: `change.${r.id}`,
      title: tr("{0}: {1} file(s)", plain(r.tool, 40), r.files.length + (r.filesOmitted ?? 0)),
      subtitle: tr("{0} · {1}", who, ago(st.now - r.at)),
      status: r.state === "partial" ? { label: tr("Partly applied"), tone: "error", icon: "error" } : (EVIDENCE[r.evidence] ?? EVIDENCE["observed"]!),
      meta: r.files.slice(0, 8).map((f) => `${plain(f.path, 120)} (+${f.added} −${f.removed})${f.dirty === true ? ` · ${tr("unsaved in the editor")}` : ""}${f.tracked ? "" : ` · ${tr("lines not tracked")}`}`),
      actions: shown.filter((f) => f.kind === "modify" || f.kind === "create").map((f): Button => ({ label: tr("Diff {0}", plain(base(f.path), 40)), icon: "diff", action: "change.diff", target: `${f.root}:${f.path}` })),
    };
  }), empty: { title: tr("No recorded edits"), text: tr("Nothing has been edited through CodeMCP tools in this session.") } });
  blocks.push({ t: "heading", text: tr("Commit drafts"), level: 2 });
  blocks.push({ t: "list", label: tr("Commit drafts"), items: c.drafts.map((d): Item => ({
    id: `draft.${d.id}`,
    title: tr("Draft {0}", plain(d.id, 40)),
    subtitle: tr("{0} · expires in {1}", d.agent ? tr("{0} (managed agent {1})", plain(d.caller, 40), plain(d.agent.agentId, 30)) : plain(d.caller, 40), elapsed(d.expiresInMs)),
    status: { label: tr("{0} of {1} file(s) selected", d.selectedFiles, d.files), tone: d.selectedFiles > 0 ? "ok" : "neutral", icon: "git-commit" },
    meta: [tr("Hunks: {0} own, {1} another caller's, {2} to review, {3} unattributed", d.own, d.other, d.review, d.unattributed)],
  })), empty: { title: tr("No drafts"), text: tr("A caller makes a draft to commit only its own changes. Making a commit still asks you every time; a draft alone changes nothing.") } });
  return blocks;
}

const CAP_TONE: Record<string, Tone> = { available: "ok", degraded: "warn", unavailable: "error", disabled: "neutral" };
const CAP_ICON: Record<string, string> = { available: "pass", degraded: "warning", unavailable: "error", disabled: "circle-slash" };

/** Read-only inventory, grouped by what each thing is: Connections, Authentication, Tools, Capabilities, Agents, Operations. */
function capabilities(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.capabilities")];
  const row = (id: string, label: string, state: "available" | "degraded" | "unavailable" | "disabled", source: string, reason?: string): Item => ({
    id: `cap.${id}`, title: label, subtitle: tr("Source: {0}", source), status: { label: state === "available" ? tr("Available") : state === "degraded" ? tr("Degraded") : state === "disabled" ? tr("Off") : tr("Unavailable"), tone: CAP_TONE[state]!, icon: CAP_ICON[state]! },
    ...(reason ? { text: plain(redactReport(reason), 240) } : {}),
  });
  const i = st.info;
  const section = (title: string, items: Item[], emptyText: string): void => {
    blocks.push({ t: "heading", text: title, level: 2 }, { t: "list", label: title, items, empty: { title: tr("Nothing to show"), text: emptyText } });
  };
  blocks.push({ t: "text", small: true, text: tr("What CodeMCP can do right now and where each fact comes from. This list grants nothing: the gateway decides, call by call, which tools a client may use.") });
  section(tr("Connections"), i ? [
    row("conn.local", tr("Local MCP HTTP"), i.bindAddress === null ? "disabled" : "available", tr("gateway"), i.bindAddress === null ? tr("Off: no listening socket.") : tr("Loopback only.")),
    ...i.transports.map((t) => row(`conn.${t}`, plain(t, 40), "available", tr("gateway"))),
  ] : [], i ? "" : tr("The gateway has not answered yet."));
  const oa = st.oauth;
  section(tr("Authentication"), oa ? [row("auth.oauth", tr("OAuth for MCP clients"), oa.enabled ? (oa.state === "ready" ? "available" : "degraded") : "disabled", tr("gateway"), oa.enabled ? undefined : tr("Off."))] : [], tr("The gateway has not answered yet."));
  section(tr("Tools"), i ? [row("tools.count", tr("{0} MCP tools", i.toolCount), "available", tr("gateway"), tr("Each call is checked against the permission mode and approvals."))] : [], tr("The gateway has not answered yet."));
  const cap = st.capabilities;
  section(tr("Capabilities"), cap ? cap.rows.map((r) => row(r.id, plain(r.label, 80), r.state, r.source === "native-module" ? tr("native module") : r.source === "editor" ? tr("editor") : tr("workspace host"), r.reason)) : [], st.capabilitiesError ? plain(redactReport(st.capabilitiesError), 200) : tr("The workspace host has not answered yet."));
  blocks.push({ t: "heading", text: tr("Help for models"), level: 2 }, { t: "text", small: true, text: tr("Tool descriptions are short; longer guides are read on demand by the model as codemcp://help/... resources. You can read the same guides here. Reading them grants nothing.") }, { t: "buttons", label: tr("Help"), items: [{ label: tr("Open a help guide"), icon: "book", action: "help.openGuide" }] });
  const m = st.managed;
  section(tr("Agents"), m ? [row("agents.managed", tr("Managed agents"), m.enabled ? (m.ready ? "available" : "degraded") : "disabled", tr("gateway"), m.enabled ? (m.ready ? undefined : tr("Not ready: see the Managed Agents page.")) : tr("Off."))] : [], tr("Open the Managed Agents page to check them."));
  const o = operationsView(st);
  section(tr("Operations"), o.state === "ready" ? [row("ops.registry", tr("Operations registry"), "available", tr("gateway"), tr("{0} running", o.running))] : [], tr("The gateway has not answered yet."));
  if (cap?.parseCache) {
    const p = cap.parseCache;
    blocks.push({ t: "disclosure", summary: tr("Syntax parse cache (diagnostics)"), blocks: [{ t: "facts", items: [
      { k: tr("Requests answered from the cache"), v: String(p.hits) }, { k: tr("Parses"), v: tr("{0} ({1} incremental)", p.parses, p.incremental) }, { k: tr("Entries"), v: String(p.entries) }, { k: tr("Estimated memory"), v: tr("{0} KiB", Math.round(p.retainedBytes / 1024)) }, { k: tr("Evictions"), v: String(p.evictions) },
    ] }] });
  }
  return blocks;
}

function skills(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.skills")];
  if (!st.skills) return [...blocks, unavailable(tr("Skills"), st.skillsError)];
  blocks.push({ t: "list", label: tr("Skills"), items: [
    ...st.skills.list.slice(0, MAX_ROWS).map((s): Item => ({ id: `skill.${s.scope}.${s.name}`, title: plain(s.name, 60), subtitle: truncate(plain(s.description, 200), 160), status: { label: s.scope, tone: "neutral", icon: "book" }, meta: [...(s.shadows.length ? [tr("Hides: {0}", s.shadows.map((x) => plain(x, 30)).join(", "))] : []), ...(s.userInvocable ? [] : [tr("Hidden from the / menu")]), ...(s.disableModelInvocation ? [tr("Manual only")] : [])] })),
    ...st.skills.problems.map((p, i): Item => ({ id: `skill.bad.${i}`, title: tr("A skill was not loaded"), subtitle: plain(redactReport(p.reason), 200), status: { label: tr("Problem"), tone: "warn", icon: "warning" } })),
  ], empty: { title: tr("No skills found"), text: tr("CodeMCP looks in .github/skills, .claude/skills, .agents/skills and the personal equivalents.") } });
  return blocks;
}

function memory(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.memory")];
  if (!st.memory) return [...blocks, unavailable(tr("Memory"), st.memoryError ?? tr("Memory needs the native module.")), { t: "buttons", label: tr("Memory actions"), items: [{ label: tr("Open diagnostics"), icon: "pulse", route: "diagnostics" }] }];
  blocks.push({ t: "text", small: true, text: tr("Memory is private to this workspace and never stored in the project. Entries from an MCP client stay unverified until you verify them.") });
  blocks.push({ t: "buttons", label: tr("Memory actions"), items: [{ label: tr("Manage memory…"), icon: "edit", action: "memory.manage", primary: true }] });
  blocks.push({ t: "list", label: tr("Memories"), items: st.memory.slice(0, MAX_ROWS).map((m): Item => ({ id: `memory.${m.id}`, title: truncate(plain(m.text, 200), 120), subtitle: `${plain(m.kind, 30)} · ${ago(st.now - m.createdAtUnixMs)}`, status: m.verified ? { label: tr("Verified by you"), tone: "ok", icon: "verified" } : { label: tr("Unverified claim from {0}", plain(m.source, 30)), tone: "warn", icon: "question" } })), empty: { title: tr("No memories"), text: tr("Nothing is remembered for this workspace yet.") } });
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
      case "managed": return managedBlocks(st, v.selectedManaged, forms);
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
    }
  })();
  return { route, title: titleOf(route), blocks };
}

/** Which remote facts a page needs: the host fetches only these while it is shown. */
export function topicsFor(route: Route, v?: Pick<ViewState, "telegramTab">): Topic[] {
  switch (route) {
    case "overview": return ["agents", "providers", "info", "operations", "policy", "approvals"];
    case "operations": return ["operations", "approvals", "logs"];
    case "permissions": return ["policy"];
    case "agents": return ["agents", "providers"];
    case "managed": return ["managed", "managedDetail"];
    case "providers": return ["providers"];
    case "browser": return ["providers"];
    case "telegram": return telegramTopics(v?.telegramTab ?? "overview");
    case "connections": return ["info"];
    case "authentication": return ["info", "oauth", "oauthGrants"];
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