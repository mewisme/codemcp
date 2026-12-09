// Facts about CodeMCP's components as the sidebar, the Control Center and the diagnostics report need them. No VS Code imports: everything here is
// derived from real state (nothing is assumed healthy), and unit-tested.
import type { Snapshot } from "./status.js";
import { computeOverall } from "./status.js";
import type { ManagedAgent, ManagedAgentPage, ManagedStatus } from "./managed.js";
import type { GrantPage, LocalAuth, OAuthStatus, OAuthTestResult } from "./oauth.js";

/** What a component can honestly be. `unsupported` = cannot work here; `notConfigured` = never set up. */
export type Health = "connected" | "degraded" | "blocked" | "inactive" | "unsupported" | "notConfigured";

export interface GatewayInfo {
  version: string;
  protocolVersion: number;
  uptimeMs: number;
  mcpVersions: string[];
  transports: string[];
  /** `host:port` of the loopback endpoint; null while Local MCP HTTP is off. */
  bindAddress: string | null;
  /** The gateway's own account of the opt-in loopback endpoint (never the token). */
  localHttp?: { enabled: boolean; url: string | null; error: string | null };
  toolCount: number;
  metrics: { total: number; errors: number; byOutcome: Record<string, number> };
  browser: { backend: string; external: { state: string; reason?: string | null }; sessions: number };
  /** How the local listener authenticates (`ingress.setLocalAuth`); absent when the gateway did not say. */
  localAuth?: LocalAuth;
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
  /** The start of the task's prompt as the engine stored it (the person sends the full prompt themselves). */
  promptPreview?: string;
  error?: string | null;
  resultJson?: unknown;
  /** The reply the person handed back (untrusted text). */
  result?: string | null;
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

/** One thing CodeMCP is doing or did, as `operations.list` reports it to the trusted local UI (sanitized by the gateway). */
export interface OperationView {
  id: string;
  kind: string;
  tool: string;
  summary: string;
  principal: string;
  ingress: string;
  workspace?: string;
  generation: number;
  parentId?: string | null;
  startedAt: number;
  updatedAt: number;
  durationMs: number;
  state: string;
  effectful: boolean;
  blocking: boolean;
  cancellable: boolean;
  terminable: boolean;
  stopDisabledReason?: string | null;
  owner: string;
  outcome?: string | null;
  confirmed?: boolean | null;
}

export interface OperationsFacts {
  items: OperationView[];
  counts: { running: number; blocking: number; unknown: number; total: number };
  quiescing: boolean;
  /** False when the workspace host did not answer, so its processes, tests, debug sessions and chat tasks may be missing. */
  hostAnswered: boolean;
  /** What would block Deactivate right now (`operations.blockers`); absent when that request failed. */
  blockers?: OperationView[] | undefined;
  canDeactivate?: boolean | undefined;
}

/** The permission mode of the active workspace as `policy.get` reports it. */
export interface PolicyFacts {
  mode: string;
  label: string;
  default: string;
  modes: { id: string; label: string; description: string }[];
  matrix: Record<string, Record<string, string>>;
  effective: Record<string, string>;
  restrictions: string[];
  workspace?: string;
}

/** An approval waiting for the person, as the gateway knows it (metadata only). */
export interface GatewayApproval {
  approvalId: string;
  tool: string;
  principal: string;
  ingress: string;
  createdAt: number;
  expiresAt: number;
}

export interface UiState {
  snapshot: Snapshot;
  info?: GatewayInfo | undefined;
  infoError?: string | undefined;
  agents?: AgentRow[] | undefined;
  agentsError?: string | undefined;
  audit?: AuditRow[] | undefined;
  browser?: BrowserStatus | undefined;
  providers?: ProviderRow[] | undefined;
  providersError?: string | undefined;
  work?: WorkOverview | undefined;
  workError?: string | undefined;
  skills?: { list: SkillRow[]; problems: { location: string; reason: string }[] } | undefined;
  skillsError?: string | undefined;
  memory?: MemoryRow[] | undefined;
  memoryError?: string | undefined;
  operations?: OperationsFacts | undefined;
  operationsError?: string | undefined;
  policy?: PolicyFacts | undefined;
  policyError?: string | undefined;
  /** `approvals.pending` from the gateway; `approvals` below is this window's own queue and history. */
  gatewayApprovals?: GatewayApproval[] | undefined;
  gatewayApprovalsError?: string | undefined;
  /** `oauth.status`; the error is why it could not be read (never a token). */
  oauth?: OAuthStatus | undefined;
  oauthError?: string | undefined;
  /** The page of authorized clients that was asked for. */
  oauthGrants?: GrantPage | undefined;
  oauthGrantsError?: string | undefined;
  /** The last Test connection result of this editor session; dropped when the gateway detaches. */
  oauthTest?: OAuthTestResult | undefined;
  /** `managed.status`; the error is why it could not be read. */
  managed?: ManagedStatus | undefined;
  managedError?: string | undefined;
  /** `agents.managed.list`, asked only while managed agents are on. */
  managedAgents?: ManagedAgentPage | undefined;
  managedAgentsError?: string | undefined;
  /** `agents.managed.get` of the agent whose details are open. */
  managedDetail?: ManagedAgent | undefined;
  managedDetailError?: string | undefined;
  approvals: { pending: Pending[]; history: ApprovalRecord[] };
  features: Features;
  now: number;
}

export const OK = "testing.iconPassed";
export const WARN = "list.warningForeground";
export const ERR = "list.errorForeground";

export const HEALTH: Record<Health, { icon: string; color?: string; word: string }> = {
  connected: { icon: "pass", color: OK, word: "connected" },
  degraded: { icon: "warning", color: WARN, word: "degraded" },
  blocked: { icon: "error", color: ERR, word: "blocked" },
  inactive: { icon: "circle-outline", word: "inactive" },
  unsupported: { icon: "circle-slash", word: "unsupported" },
  notConfigured: { icon: "gear", word: "not configured" },
};

export const healthWord = (h: Health): string => HEALTH[h].word;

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

const STALE = " (last known: the gateway did not answer)";
const why = (n: { lastError?: string | undefined }): string => (n.lastError ? `: ${n.lastError}` : "");

export function cloudflareNamedHealth(c: NonNullable<Snapshot["cloudflare"]>): { health: Health; detail: string } {
  if (!c.namedEnabled) return c.hasNamedToken ? { health: "inactive", detail: "configured but disabled" } : { health: "notConfigured", detail: "no tunnel token" };
  if (c.blocker) return { health: "blocked", detail: c.blocker };
  const n = c.named;
  if (!n.configured) return { health: "degraded", detail: "starting" };
  const where = n.hostname ? ` (${n.hostname})` : "";
  const edge = n.edgeLocation ? `, edge ${n.edgeLocation}` : "";
  const stale = c.stale === true ? STALE : "";
  switch (n.state) {
    case "ready": return n.routesReady === false
      ? { health: "degraded", detail: `registered, waiting for the route${where}${stale}` }
      : { health: "connected", detail: `ready${where}${edge}${stale}` };
    case "waiting_for_remote_config": return { health: "degraded", detail: `waiting for route${where}: the Cloudflare Dashboard needs a public hostname route for this tunnel (any HTTP service value is accepted; it is never contacted)${stale}` };
    case "connecting": return { health: "degraded", detail: `connecting${where}${stale}` };
    case "retrying": return { health: "degraded", detail: `retrying${where}${why(n)}${stale}` };
    case "auth_failed": return { health: "blocked", detail: `Cloudflare refused the tunnel token${where}${why(n)}: replace it${stale}` };
    case "failed": return { health: "blocked", detail: `failed${where}${why(n)}${stale}` };
    case "stopping": return { health: "degraded", detail: `stopping${where}${stale}` };
    case "stopped": return { health: "inactive", detail: `stopped${stale}` };
    default: return { health: "degraded", detail: `${n.state ?? "unknown"}${where}${stale}` };
  }
}

export function cloudflareQuickHealth(c: NonNullable<Snapshot["cloudflare"]>): { health: Health; detail: string } {
  const q = c.quick;
  if (!q.configured) return { health: "inactive", detail: "not running" };
  const stale = c.stale === true ? STALE : "";
  switch (q.state) {
    case "ready": return q.routesReady === false
      ? { health: "degraded", detail: `registered, waiting for the route${stale}` }
      : { health: "connected", detail: (q.url ? `${q.url} — anyone with the URL and token can read` : "ready") + stale };
    case "retrying": return { health: "degraded", detail: `retrying${why(q)}${stale}` };
    case "auth_failed": return { health: "blocked", detail: `Cloudflare refused the connector${why(q)}${stale}` };
    case "failed": return { health: "blocked", detail: `failed${why(q)}${stale}` };
    case "stopped": return { health: "inactive", detail: "stopped" };
    default: return { health: "degraded", detail: `${(q.state ?? "starting").replace(/_/g, " ")}${stale}` };
  }
}

/** Local MCP HTTP: off is a normal state, never an error. */
export function localHttpHealth(s: Snapshot, info: GatewayInfo | undefined): { health: Health; detail: string } {
  const lh = s.localHttp;
  const actual = lh?.actual ?? info?.localHttp;
  if (lh && !lh.enabled && actual?.enabled !== true) return { health: "inactive", detail: "Off (turn it on with codemcp.localHttp.enabled): no listening socket and no token" };
  if (lh && lh.enabled && actual?.error) return { health: "blocked", detail: `could not turn on: ${actual.error}` };
  if (lh && lh.enabled && actual?.enabled !== true) return { health: "degraded", detail: lh.stale === true ? `not applied yet${STALE}` : "turning on" };
  if (!lh && info && info.localHttp?.enabled !== true && info.bindAddress === null) return { health: "inactive", detail: "Off: no listening socket and no token" };
  if (info) return { health: "connected", detail: `${info.bindAddress ?? actual?.url ?? "loopback"}; versions ${info.mcpVersions.join(", ")}; ${info.toolCount} tools; ${info.metrics.errors}/${info.metrics.total} recent calls not ok${lh?.stale === true ? STALE : ""}` };
  if (actual?.enabled === true) return { health: "connected", detail: `on${lh?.stale === true ? STALE : ""}` };
  return { health: "degraded", detail: "no facts from the gateway" };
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

export interface SkillRow { name: string; description: string; scope: string; location: string; shadows: string[]; userInvocable: boolean; disableModelInvocation: boolean }
export interface MemoryRow { id: string; scope: string; kind: string; text: string; source: string; principal: string; confidence: number; verified: boolean; createdAtUnixMs: number }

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
  c.push(st.info || s.localHttp
    ? { name: "MCP endpoint", ...localHttpHealth(s, st.info) }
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
    if (k.name === "Editor API: integratedBrowser" && k.health !== "connected") out.push("The Integrated Browser is reached through VS Code's public browser debug type; when it is missing (the built-in feature is disabled by policy or this VS Code is too old) the adapter reports Unavailable and an installed browser is only used when you choose one in Settings.");
  }
  return [...new Set(out)];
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
