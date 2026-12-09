// Pure view models for the CodeMCP views and the diagnostics report. No VS Code imports: everything here is
// derived from real state (nothing is assumed healthy), and unit-tested.
import type { Snapshot } from "./status.js";
import { computeOverall } from "./status.js";

/** What a component can honestly be. `unsupported` = cannot work here; `notConfigured` = never set up. */
export type Health = "connected" | "degraded" | "blocked" | "inactive" | "unsupported" | "notConfigured";

export interface Node {
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  /** Codicon id. */
  icon: string;
  /** Theme color token (high-contrast aware). */
  color?: string;
  health?: Health;
  /** `contextValue` for menu `when` clauses. */
  context?: string;
  children?: Node[];
  command?: { command: string; args?: unknown[] };
}

export interface GatewayInfo {
  version: string;
  protocolVersion: number;
  uptimeMs: number;
  mcpVersions: string[];
  transports: string[];
  bindAddress: string;
  toolCount: number;
  metrics: { total: number; errors: number; byOutcome: Record<string, number> };
  browser: { backend: string; external: { state: string; reason?: string | null }; sessions: number };
}

export interface AgentRow {
  agentId: string;
  state: string;
  /** chatgpt-web or claude-chat: the provider's web chat the task is a conversation in. */
  provider: string;
  parentId?: string | null;
  controller?: string;
  statusMessage?: string;
  /** Which attempt (conversation) of this task is current (1 for the first). */
  attempt?: number;
  /** The task can be restarted as a NEW conversation: it ended interrupted, failed or uncertain. */
  resumable?: boolean;
  /** The privacy mode of the chat the person used (recorded when the chat was opened). */
  chatMode?: string | null;
  automation?: string;
  error?: string | null;
  resultJson?: unknown;
  createdAtUnixMs?: number;
  updatedAtUnixMs?: number;
}

/** A provider's sign-in record as the gateway reports it (no secrets: states and times only). */
export interface ProviderRow {
  id: string;
  name: string;
  status: string;
  lastVerifiedAt?: number | null;
  loginTabOpen?: boolean;
  grade?: string;
  unattendedGrade?: string;
  privacyMode?: string;
  ttlMs?: number;
  lastErrorCode?: string | null;
}

/** What `browser.status` reports: the chosen backend and the state of both adapters. */
export interface BrowserStatus {
  backend: string;
  externalEnabled: boolean;
  adapters: { adapter: string; state: string; reason?: string | null }[];
  sessions: { id: string; adapter: string; provider?: string | null; taskId?: string | null }[];
}

export interface WorkOverview {
  reviews: { id: string; description: string; head: string | null; mode: string; counts: Record<string, number>; reviewers: { started: number; collected: number; failed: number } }[];
  experiments: { id: string; name: string; metric: { name: string; direction: string }; baseSha: string; environment: { platform?: string; cpus?: number }; labels: { label: string; state: string; reason?: string; measured: number; expected: number; median: number | null; cv: number | null; patchFiles: number }[] }[];
}

export function workNodes(w: WorkOverview | undefined, error?: string): Node[] {
  if (!w) return [node("wk.none", "Reviews and experiments unavailable", "degraded", error ?? "the workspace host has not answered yet")];
  if (w.reviews.length === 0 && w.experiments.length === 0) return [node("wk.empty", "No reviews or experiments", undefined, "started by MCP clients; kept in memory for this workspace session")];
  const out: Node[] = [];
  for (const r of w.reviews) {
    const live = ["P0", "P1", "P2", "P3"].map((s) => `${s}:${String(r.counts[s] ?? 0)}`).join(" ");
    const blocking = (r.counts["P0"] ?? 0) + (r.counts["P1"] ?? 0) > 0;
    const n = node(`wk.rv.${r.id}`, r.id, blocking ? "blocked" : "inactive", `${r.mode} · ${live}`);
    n.icon = blocking ? "error" : "pass";
    n.tooltip = `${r.description}${r.head ? ` at ${r.head}` : ""}\n${r.mode === "static-only" ? "Static checks only: no model reviewed this change." : `Reviewer agents: ${r.reviewers.started} started, ${r.reviewers.collected} collected, ${r.reviewers.failed} failed.`}\nRead the findings with review_status.`;
    out.push(n);
  }
  for (const e of w.experiments) {
    const n = node(`wk.ex.${e.id}`, `${e.name} (${e.id})`, "inactive", `${e.metric.name} (${e.metric.direction === "min" ? "lower" : "higher"} is better) · isolated copy of ${e.baseSha}`);
    n.icon = "beaker";
    n.children = e.labels.map((l) => {
      const c = node(`wk.ex.${e.id}.${l.label}`, l.label, l.state === "failed" ? "blocked" : l.state === "running" ? "degraded" : "inactive", `${l.state} · ${l.measured}/${l.expected} measured${l.median !== null ? ` · median ${Number(l.median.toPrecision(4))}` : ""}${l.cv !== null ? ` · variation ${(l.cv * 100).toFixed(1)}%` : ""}${l.patchFiles > 0 ? ` · patch of ${l.patchFiles} file(s)` : " · baseline"}`);
      if (l.reason) c.tooltip = l.reason;
      return c;
    });
    out.push(n);
  }
  return out;
}

export interface AuditRow {
  seq: number;
  atUnixMs: number;
  tool: string;
  category: string;
  principal: string;
  generation: number;
  approval: string;
  outcome: string;
  durationMs: number;
  operationId?: string;
}

export interface ApprovalRecord {
  atUnixMs: number;
  tool: string;
  category: string;
  principal: string;
  result: "allowOnce" | "allowSession" | "deny" | "expired" | "refused";
}

export interface Pending {
  tool: string;
  principal: string;
  sinceUnixMs: number;
}

export interface Features {
  remoteName: string | undefined;
  appName: string;
  uiKind: string;
  trusted: boolean;
  /** API feature detection results: `present`, `absent`, or a note. */
  api: Record<string, string>;
}

export interface UiState {
  snapshot: Snapshot;
  info?: GatewayInfo | undefined;
  infoError?: string | undefined;
  agents?: AgentRow[] | undefined;
  agentsError?: string | undefined;
  audit?: AuditRow[] | undefined;
  approvals: { pending: Pending[]; history: ApprovalRecord[] };
  features: Features;
  now: number;
}

const OK = "testing.iconPassed";
const WARN = "list.warningForeground";
const ERR = "list.errorForeground";

const HEALTH: Record<Health, { icon: string; color?: string; word: string }> = {
  connected: { icon: "pass", color: OK, word: "connected" },
  degraded: { icon: "warning", color: WARN, word: "degraded" },
  blocked: { icon: "error", color: ERR, word: "blocked" },
  inactive: { icon: "circle-outline", word: "inactive" },
  unsupported: { icon: "circle-slash", word: "unsupported" },
  notConfigured: { icon: "gear", word: "not configured" },
};

export const healthWord = (h: Health): string => HEALTH[h].word;

function node(id: string, label: string, h: Health | undefined, description?: string, extra: Partial<Node> = {}): Node {
  const n: Node = { id, label, icon: h ? HEALTH[h].icon : "info", ...extra };
  if (h) {
    n.health = h;
    const c = HEALTH[h].color;
    if (c) n.color = c;
    n.description = description ? `${HEALTH[h].word} · ${description}` : HEALTH[h].word;
  } else if (description) n.description = description;
  return n;
}

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

// ---------------------------------------------------------------- component health

export function gatewayHealth(s: Snapshot): { health: Health; detail: string } {
  switch (s.link.state) {
    case "attached": return { health: "connected", detail: `v${s.link.gatewayVersion}${s.link.owner ? " (started by this window)" : ""}` };
    case "connecting": return { health: "degraded", detail: "starting" };
    case "reconnecting": return { health: "degraded", detail: `reconnecting, attempt ${s.link.attempt}` };
    case "stopped": return { health: "inactive", detail: "stopped" };
    case "failed": return { health: "blocked", detail: s.link.reason };
  }
}

export function workspaceHealth(s: Snapshot): { health: Health; detail: string } {
  const c = s.coordination;
  switch (c.state) {
    case "unknown": return { health: "degraded", detail: "not attached to the gateway" };
    case "blocked": return { health: "blocked", detail: `blocked (${c.blockedReason ?? "unknown"}): reconcile to continue` };
    case "transferring": return { health: "degraded", detail: "handing off to another window" };
    case "active": return c.role === "holder" ? { health: "connected", detail: "active in this window" } : { health: "inactive", detail: `active in ${c.holderLabel ?? "another window"}` };
    default: return { health: "inactive", detail: "no active workspace" };
  }
}

export function nativeHealth(s: Snapshot): { health: Health; detail: string } {
  if (s.companion.state !== "connected") return { health: "degraded", detail: `companion ${s.companion.state}` };
  const n = s.companion.hello.native;
  return n.state === "loaded" ? { health: "connected", detail: `loaded ${n.version ?? ""}`.trim() } : { health: "degraded", detail: `unavailable: ${n.reason ?? "unknown"}; the editor-native tools still work, memory and agents do not` };
}

export function openaiHealth(t: NonNullable<Snapshot["openai"]>): { health: Health; detail: string } {
  if (!t.enabled) return t.hasCredential && t.tunnelId ? { health: "inactive", detail: "configured but disabled" } : { health: "notConfigured", detail: "no tunnel ID or API key" };
  if (t.blocker) return { health: "blocked", detail: t.blocker };
  switch (t.state) {
    case "connected": return { health: "connected", detail: `${t.inFlight ?? 0} running, ${t.completed ?? 0} answered` };
    case "reconnecting": return { health: "degraded", detail: `${t.lastError ?? "error"}; retry in ${Math.round((t.nextRetryMs ?? 0) / 1000)}s` };
    case "authFailed": return { health: "blocked", detail: `credentials rejected (HTTP ${t.rejectedStatus ?? "?"}): update the key` };
    case "connecting": return { health: "degraded", detail: "connecting" };
    default: return { health: "inactive", detail: "stopped" };
  }
}

export function cloudflareNamedHealth(c: NonNullable<Snapshot["cloudflare"]>): { health: Health; detail: string } {
  if (!c.namedEnabled) return c.hasNamedToken ? { health: "inactive", detail: "configured but disabled" } : { health: "notConfigured", detail: "no tunnel token" };
  if (c.blocker) return { health: "blocked", detail: c.blocker };
  const n = c.named;
  if (!n.configured) return { health: "degraded", detail: "starting" };
  const where = n.hostname ? ` (${n.hostname})` : "";
  switch (n.state) {
    case "running": return { health: "connected", detail: `running${where}${n.restarts ? `, restarted ${n.restarts}x` : ""}` };
    case "stopped": return { health: "inactive", detail: "stopped" };
    case "restarting": return { health: "degraded", detail: `restarting${where}${n.restarts ? ` (${n.restarts}x)` : ""}` };
    default: return { health: "degraded", detail: `${n.state ?? "unknown"}${where}` };
  }
}

export function cloudflareQuickHealth(c: NonNullable<Snapshot["cloudflare"]>): { health: Health; detail: string } {
  const q = c.quick;
  if (!q.configured) return { health: "inactive", detail: "not running" };
  switch (q.state) {
    case "running": return { health: "connected", detail: q.url ? `${q.url} — anyone with the URL and token can read` : "running" };
    case "restarting": return { health: "degraded", detail: "restarting" };
    case "stopped": return { health: "inactive", detail: "stopped" };
    default: return { health: "degraded", detail: q.state ?? "starting" };
  }
}

export function browserHealth(info: GatewayInfo | undefined): { health: Health; detail: string } {
  if (!info) return { health: "degraded", detail: "gateway facts unavailable" };
  const b = info.browser;
  if (b.backend === "external") {
    if (b.external.state !== "available") return { health: "unsupported", detail: b.external.reason ?? "the installed browser you chose is not usable; browser tools are unavailable, everything else works" };
    return { health: "connected", detail: `installed browser you chose, ${b.sessions} open session(s)` };
  }
  return { health: "inactive", detail: `Integrated Browser (the editor's own tab); it is checked when a tool first opens a tab, ${b.sessions} open session(s)` };
}

// ---------------------------------------------------------------- views

export function workspaceNodes(s: Snapshot): Node[] {
  const w = workspaceHealth(s);
  const c = s.coordination;
  const out: Node[] = [node("ws.active", "Active workspace", w.health, w.detail, { context: c.role === "holder" ? "ws.holder" : "ws.other", tooltip: "Only one workspace is active per machine; MCP tools run there." })];
  if (c.state === "blocked") out.push(node("ws.blocked", "Blocked", "blocked", `${c.blockedReason ?? "unknown"} — effects of a running operation are unknown`, { context: "ws.blocked" }));
  for (const win of c.windows) {
    const here = win.windowId === c.youId;
    const h: Health = !win.hostConnected ? "degraded" : win.isHolder ? "connected" : "inactive";
    const n = node(`ws.win.${win.windowId}`, `${win.isHolder ? "●" : "○"} ${win.label}${here ? " (this window)" : ""}`, h, `${win.environment}${win.hostConnected ? "" : " · workspace host disconnected"}`, { tooltip: `${win.editor} · ${win.environment}`, icon: win.isHolder ? "circle-filled" : "circle-outline" });
    if (win.isHolder) n.color = OK;
    out.push(n);
  }
  if (c.windows.length === 0) out.push(node("ws.none", "No windows reported", undefined, "attach to the gateway first"));
  return out;
}

export function mcpNodes(s: Snapshot, info: GatewayInfo | undefined, infoError?: string): Node[] {
  const g = gatewayHealth(s);
  const out: Node[] = [node("mcp.gateway", "Gateway", g.health, g.detail, { command: { command: "codemcp.restartGateway" }, context: "mcp.gateway" })];
  const n = nativeHealth(s);
  out.push(node("mcp.native", "Native module", n.health, n.detail));
  if (!info) {
    out.push(node("mcp.info", "Endpoint facts", g.health === "connected" ? "degraded" : "inactive", infoError ?? "waiting for the gateway"));
    return out;
  }
  out.push(node("mcp.bind", "Bind address", "connected", `${info.bindAddress} (loopback only)`));
  out.push(node("mcp.versions", "MCP versions", undefined, info.mcpVersions.join(", ")));
  out.push(node("mcp.transports", "Transports", undefined, info.transports.join(", ")));
  out.push(node("mcp.tools", "Effective tools", undefined, `${info.toolCount}`));
  const rate = info.metrics.total ? `${Math.round((info.metrics.errors / info.metrics.total) * 100)}% errors` : "no calls yet";
  const m = node("mcp.metrics", "Requests", info.metrics.errors > 0 && info.metrics.errors === info.metrics.total ? "degraded" : "connected", `${info.metrics.total} recent (${info.metrics.errors} not ok, ${rate}); uptime ${elapsed(info.uptimeMs)}`);
  m.children = Object.entries(info.metrics.byOutcome).sort().map(([k, v]) => node(`mcp.m.${k}`, k, undefined, `${v}`, { icon: k === "ok" ? "pass" : "circle-small-filled" }));
  out.push(m);
  const b = browserHealth(info);
  out.push(node("mcp.browser", "Browser tools", b.health, b.detail, { context: info.browser.sessions > 0 ? "mcp.browser.sessions" : "mcp.browser" }));
  return out;
}

export function tunnelNodes(s: Snapshot): Node[] {
  const out: Node[] = [];
  if (s.openai) {
    const h = openaiHealth(s.openai);
    out.push(node("tun.openai", "OpenAI Secure Tunnel", h.health, h.detail, {
      context: `tun.openai.${s.openai.enabled ? "on" : "off"}`,
      tooltip: "Outbound-only connection to OpenAI; nothing listens for inbound connections. The API key is kept in secret storage.",
      children: [
        node("tun.openai.cred", "API key", s.openai.hasCredential ? "connected" : "notConfigured", s.openai.hasCredential ? "stored in secret storage (never shown)" : "not set"),
        node("tun.openai.id", "Tunnel ID", s.openai.tunnelId ? "connected" : "notConfigured", s.openai.tunnelId || "not set"),
        node("tun.openai.auth", "Origin authentication", undefined, "outbound only: OpenAI authenticates with your key; no inbound endpoint is exposed"),
      ],
    }));
  } else out.push(node("tun.openai", "OpenAI Secure Tunnel", "degraded", "state unavailable"));
  if (s.cloudflare) {
    const nm = cloudflareNamedHealth(s.cloudflare);
    out.push(node("tun.cfnamed", "Cloudflare Named Tunnel", nm.health, nm.detail, {
      context: `tun.cfnamed.${s.cloudflare.namedEnabled ? "on" : "off"}`,
      tooltip: "Public hostname behind Cloudflare Access: every request must carry a valid Access JWT for your team and audience.",
      children: [
        node("tun.cfnamed.cred", "Tunnel token", s.cloudflare.hasNamedToken ? "connected" : "notConfigured", s.cloudflare.hasNamedToken ? "stored in secret storage (never shown)" : "not set"),
        node("tun.cfnamed.auth", "Origin authentication", undefined, "Cloudflare Access JWT verified by the gateway"),
      ],
    }));
    const q = cloudflareQuickHealth(s.cloudflare);
    out.push(node("tun.cfquick", "Cloudflare Quick Tunnel (development only)", q.health, q.detail, {
      context: `tun.cfquick.${s.cloudflare.quick.configured ? "on" : "off"}`,
      tooltip: "A random public trycloudflare.com URL protected only by a bearer token. Use for development, never for sensitive workspaces.",
      children: [node("tun.cfquick.auth", "Origin authentication", "degraded", "bearer token only: anyone with the URL and the token can use the tools")],
    }));
  } else out.push(node("tun.cf", "Cloudflare tunnels", "degraded", "state unavailable"));
  return out;
}

const ACTIVE = new Set(["queued", "starting", "working"]);
/** States in which the task waits for the person at the editor. */
const WAITING = new Set(["awaiting_login", "needs_user_action"]);

const STATE_WORDS: Record<string, string> = {
  queued: "queued", starting: "starting", working: "working", awaiting_login: "sign in first", needs_user_action: "waiting for you",
  idle: "reply received", completed: "completed", failed: "failed", cancelled: "cancelled", interrupted: "interrupted",
  provider_blocked: "blocked by provider terms", uncertain: "outcome unknown",
};
const PROVIDER_NAMES: Record<string, string> = { "chatgpt-web": "ChatGPT Web", "claude-chat": "Claude Chat" };

export function agentNodes(rows: AgentRow[] | undefined, now: number, error?: string): Node[] {
  if (!rows) return [node("ag.none", "Chat tasks unavailable", "degraded", error ?? "the workspace host has not answered yet")];
  if (rows.length === 0) return [node("ag.empty", "No chat tasks", undefined, "tasks created by MCP clients appear here; you send each prompt yourself")];
  const byParent = new Map<string, AgentRow[]>();
  for (const r of rows) {
    const k = r.parentId ?? "";
    byParent.set(k, [...(byParent.get(k) ?? []), r]);
  }
  const build = (r: AgentRow): Node => {
    const active = ACTIVE.has(r.state);
    const waiting = WAITING.has(r.state);
    const blocked = r.state === "failed" || r.state === "interrupted" || r.state === "provider_blocked" || r.state === "uncertain";
    const h: Health = active || waiting ? "degraded" : blocked ? "blocked" : "inactive";
    const started = r.createdAtUnixMs ?? now;
    const mode = r.chatMode ? ({ "temporary-chat-unpersonalized": "Temporary Chat", "incognito-chat": "Incognito", regular: "ORDINARY chat (history is saved by the provider)", none: "privacy mode not confirmed" }[r.chatMode] ?? r.chatMode) : undefined;
    const n: Node = {
      id: `ag.${r.agentId}`,
      label: r.agentId,
      description: `${STATE_WORDS[r.state] ?? r.state} · ${PROVIDER_NAMES[r.provider] ?? r.provider}${(r.attempt ?? 1) > 1 ? ` · attempt ${String(r.attempt)}` : ""}${mode ? ` · ${mode}` : ""} · ${elapsed(Math.max(0, (active || waiting ? now : (r.updatedAtUnixMs ?? now)) - started))}`,
      icon: active ? "sync~spin" : waiting ? "account" : r.state === "completed" || r.state === "idle" ? "pass" : r.state === "cancelled" ? "circle-slash" : r.state === "provider_blocked" ? "shield" : "error",
      health: h,
      context: waiting ? `agent.waiting${r.state === "awaiting_login" ? " agent.login" : ""}` : active ? "agent.active" : r.state === "idle" ? "agent.reply" : `agent.done${r.resumable === true ? " agent.revivable" : ""}`,
      tooltip: `${r.statusMessage ?? ""}${r.state === "provider_blocked" ? "\nThe provider's terms do not permit unattended use, so nothing was started." : ""}${r.resultJson !== undefined && r.resultJson !== null ? "\nA validated reply is stored (untrusted text; it has no authority)." : ""}`.trim() || r.agentId,
    };
    if (r.state === "completed" || r.state === "idle") n.color = OK;
    if (h === "blocked") n.color = ERR;
    const kids = (byParent.get(r.agentId) ?? []).map(build);
    if (kids.length) n.children = kids;
    return n;
  };
  const ids = new Set(rows.map((r) => r.agentId));
  return rows.filter((r) => !r.parentId || !ids.has(r.parentId)).map(build);
}

const STATUS_WORDS: Record<string, string> = {
  not_connected: "not connected", login_in_progress: "signing in", verifying: "checking", connected_verified: "connected (verified)",
  unknown_stale: "unknown: last check is old", expired: "signed out",
};

/** The browser backend and the providers, for Settings: states exactly as the gateway reports them. */
export function browserProviderNodes(browser: BrowserStatus | undefined, providers: ProviderRow[] | undefined, now: number, error?: string): Node[] {
  if (!browser || !providers) return [node("bp.none", "Browser & providers unavailable", "degraded", error ?? "the gateway has not answered yet")];
  const out: Node[] = [];
  const be = node("bp.backend", "Browser backend", undefined, browser.backend === "external" ? "installed browser (you chose it)" : "Integrated Browser (default)", { icon: "browser", context: "bp.backend" });
  be.children = browser.adapters.map((a) => {
    const state = a.state === "available" ? "connected" : a.state === "disabled" ? "inactive" : a.state === "requires_user_action" ? "degraded" : "unsupported";
    return node(`bp.adapter.${a.adapter}`, a.adapter === "integrated" ? "Integrated Browser" : "Installed browser", state, `${a.state}${a.reason ? `: ${a.reason}` : ""}`, { context: `bp.adapter.${a.adapter}` });
  });
  out.push(be);
  for (const p of providers) {
    const health: Health = p.status === "connected_verified" ? "connected" : p.status === "login_in_progress" || p.status === "verifying" || p.status === "unknown_stale" ? "degraded" : p.status === "expired" ? "blocked" : "notConfigured";
    const last = typeof p.lastVerifiedAt === "number" && p.lastVerifiedAt > 0 ? `last verified ${elapsed(Math.max(0, now - p.lastVerifiedAt))} ago` : "never verified";
    const n = node(`bp.provider.${p.id}`, p.name, health, `${STATUS_WORDS[p.status] ?? p.status} · ${last}`, {
      context: `bp.provider ${p.loginTabOpen === true ? "bp.provider.tab" : "bp.provider.idle"}${p.status === "not_connected" ? "" : " bp.provider.known"}`,
      icon: p.status === "connected_verified" ? "verified" : "account",
    });
    n.tooltip = `${p.name}: ${STATUS_WORDS[p.status] ?? p.status}. Only a check inside your own signed-in browser proves this, and it reads no page text or cookies. Unattended use is blocked by the provider's terms (${p.unattendedGrade ?? "blocked_by_terms"}); you send each prompt yourself in a ${p.privacyMode ?? "private chat"}.`;
    out.push(n);
  }
  return out;
}

export interface ActivityFilter {
  text: string;
}

export function matchesFilter(e: AuditRow, f: ActivityFilter): boolean {
  const t = f.text.trim().toLowerCase();
  if (!t) return true;
  return [e.tool, e.principal, e.category, e.outcome, e.approval, e.operationId ?? ""].some((v) => v.toLowerCase().includes(t));
}

export function activityNodes(audit: AuditRow[] | undefined, approvals: UiState["approvals"], filter: ActivityFilter, now: number): Node[] {
  const out: Node[] = [];
  const pending = node("act.pending", "Approval queue", approvals.pending.length ? "degraded" : "connected", approvals.pending.length ? `${approvals.pending.length} waiting for your answer` : "nothing waiting");
  pending.children = approvals.pending.map((p, i) => node(`act.p.${i}`, p.tool, "degraded", `${p.principal} · waiting ${elapsed(now - p.sinceUnixMs)}`));
  out.push(pending);
  const hist = node("act.history", "Recent approvals", undefined, `${approvals.history.length} decision(s) in this window`);
  hist.children = approvals.history.slice(0, 30).map((h, i) =>
    node(`act.h.${i}`, h.tool, h.result === "allowOnce" || h.result === "allowSession" ? "connected" : "blocked", `${h.result} · ${h.principal} · ${new Date(h.atUnixMs).toLocaleTimeString()}`));
  out.push(hist);
  if (filter.text.trim()) out.push(node("act.filter", `Filter: “${filter.text.trim()}”`, undefined, "click to change, or clear", { icon: "filter", command: { command: "codemcp.activity.filter" }, context: "act.filter" }));
  if (!audit) { out.push(node("act.unavailable", "Activity unavailable", "degraded", "the gateway has not answered yet")); return out; }
  const rows = audit.filter((e) => matchesFilter(e, filter));
  if (rows.length === 0) out.push(node("act.empty", audit.length ? "No matching activity" : "No tool calls yet", undefined, audit.length ? "adjust the filter" : "MCP tool calls appear here"));
  for (const e of rows.slice(0, 200)) {
    const ok = e.outcome === "ok";
    out.push(node(`act.${e.seq}`, `${e.tool}`, ok ? "connected" : "blocked", `${e.principal} · ${e.outcome} · ${e.durationMs} ms`, {
      tooltip: `#${e.seq} ${new Date(e.atUnixMs).toISOString()}\ncategory ${e.category} · approval ${e.approval} · generation ${e.generation}\nMetadata only: arguments, file contents and output are never recorded.`,
    }));
  }
  return out;
}

export interface SkillRow { name: string; description: string; scope: string; location: string; shadows: string[]; userInvocable: boolean; disableModelInvocation: boolean }
export interface MemoryRow { id: string; scope: string; kind: string; text: string; source: string; principal: string; confidence: number; verified: boolean; createdAtUnixMs: number }

export function skillNodes(list: SkillRow[] | undefined, problems: { location: string; reason: string }[] = [], error?: string): Node[] {
  if (!list) return [node("sk.none", "Skills unavailable", "degraded", error ?? "the workspace host has not answered yet")];
  const out: Node[] = list.map((s) => node(`sk.${s.scope}.${s.name}`, s.name, "connected", `${s.scope}${s.shadows.length ? ` · hides ${s.shadows.join(", ")}` : ""}${s.userInvocable ? "" : " · hidden from / menu"}${s.disableModelInvocation ? " · manual only" : ""}`, { icon: "book", tooltip: `${s.description}\n${s.location}`, context: "skill" }));
  for (const p of problems) out.push(node(`sk.bad.${p.location}`, p.location, "degraded", `not loaded: ${p.reason}`, { icon: "warning" }));
  if (out.length === 0) out.push(node("sk.empty", "No skills found", undefined, "looked in .github/skills, .claude/skills, .agents/skills and the personal equivalents"));
  return out;
}

export function memoryNodes(list: MemoryRow[] | undefined, error?: string): Node[] {
  if (!list) return [node("mem.none", "Memory unavailable", error === undefined ? "unsupported" : "degraded", error ?? "needs the native module")];
  if (list.length === 0) return [node("mem.empty", "No memories", undefined, "private to this workspace and never stored in the project")];
  return list.map((m) => node(`mem.${m.id}`, m.text.replace(/\s+/g, " ").slice(0, 80), m.verified ? "connected" : "degraded", `${m.kind} · ${m.verified ? "verified by you" : `unverified claim from ${m.source}`}`, { icon: m.verified ? "verified" : "question", context: "memory", tooltip: `${m.scope} · confidence ${m.confidence} · ${new Date(m.createdAtUnixMs).toLocaleString()}` }));
}

// ---------------------------------------------------------------- diagnostics

export interface Check {
  name: string;
  health: Health;
  detail: string;
}

/** Everything the former CLI doctor would say, from live state. */
export function diagnosticsChecks(st: UiState): Check[] {
  const s = st.snapshot;
  const f = st.features;
  const c: Check[] = [];
  const where = f.remoteName ? `remote (${f.remoteName})` : "local";
  c.push({ name: "Editor", health: "connected", detail: `${f.appName}, UI host ${f.uiKind}, window ${where}` });
  if (s.companion.state === "connected") {
    const h = s.companion.hello;
    c.push({ name: "Workspace host", health: "connected", detail: `${h.remoteName ?? "local"} ${h.platform}-${h.arch}, component ${h.componentVersion}, protocol v${h.protocolVersion}` });
  } else c.push({ name: "Workspace host", health: s.companion.state === "connecting" ? "degraded" : "blocked", detail: s.companion.state === "connecting" ? "connecting" : `${s.companion.state}: ${s.companion.reason}` });
  const n = nativeHealth(s);
  c.push({ name: "Native module", ...n });
  const g = gatewayHealth(s);
  c.push({ name: "Gateway IPC", ...g });
  c.push({ name: "Overall", health: computeOverall(s).severity === "ok" ? "connected" : computeOverall(s).severity === "error" ? "blocked" : "degraded", detail: computeOverall(s).label });
  c.push(st.info
    ? { name: "MCP endpoint", health: "connected", detail: `${st.info.bindAddress}; versions ${st.info.mcpVersions.join(", ")}; ${st.info.toolCount} tools; ${st.info.metrics.errors}/${st.info.metrics.total} recent calls not ok` }
    : { name: "MCP endpoint", health: g.health === "connected" ? "degraded" : "inactive", detail: st.infoError ?? "no facts from the gateway" });
  const w = workspaceHealth(s);
  c.push({ name: "Active workspace", ...w });
  c.push({ name: "Workspace trust", health: f.trusted ? "connected" : "blocked", detail: f.trusted ? "trusted" : "untrusted: commands and edits are disabled" });
  if (s.openai) c.push({ name: "OpenAI tunnel", ...openaiHealth(s.openai) });
  if (s.cloudflare) {
    c.push({ name: "Cloudflare Named Tunnel", ...cloudflareNamedHealth(s.cloudflare) });
    c.push({ name: "Cloudflare Quick Tunnel", ...cloudflareQuickHealth(s.cloudflare) });
  }
  c.push({ name: "Browser tools", ...browserHealth(st.info) });
  for (const [k, v] of Object.entries(f.api).sort()) {
    c.push({ name: `Editor API: ${k}`, health: v === "present" ? "connected" : "unsupported", detail: v });
  }
  return c;
}

/** Expected fallbacks for degraded or unsupported parts, in plain words. */
export function fallbacks(checks: Check[]): string[] {
  const out: string[] = [];
  for (const k of checks) {
    if (k.name === "Native module" && k.health !== "connected") out.push("Without the native module, memory and chat tasks are unavailable; file, search, editing, git and command tools still work.");
    if (k.name === "Browser tools" && k.health === "unsupported") out.push("Without a usable browser backend, browser tools return an explicit error; there is no automatic fallback and nothing else is affected.");
    if (k.name === "Editor API: integratedBrowser") out.push("The Integrated Browser is reached through the editor's debug API; an editor without it reports Unavailable and an installed browser is only used when you choose one in Settings.");
  }
  return [...new Set(out)];
}

export function diagnosticsNodes(st: UiState): Node[] {
  const checks = diagnosticsChecks(st);
  const out = checks.map((k) => node(`dx.${k.name}`, k.name, k.health, k.detail, { tooltip: k.detail }));
  const fb = fallbacks(checks);
  if (fb.length) out.push({ id: "dx.fallbacks", label: "Expected fallbacks", icon: "info", children: fb.map((t, i) => node(`dx.fb.${i}`, t, undefined)) });
  return out;
}

/** Plain-text report for “Copy Diagnostics”: facts only; sanitized, never any token, key, URL query or local path. */
export function diagnosticsText(st: UiState): string {
  const lines = ["CodeMCP diagnostics", ...diagnosticsChecks(st).map((k) => `- ${k.name}: ${healthWord(k.health)} — ${k.detail}`)];
  const fb = fallbacks(diagnosticsChecks(st));
  if (fb.length) lines.push("", "Expected fallbacks:", ...fb.map((t) => `- ${t}`));
  return redactReport(lines.join("\n"));
}

/** Keeps line structure; URLs shrink to scheme and host, local paths and long token-like strings are removed. */
export function redactReport(text: string): string {
  return text
    .replace(/(https?:\/\/[^\s/?#]+)[^\s]*/g, "$1")
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s'"`<>|:*?\\/]+[\\/])+[^\s'"`<>|:*?\\/]*/g, "<path>")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "<redacted>");
}
