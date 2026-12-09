// What the Control Center shows, as plain data: blocks of sanitized text and allowlisted buttons. Built from the same
// summaries as the sidebar. Only the facts of the page being shown are included (the host fetches nothing else), and no token,
// key, cookie, URL query or local path is ever put in a block.
import { diagnosticsChecks, elapsed, fallbacks, healthWord, redactReport, type Health, type UiState } from "../models.js";
import type { Button, Route } from "./actions.js";
import { LOGIN_EXPLAINER, MANUAL_CHAT_NOTE, MANUAL_CHAT_STEPS, MODE_WORDS, VOCABULARY, plain, ago, truncate } from "./copy.js";
import type { Badge, Block, Item, NavGroup, Page, Shell, Tone } from "./blocks.js";
import { operationsPage, permissionsPage } from "./pages-core.js";
import { managedBlocks } from "./managed-page.js";
import { noAuthBanner, oauthBlocks, oauthView, waysIn } from "./oauth-page.js";
import { agentSummaries, approvalsWaiting, browserSummary, connectionSummaries, gatewaySummary, GROUP_LABELS, modeWords, nextAction, operationsView, policyView, providerSummaries, readiness, workspaceSummary, type AgentGroup, type AgentSummary, type Summary } from "./selectors.js";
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
}
export const freshView = (): ViewState => ({ agentFilter: "all", activityFilter: "", opKind: "all", opState: "all", oauthOffset: 0 });

export const TITLES: Record<Route, string> = {
  overview: "Overview", operations: "Operations", permissions: "Permissions", connections: "Connections",
  agents: "Chat Tasks", managed: "Managed Agents", providers: "Providers", browser: "Browser", diagnostics: "Diagnostics",
  "tools.activity": "Activity & Approvals", "tools.reviews": "Reviews & Experiments", "tools.skills": "Skills", "tools.memory": "Memory",
};
/** The sections of "Tools & Data": one nav entry opens the first, tabs on each page switch between them. */
const MORE: { route: Route; icon: string }[] = [
  { route: "tools.activity", icon: "history" }, { route: "tools.reviews", icon: "checklist" }, { route: "tools.skills", icon: "book" }, { route: "tools.memory", icon: "database" },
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
  if (o.state === "unavailable") return { status: "Unavailable", tone: "neutral", icon: "warning" };
  if (o.state === "loading") return { status: "Checking…", tone: "neutral", icon: "sync" };
  if (o.unknown > 0) return { status: `${o.unknown} unknown outcome${o.unknown === 1 ? "" : "s"}`, tone: "error", icon: "question" };
  return o.running > 0 ? { status: `${o.running} running`, tone: o.blocking > 0 ? "warn" : "neutral", icon: "sync" } : { status: "Nothing running", tone: "ok", icon: "pass" };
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
  const item = (to: Route, icon: string, badge?: number, badgeLabel?: string): NavGroup["items"][number] => ({ route: to, label: to === "tools.activity" ? "Tools & Data" : TITLES[to], icon, active: to === route || (to === "tools.activity" && isTools(route)), ...(badge ? { badge, ...(badgeLabel ? { badgeLabel } : {}) } : {}) });
  return {
    headline: r.headline,
    tone: r.tone,
    chips: [
      { label: "Workspace", status: w.status, tone: w.tone, icon: w.icon, route: "overview" },
      { label: "Gateway", status: g.status, tone: g.tone, icon: g.icon, route: g.health === "connected" ? "connections" : "diagnostics" },
      { label: "Mode", status: modeWords(pv), tone: pv.state === "ready" && pv.fullControl ? "warn" : "neutral", icon: pv.state === "ready" && pv.fullControl ? "warning" : "shield", route: "permissions" },
      { label: "Operations", status: ops.status, tone: ops.tone, icon: ops.icon, route: "operations" },
      { label: "Providers", status: providers.every((x) => x.health === "connected") ? "Connected" : p.status, tone: p.tone, icon: p.icon, route: "providers" },
    ],
    nav: [
      { label: "Core", items: [item("overview", "home"), item("operations", "pulse", waiting, `${waiting} approval${waiting === 1 ? "" : "s"} waiting`), item("permissions", "shield"), item("connections", "plug", oauthView(st).pending, `${oauthView(st).pending} OAuth connection${oauthView(st).pending === 1 ? "" : "s"} awaiting approval`)] },
      { label: "Integrations", items: [item("agents", "comment-discussion", needs, `${needs} need${needs === 1 ? "s" : ""} you`), item("managed", "robot"), item("providers", "account"), item("browser", "browser")] },
      { label: "Advanced", items: [item("tools.activity", "tools"), item("diagnostics", "debug-alt")] },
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
  blocks.push({ t: "heading", text: "At a glance", level: 2 });
  blocks.push({ t: "facts", items: [
    { k: "Active workspace", v: `${w.title}: ${w.status}` },
    { k: "Gateway", v: g.status },
    { k: "Permission mode", v: pv.state === "ready" ? `${pv.label}: ${pv.meaning}` : pv.state === "loading" ? "Checking…" : "Unknown (the gateway has not said)" },
    { k: "Operations", v: ops.state === "ready" ? `${ops.running} running, ${ops.blocking} blocking Deactivate${ops.unknown > 0 ? `, ${ops.unknown} with an unknown outcome` : ""}` : ops.state === "loading" ? "Checking…" : "Unknown (the gateway has not said)" },
    { k: "Approvals waiting", v: String(waiting) },
    { k: "Connections", v: `${connected} of ${conn.length} ready: ${conn.map((c) => `${c.title.replace(" (development only)", "")} ${c.status.toLowerCase()}`).slice(0, 2).join(", ")}` },
  ] });
  const next = nextAction(st);
  blocks.push({ t: "heading", text: "Next step", level: 2 });
  blocks.push(next ? { t: "buttons", label: "Next step", items: [{ ...next, primary: true }] } : { t: "text", text: "Nothing needs you right now." });
  const choose: Button = { label: "Choose workspace…", icon: "list-selection", action: "workspace.pick" };
  const wsListed = r.attention.some((a) => a.id === "workspace");
  if (r.attention.length) blocks.push({ t: "heading", text: "Needs your attention", level: 2 }, { t: "list", label: "Needs your attention", items: r.attention.map((a) => itemOf(a, a.id === "workspace" ? { actions: [...a.actions, choose] } : {})) });
  if (!wsListed) blocks.push({ t: "heading", text: "This workspace", level: 2 }, { t: "list", label: "Workspace", items: [itemOf(w, { actions: [...w.actions, choose] })] });
  const others = st.snapshot.coordination.windows.filter((x) => x.windowId !== st.snapshot.coordination.youId);
  if (others.length) blocks.push({ t: "facts", items: others.map((o) => ({ k: plain(o.label, 40), v: `${o.isHolder ? "Active" : "Not active"} · ${plain(o.environment, 30)}${o.hostConnected ? "" : " · workspace host disconnected"}` })) });
  const agents = st.agents ? agentSummaries(st.agents, st.now) : undefined;
  const needs = agents?.filter((a) => a.group === "needs").length ?? 0;
  const providers = providerSummaries(st);
  const browser = browserSummary(st);
  const issues = diagnosticsChecks(st).filter((c) => c.health === "blocked" || c.health === "degraded").length;
  const opsStatus = operationsStatus(st);
  blocks.push({ t: "heading", text: "Core", level: 2 });
  blocks.push({ t: "cards", label: "Core", items: [
    { title: "Operations", route: "operations", icon: "pulse", status: opsStatus.status, tone: opsStatus.tone, text: "What MCP clients are running, and how to stop it." },
    { title: "Permissions", route: "permissions", icon: "shield", status: modeWords(pv), tone: pv.state === "ready" && pv.fullControl ? "warn" : "neutral", text: "What may run without asking you first." },
    { title: "Connections", route: "connections", icon: "plug", status: conn.map((c) => `${c.title.replace(" (development only)", "")}: ${c.status}`).slice(0, 2).join(" · "), tone: conn.some((c) => c.tone === "error") ? "error" : "neutral", text: "Local MCP, OpenAI Secure Tunnel and Cloudflare tunnels: how MCP clients reach CodeMCP." },
  ] });
  blocks.push({ t: "heading", text: "Integrations", level: 2 });
  blocks.push({ t: "cards", label: "Integrations", items: [
    { title: "Chat Tasks", route: "agents", icon: "comment-discussion", status: !agents ? "Not loaded yet" : agents.length === 0 ? "No chat tasks yet" : needs > 0 ? `${needs} need${needs === 1 ? "s" : ""} you` : "Nothing waiting for you", tone: needs > 0 ? "warn" : "neutral", text: "Workflows your MCP clients start. You send each prompt yourself." },
    { title: "Providers", route: "providers", icon: "account", status: new Set(providers.map((p) => p.status)).size === 1 ? `${providers.map((p) => p.title).join(" and ")}: ${providers[0]!.status}` : providers.map((p) => `${p.title}: ${p.status}`).join(" · "), tone: providers.some((p) => p.tone === "error") ? "error" : providers.some((p) => p.tone === "warn") ? "warn" : "neutral", text: "Sign in to ChatGPT Web or Claude Chat." },
    { title: "Browser", route: "browser", icon: "browser", status: `${browser.title}: ${browser.status}`, tone: browser.tone, text: "Integrated Browser by default; an installed browser only if you turn it on." },
  ] });
  blocks.push({ t: "heading", text: "Advanced", level: 2 });
  blocks.push({ t: "cards", label: "Advanced", items: [
    { title: "Tools & Data", route: "tools.activity", icon: "tools", status: "Activity, reviews, skills, memory", tone: "neutral", text: "Everything that used to have its own list in the sidebar." },
    { title: "Diagnostics", route: "diagnostics", icon: "debug-alt", status: issues === 0 ? "No problems found" : `${issues} to look at`, tone: issues === 0 ? "ok" : "warn", text: "Versions, protocol, native module and recent requests." },
  ] });
  blocks.push({ t: "disclosure", summary: "Words used in CodeMCP", open: false, blocks: [{ t: "terms", items: VOCABULARY }] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ agents

const FILTERS: (AgentGroup | "all")[] = ["all", "needs", "active", "blocked", "finished"];
const filterLabel = (f: AgentGroup | "all"): string => (f === "all" ? "All" : GROUP_LABELS[f]);

function agentDetail(a: AgentSummary): Block[] {
  const b: Block[] = [{ t: "heading", text: a.purpose, level: 3 }];
  b.push({ t: "banner", tone: a.tone, icon: a.icon, title: a.status, ...(a.detail ? { text: a.detail } : {}) });
  b.push({ t: "facts", items: [
    { k: "Provider", v: a.providerName },
    { k: "Chat mode", v: a.mode ?? "No chat opened yet" },
    { k: "Attempt", v: String(a.attempt) },
    ...(a.updated ? [{ k: "Updated", v: a.updated }] : []),
    { k: "Task id", v: plain(a.agentId, 40) },
    ...(a.parentId ? [{ k: "Subtask of", v: plain(a.parentId, 40) }] : []),
    { k: "Reply", v: a.hasResult ? "Stored as untrusted text (it cannot run tools, edit files or commit)" : "None yet" },
  ] });
  if (a.actions.length || a.hasResult) b.push({ t: "buttons", label: "Task actions", items: [...a.actions.filter((x) => x.action !== undefined && x.action !== "ui.agent.select"), ...(a.hasResult ? [{ label: "View reply", icon: "eye", action: "agent.viewResult" as const, target: a.agentId }] : [])] });
  b.push({ t: "steps", label: "How a chat task works", items: MANUAL_CHAT_STEPS });
  return b;
}

function agents(st: UiState, v: ViewState): Block[] {
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: "You send the messages", text: MANUAL_CHAT_NOTE }];
  if (!st.agents) {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: "Chat tasks are unavailable", text: st.agentsError ? plain(redactReport(st.agentsError), 200) : "The workspace host has not answered yet.", actions: [{ label: "Open diagnostics", icon: "pulse", route: "diagnostics" }] });
    return blocks;
  }
  const all = agentSummaries(st.agents, st.now);
  if (all.length === 0) {
    blocks.push({ t: "list", label: "Chat tasks", items: [], empty: { title: "No chat tasks yet", text: "When an MCP client starts a chat task it appears here and waits for you. Nothing is sent to ChatGPT or Claude unless you send it yourself.", actions: [{ label: "Set up a provider", icon: "account", route: "providers" }] } });
    return blocks;
  }
  const count = (f: AgentGroup | "all"): number => (f === "all" ? all.length : all.filter((a) => a.group === f).length);
  blocks.push({ t: "filters", label: "Show", items: FILTERS.map((f) => ({ label: filterLabel(f), count: count(f), action: "ui.agent.filter" as const, target: f, active: v.agentFilter === f })) });
  const shown = all.filter((a) => v.agentFilter === "all" || a.group === v.agentFilter);
  const selected = all.find((a) => a.agentId === v.selectedAgent);
  blocks.push({
    t: "list", label: "Chat tasks",
    items: shown.slice(0, MAX_ROWS).map((a): Item => ({ id: a.id, title: a.purpose, subtitle: `${a.providerName}${a.updated ? ` · ${a.updated}` : ""}`, status: badge(a), selected: a.agentId === selected?.agentId, select: { label: "Details", action: "ui.agent.select", target: a.agentId }, ...(a.actions[0]?.primary === true ? { actions: [a.actions[0]] } : {}) })),
    empty: { title: "Nothing in this group", text: "Choose another group above." },
  });
  if (shown.length > MAX_ROWS) blocks.push({ t: "text", small: true, text: `Showing ${MAX_ROWS} of ${shown.length}.` });
  if (selected) blocks.push(...agentDetail(selected));
  return blocks;
}

// ------------------------------------------------------------------------------------------------ providers and browser

function providers(st: UiState): Block[] {
  const blocks: Block[] = [{ t: "banner", tone: "neutral", icon: "info", title: "You sign in yourself", text: "CodeMCP opens the provider's sign-in page; you log in, including any code or passkey. It never reads cookies, passwords or page text. Until a check succeeds the state stays not verified." }];
  const list = providerSummaries(st);
  blocks.push({
    t: "list", label: "Providers",
    items: list.map((p): Item => {
      const row = st.providers?.find((r) => `provider.${r.id}` === p.id);
      const known = row !== undefined && row.status !== "not_connected";
      const mode = row?.privacyMode ? (MODE_WORDS[row.privacyMode] ?? plain(row.privacyMode, 40)) : undefined;
      const id = p.id.slice("provider.".length);
      const extra: Button[] = known && st.providers ? [{ label: "Disconnect", icon: "debug-disconnect", action: "provider.disconnect", target: id }, { label: "Forget sign-in data…", icon: "trash", action: "provider.forget", target: id, danger: true }] : [];
      return itemOf(p, { meta: [...(row ? [`Chats open in ${mode ?? "a private chat"}`, "Unattended use is blocked by the provider's terms; you send each prompt"] : [])], actions: [...p.actions, ...extra] });
    }),
  });
  blocks.push({ t: "disclosure", summary: "What do these buttons do?", open: true, blocks: [{ t: "terms", items: LOGIN_EXPLAINER }] });
  return blocks;
}

function browser(st: UiState): Block[] {
  const s = browserSummary(st);
  const b = st.browser;
  const blocks: Block[] = [{ t: "banner", tone: s.tone, icon: s.icon, title: `${s.title}: ${s.status}`, ...(s.detail ? { text: s.detail } : {}) }];
  blocks.push({ t: "text", text: "The Integrated Browser (the editor's own browser tab) is the default. An installed Chrome, Edge or other Chromium browser is used only after you turn it on, choose it and it passes a connection test. It is never a fallback: if the chosen one cannot be used, browser tools say so." });
  if (b) {
    blocks.push({ t: "facts", items: [
      { k: "Backend", v: b.backend === "external" ? "Installed browser (you chose it)" : "Integrated Browser (default)" },
      ...b.adapters.map((a) => ({ k: a.adapter === "integrated" ? "Integrated Browser" : "Installed browser", v: `${a.state.replace(/_/g, " ")}${a.reason ? `: ${plain(a.reason, 120)}` : ""}` })),
      { k: "Open sessions", v: String(b.sessions.length) },
    ] });
  }
  const acts: Button[] = [
    { label: "Choose backend…", icon: "settings-gear", action: "browser.chooseBackend", primary: true },
    { label: "Test", icon: "beaker", action: "browser.test" },
    { label: "Choose installed browser…", icon: "folder-opened", action: "browser.chooseInstalled" },
    { label: "Rescan installed browsers", icon: "refresh", action: "browser.rescan" },
    { label: "Turn installed browsers off", icon: "circle-slash", action: "browser.disableInstalled" },
    ...(b && b.sessions.length > 0 ? [{ label: "Close all sessions…", icon: "close-all", action: "browser.closeAll" as const, danger: true }] : []),
  ];
  blocks.push({ t: "buttons", label: "Browser actions", items: acts });
  return blocks;
}

function connections(st: UiState): Block[] {
  const blocks: Block[] = [];
  const ban = noAuthBanner(st);
  if (ban) blocks.push(ban);
  const conn = connectionSummaries(st.snapshot);
  const word = (id: string): string => conn.find((c) => c.id === id)?.status ?? "Not reported";
  const prov = providerSummaries(st);
  blocks.push({ t: "heading", text: "Ways in, each on its own", level: 2 });
  blocks.push(waysIn(st, {
    openai: word("openai"),
    cloudflare: `Named: ${word("cloudflare-named")} · Quick: ${word("cloudflare-quick")}`,
    providers: prov.length === 0 ? "Not reported" : prov.every((p) => p.status === prov[0]!.status) ? prov[0]!.status : prov.map((p) => `${p.title}: ${p.status}`).join(", "),
  }));
  blocks.push(...oauthBlocks(st));
  blocks.push({ t: "heading", text: "Local MCP and tunnels", level: 2 });
  blocks.push({ t: "text", text: "These are the ways an MCP client (the caller of CodeMCP's tools) reaches CodeMCP. Local MCP, when you turn it on, listens on this machine only; a tunnel makes it reachable from a hosted client, and each one asks for confirmation before it publishes anything. Chat providers (ChatGPT Web, Claude Chat) are under Providers, and the runtime browser adapter is under Browser." });
  blocks.push({ t: "list", label: "Connections", items: conn.map((c) => itemOf(c)) });
  blocks.push({ t: "disclosure", summary: "Advanced: how each connection is authenticated", blocks: [{ t: "terms", items: [
    { term: "Local MCP", text: "Off by default. While on it listens on loopback only, protected by a random bearer token that changes each time it is turned on or the gateway restarts. While off there is no socket and no token. The token is never shown here; Copy connection asks first." },
    { term: "OpenAI Secure Tunnel", text: "Outbound only: nothing listens for inbound connections. OpenAI authenticates with your API key, which lives in the editor's secret storage." },
    { term: "Cloudflare Named Tunnel", text: "A public hostname behind Cloudflare Access. Every request must carry a valid Access token for your team and audience." },
    { term: "Cloudflare Quick Tunnel", text: "A random public URL protected only by a bearer token. For development, never for a sensitive workspace." },
    { term: "OAuth", text: "Its own HTTPS origin served by CodeMCP. A client signs in there and you approve it once in the editor; access can be revoked. It is separate from the tunnels above and never falls back to a bearer token or to no authentication." },
  ] }] });
  blocks.push({ t: "buttons", label: "More", items: [{ label: "Open settings", icon: "gear", action: "settings.open" }] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ diagnostics

function diagnostics(st: UiState): Block[] {
  const checks = diagnosticsChecks(st);
  const bad = checks.filter((c) => c.health === "blocked" || c.health === "degraded");
  const blocks: Block[] = [{ t: "banner", tone: bad.some((c) => c.health === "blocked") ? "error" : bad.length ? "warn" : "ok", icon: bad.length ? "warning" : "pass-filled", title: bad.length === 0 ? "No problems found" : `${bad.length} to look at`, text: bad.length ? bad.map((c) => c.name).join(", ") : "Every check below passed or is intentionally off." }];
  blocks.push({ t: "table", label: "Checks", head: ["Check", "State", "Detail"], rows: checks.map((c) => [c.name, healthWord(c.health), plain(redactReport(c.detail), 240)]) });
  const fb = fallbacks(checks);
  if (fb.length) blocks.push({ t: "heading", text: "Expected fallbacks", level: 2 }, { t: "steps", label: "Fallbacks", items: fb });
  const i = st.info;
  if (i) {
    blocks.push({ t: "heading", text: "Gateway", level: 2 }, { t: "facts", items: [
      { k: "Version", v: `${i.version} (protocol ${i.protocolVersion})` },
      { k: "Local MCP HTTP", v: i.bindAddress === null ? "Off (no listening socket)" : `${plain(i.bindAddress, 40)} (loopback only)` },
      { k: "MCP versions", v: i.mcpVersions.join(", ") },
      { k: "Transports", v: i.transports.join(", ") },
      { k: "Tools", v: String(i.toolCount) },
      { k: "Recent requests", v: `${i.metrics.total} (${i.metrics.errors} not ok)` },
      { k: "Uptime", v: elapsed(i.uptimeMs) },
    ] });
  }
  blocks.push({ t: "buttons", label: "Diagnostics actions", items: [
    { label: "Copy diagnostics", icon: "copy", action: "diagnostics.copy", primary: true },
    { label: "Refresh", icon: "refresh", action: "data.refresh" },
    { label: "Open settings", icon: "gear", action: "settings.open" },
    { label: "Restart gateway…", icon: "debug-restart", action: "gateway.restart", danger: true },
  ] });
  return blocks;
}

// ------------------------------------------------------------------------------------------------ tools and data

const tabs = (route: Route): Block => ({ t: "tabs", label: "Tools and data", items: MORE.map((m) => ({ label: TITLES[m.route], route: m.route, active: m.route === route })) });
const unavailable = (what: string, why: string | undefined): Block => ({ t: "banner", tone: "warn", icon: "warning", title: `${what} unavailable`, text: why ? plain(redactReport(why), 200) : "The host has not answered yet." });

function activity(st: UiState, v: ViewState): Block[] {
  const blocks: Block[] = [tabs("tools.activity")];
  const pend = st.approvals.pending;
  blocks.push({ t: "heading", text: "Approval queue", level: 2 });
  blocks.push({ t: "list", label: "Approval queue", items: pend.map((p, i): Item => ({ id: `pending.${i}`, title: plain(p.tool, 60), subtitle: `${plain(p.principal, 40)} · waiting ${elapsed(st.now - p.sinceUnixMs)}`, status: { label: "Waiting for you", tone: "warn", icon: "bell" } })), empty: { title: "Nothing waiting", text: "What asks first depends on the permission mode. A request that asks opens in the editor and is listed here until you answer." } });
  blocks.push({ t: "heading", text: "Recent decisions in this window", level: 2 });
  blocks.push({ t: "table", label: "Recent approvals", head: ["Tool", "Decision", "Caller", "Time"], rows: st.approvals.history.slice(0, 30).map((h) => [plain(h.tool, 40), h.result, plain(h.principal, 40), new Date(h.atUnixMs).toLocaleTimeString()]) });
  blocks.push({ t: "heading", text: "Tool calls", level: 2 });
  blocks.push({ t: "search", label: "Filter tool calls (tool, caller, category, outcome)", value: v.activityFilter });
  if (!st.audit) { blocks.push(unavailable("Activity", "The gateway has not answered yet.")); return blocks; }
  const t = v.activityFilter.trim().toLowerCase();
  const rows = st.audit.filter((e) => t === "" || [e.tool, e.principal, e.category, e.outcome, e.approval, e.operationId ?? ""].some((x) => x.toLowerCase().includes(t)));
  blocks.push({ t: "table", label: "Tool calls", head: ["Tool", "Caller", "Approval", "Outcome", "Duration"], rows: rows.slice(0, MAX_ROWS).map((e) => [plain(e.tool, 40), plain(e.principal, 40), e.approval, e.outcome, `${e.durationMs} ms`]) });
  blocks.push({ t: "text", small: true, text: rows.length === 0 ? (st.audit.length ? "No call matches the filter." : "No tool calls yet.") : `Showing ${Math.min(rows.length, MAX_ROWS)} of ${rows.length}. Metadata only: arguments, file contents and output are never recorded.` });
  blocks.push({ t: "buttons", label: "Activity actions", items: [{ label: "Open the audit log", icon: "output", action: "audit.open" }] });
  return blocks;
}

function reviews(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.reviews")];
  const w = st.work;
  if (!w) return [...blocks, unavailable("Reviews and experiments", st.workError)];
  const items: Item[] = [];
  for (const r of w.reviews) {
    const blocking = (r.counts["P0"] ?? 0) + (r.counts["P1"] ?? 0) > 0;
    items.push({ id: `review.${r.id}`, title: `Review ${plain(r.id, 30)}`, subtitle: plain(r.description, 120), status: { label: blocking ? "Has blocking findings" : "No blocking findings", tone: blocking ? "error" : "ok", icon: blocking ? "error" : "pass" }, meta: [r.mode === "static-only" ? "Static checks only: no model reviewed this change" : `Reviewer agents: ${r.reviewers.started} started, ${r.reviewers.collected} collected, ${r.reviewers.failed} failed`, ["P0", "P1", "P2", "P3"].map((s) => `${s}: ${r.counts[s] ?? 0}`).join("  ")] });
  }
  for (const e of w.experiments) {
    items.push({ id: `experiment.${e.id}`, title: `${plain(e.name, 40)} (${plain(e.id, 20)})`, subtitle: `${plain(e.metric.name, 40)}, ${e.metric.direction === "min" ? "lower" : "higher"} is better`, status: { label: "Experiment", tone: "neutral", icon: "beaker" }, meta: e.labels.map((l) => `${plain(l.label, 30)}: ${l.state}, ${l.measured}/${l.expected} measured${l.median !== null ? `, median ${Number(l.median.toPrecision(4))}` : ""}`) });
  }
  blocks.push({ t: "list", label: "Reviews and experiments", items, empty: { title: "No reviews or experiments", text: "MCP clients start them; they are kept in memory for this workspace session." } });
  return blocks;
}

function skills(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.skills")];
  if (!st.skills) return [...blocks, unavailable("Skills", st.skillsError)];
  blocks.push({ t: "list", label: "Skills", items: [
    ...st.skills.list.slice(0, MAX_ROWS).map((s): Item => ({ id: `skill.${s.scope}.${s.name}`, title: plain(s.name, 60), subtitle: truncate(plain(s.description, 200), 160), status: { label: s.scope, tone: "neutral", icon: "book" }, meta: [...(s.shadows.length ? [`Hides: ${s.shadows.map((x) => plain(x, 30)).join(", ")}`] : []), ...(s.userInvocable ? [] : ["Hidden from the / menu"]), ...(s.disableModelInvocation ? ["Manual only"] : [])] })),
    ...st.skills.problems.map((p, i): Item => ({ id: `skill.bad.${i}`, title: "A skill was not loaded", subtitle: plain(redactReport(p.reason), 200), status: { label: "Problem", tone: "warn", icon: "warning" } })),
  ], empty: { title: "No skills found", text: "CodeMCP looks in .github/skills, .claude/skills, .agents/skills and the personal equivalents." } });
  return blocks;
}

function memory(st: UiState): Block[] {
  const blocks: Block[] = [tabs("tools.memory")];
  if (!st.memory) return [...blocks, unavailable("Memory", st.memoryError ?? "Memory needs the native module."), { t: "buttons", label: "Memory actions", items: [{ label: "Open diagnostics", icon: "pulse", route: "diagnostics" }] }];
  blocks.push({ t: "text", small: true, text: "Memory is private to this workspace and never stored in the project. Entries from an MCP client stay unverified until you verify them." });
  blocks.push({ t: "buttons", label: "Memory actions", items: [{ label: "Manage memory…", icon: "edit", action: "memory.manage", primary: true }] });
  blocks.push({ t: "list", label: "Memories", items: st.memory.slice(0, MAX_ROWS).map((m): Item => ({ id: `memory.${m.id}`, title: truncate(plain(m.text, 200), 120), subtitle: `${plain(m.kind, 30)} · ${ago(st.now - m.createdAtUnixMs)}`, status: m.verified ? { label: "Verified by you", tone: "ok", icon: "verified" } : { label: `Unverified claim from ${plain(m.source, 30)}`, tone: "warn", icon: "question" } })), empty: { title: "No memories", text: "Nothing is remembered for this workspace yet." } });
  return blocks;
}

export function pageOf(route: Route, st: UiState, v: ViewState): Page {
  const blocks: Block[] = (() => {
    switch (route) {
      case "overview": return overview(st);
      case "operations": return operationsPage(st, v);
      case "permissions": return permissionsPage(st);
      case "agents": return agents(st, v);
      case "managed": return managedBlocks(st, v.selectedManaged);
      case "providers": return providers(st);
      case "browser": return browser(st);
      case "connections": return connections(st);
      case "diagnostics": return diagnostics(st);
      case "tools.activity": return activity(st, v);
      case "tools.reviews": return reviews(st);
      case "tools.skills": return skills(st);
      case "tools.memory": return memory(st);
    }
  })();
  return { route, title: TITLES[route], blocks };
}

/** Which remote facts a page needs: the host fetches only these while it is shown. */
export function topicsFor(route: Route): Topic[] {
  switch (route) {
    case "overview": return ["agents", "providers", "info", "operations", "policy", "approvals"];
    case "operations": return ["operations", "approvals"];
    case "permissions": return ["policy"];
    case "agents": return ["agents", "providers"];
    case "managed": return ["managed", "managedDetail"];
    case "providers": return ["providers"];
    case "browser": return ["providers"];
    case "connections": return ["info", "oauth", "oauthGrants"];
    case "diagnostics": return ["info", "providers"];
    case "tools.activity": return ["audit"];
    case "tools.reviews": return ["work"];
    case "tools.skills": return ["skills"];
    case "tools.memory": return ["memory"];
  }
}

export type { Health };
