// Facts about CodeMCP's components as the sidebar, the Control Center and the diagnostics report need them. No VS Code imports: everything here is
// derived from real state (nothing is assumed healthy), and unit-tested.
import type { Snapshot } from "./status.js";
import type { PendingConsent } from "./oauth-consent.js";
import { computeOverall } from "./status.js";
import type { ManagedAgent, ManagedAgentPage, ManagedStatus } from "./managed.js";
import type { EndpointsState } from "./backends.js";
import type { CredentialIssue } from "./endpoint-credentials.js";
import type { ClientList, GrantPage, LocalAuth, OAuthStatus, OAuthTestResult } from "./oauth.js";
import type { TokenList } from "./tokens.js";
import type { AuthSnapshot } from "./auth-policy.js";
import type { AccountView, ActivityPage, FeaturesView, NotificationsView, PairingRequest, TelegramStatus } from "./telegram.js";
import { t } from "../i18n.js";
import type { RuntimesFacts } from "../workspace/runtimes-facts.js";
import type { LogInfo } from "../workspace/exec-log.js";
import type { PlanDetail, PlanSession, PlanSummary } from "./plans.js";

/** What `inspect.logs` answers: whether new runs are being logged, the active workspace, and the logs kept so far, newest first. */
import type { TraceView } from "./trace-feed.js";
import type { CapItems, CapSnapshot, CapToolList } from "./capabilities-model.js";
import type { CapabilitySecretFacts } from "./capability-vscode.js";
import type { BrowserHub } from "./browser-hub.js";
export interface LogsFacts { enabled: boolean; /** The workspace this window has active (never shown); a log is "this workspace's" when its `workspace` equals it. */ currentWorkspace: string | null; /** Whether finished logs are removed automatically after `retentionMs`. */ autoCleanup: boolean; retentionMs: number; /** Whether new runs can be logged at all; `ok: false` carries why (the private folder could not be made or secured). Absent from an older host. */ storage?: { ok: boolean; reason?: string | undefined } | undefined; logs: LogInfo[] }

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
  browser?: { sessions?: number };
  /** How the local listener authenticates (`ingress.setLocalAuth`); absent when the gateway did not say. */
  localAuth?: LocalAuth;
}

export interface AgentRow {
  agentId: string;
  state: string;
  /** chatgpt-web: the provider's web chat the task is a conversation in. */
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

/** The sign-in of a web backend (its account) as the gateway reports it (no secrets: states and times only). The id is the backend id. */
export interface AccountRow {
  id: string;
  /** An interactive chat task can be started on this account (chatgpt-web; not gemini-web). */
  chat: boolean;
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

/** What `browser.status` reports: the mode private sessions start in and the open sessions. */
export interface BrowserStatus {
  /** The mode a private Camoufox session starts in when the caller names none. */
  privateHeadless?: boolean;
  agentHeadless?: boolean;
  sessions: { id: string; provider?: string | null; taskId?: string | null }[];
}

export interface WorkOverview {
  reviews: { id: string; description: string; head: string | null; mode: string; counts: Record<string, number>; reviewers: { started: number; collected: number; failed: number } }[];
  experiments: { id: string; name: string; metric: { name: string; direction: string }; baseSha: string; environment: { platform?: string; cpus?: number }; labels: { label: string; state: string; reason?: string; measured: number; expected: number; median: number | null; cv: number | null; patchFiles: number }[] }[];
}
/** One recorded edit, as the workspace host reports it to the editor user (paths and counts, never source text). */
export interface ChangeRow {
  id: string;
  /** The call that made the change: how the Activity page finds the changes of a call. */
  operationId?: string;
  tool: string;
  at: number;
  evidence: "verified" | "observed";
  state: string;
  caller: string;
  agentId?: string;
  files: { root: number; rootUri: string; path: string; kind: string; added: number; removed: number; dirty: boolean | null; saved: boolean; verified: boolean; tracked: boolean }[];
  filesOmitted?: number;
}

export interface DraftRow {
  id: string;
  caller: string;
  agent: { agentId: string; attempt: number | null } | null;
  root: number;
  expiresInMs: number;
  files: number;
  selectedFiles: number;
  own: number;
  other: number;
  review: number;
  unattributed: number;
}

export interface ChangesFacts {
  records: number;
  trackedFiles: number;
  trackedLines: number;
  recent: ChangeRow[];
  drafts: DraftRow[];
  /** The window's folders, to name the root of a row. */
  roots?: { index: number; name: string }[];
}

/** A host capability and why it is or is not available (the gateway's tool registry stays the authority over tools). */
export interface CapabilityRow {
  id: string;
  label: string;
  source: string;
  state: "available" | "degraded" | "unavailable" | "disabled";
  reason?: string;
}

export interface CapabilitiesFacts {
  rows: CapabilityRow[];
  parseCache: { hits: number; misses: number; parses: number; incremental: number; evictions: number; entries: number; retainedBytes: number } | null;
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

/** What the About page shows about the installed extension; assembled by the host, never from a gateway answer. */
export interface AboutFacts {
  extensionId: string;
  version: string;
  /** Short git hash the bundle was built from, or `unknown`. */
  commit: string;
  /** The checkout had uncommitted changes when it was built. */
  dirty: boolean;
  /** ISO timestamp of the build, or empty. */
  builtAt: string;
  repository: string;
  license: string;
  /** `vscode.version` of the editor the UI half runs in. */
  editorVersion: string;
}

export interface Features {
  remoteName: string | undefined;
  appName: string;
  uiKind: string;
  trusted: boolean;
  about?: AboutFacts | undefined;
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
  /** The stored output of a process: size and state only. */
  output?: { bytes: number; complete: boolean; capped: boolean; state: string } | null;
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
  trace?: TraceView | undefined;
  /** The Browser hub: profiles, sessions and the Camoufox program (`profiles.list`, `browser.sessions`); the error is why it could not be read. */
  browserHub?: BrowserHub | undefined;
  browserHubError?: string | undefined;
  accounts?: AccountRow[] | undefined;
  accountsError?: string | undefined;
  work?: WorkOverview | undefined;
  workError?: string | undefined;
  changes?: ChangesFacts | undefined;
  changesError?: string | undefined;
  capabilities?: CapabilitiesFacts | undefined;
  capabilitiesError?: string | undefined;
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
  /** The owner-created OAuth clients (`oauth.clients`); never holds a secret. */
  oauthClients?: ClientList | undefined;
  oauthClientsError?: string | undefined;
  /** Managed bearer tokens (`tokens.list`): metadata only, never a secret. */
  tokens?: TokenList | undefined;
  tokensError?: string | undefined;
  /** The last Test connection result of this editor session; dropped when the gateway detaches. */
  oauthTest?: OAuthTestResult | undefined;
  /** `auth.status`: the authentication policy and what each route accepts; the error is why it could not be read. */
  authPolicy?: AuthSnapshot | undefined;
  authPolicyError?: string | undefined;
  /** `managed.status`; the error is why it could not be read. */
  managed?: ManagedStatus | undefined;
  managedError?: string | undefined;
  /** `agents.managed.list`, asked only while managed agents are on. */
  managedAgents?: ManagedAgentPage | undefined;
  managedAgentsError?: string | undefined;
  /** `agents.managed.get` of the agent whose details are open. */
  managedDetail?: ManagedAgent | undefined;
  managedDetailError?: string | undefined;
  /** `managed.endpoint.list`: the model endpoints and the routing defaults; never holds a key or a header value. */
  endpoints?: EndpointsState | undefined;
  endpointsError?: string | undefined;
  /** What this editor knows of the secrets of the endpoints (secret storage keys it holds a value for, and what the last pushes could not do); never a value. */
  endpointSecrets?: { saved: readonly string[]; issues: readonly CredentialIssue[]; orphans?: readonly string[] } | undefined;
  /** `inspect.runtimes` of the workspace host; the error is why it could not be read. */
  runtimes?: RuntimesFacts | undefined;
  runtimesError?: string | undefined;
  /** `inspect.logs` of the workspace host: whether logging is on, and the logs of this window's runs (newest first). */
  logs?: LogsFacts | undefined;
  logsError?: string | undefined;
  /** `telegram.status`; the error is why it could not be read (never a token). */
  telegram?: TelegramStatus | undefined;
  telegramError?: string | undefined;
  /** `telegram.pairing.pending`: who asked to pair (display facts only; no code, no decision token). */
  telegramPending?: PairingRequest[] | undefined;
  telegramAccounts?: AccountView[] | undefined;
  telegramAccountsError?: string | undefined;
  telegramFeatures?: FeaturesView | undefined;
  telegramFeaturesError?: string | undefined;
  telegramNotifications?: NotificationsView | undefined;
  telegramNotificationsError?: string | undefined;
  /** The page of Telegram activity that was asked for; `before` is the cursor it was fetched with. */
  telegramActivity?: (ActivityPage & { before?: number }) | undefined;
  telegramActivityError?: string | undefined;
  /** The work plans of this workspace (`plans.call list` of the workspace host); the error is why they could not be read. */
  plans?: PlanSummary[] | undefined;
  plansError?: string | undefined;
  /** The plan whose details are open, read in one go (draft, ledger, history, lint, progress). */
  planDetail?: PlanDetail | undefined;
  planDetailError?: string | undefined;
  /** `plansession.list`: the main-agent sessions in Plan Mode. */
  planSessions?: PlanSession[] | undefined;
  planSessionsError?: string | undefined;
  approvals: { pending: Pending[]; history: ApprovalRecord[] };
  /** OAuth connections this window can review now (display-safe text only). */
  oauthPending?: PendingConsent[] | undefined;
  /** The Capabilities page: `capabilities.snapshot` and `capabilities.tools` (decoded and bounded), and which servers have a stored credential (names only). */
  capSnapshot?: CapSnapshot | undefined;
  capSnapshotError?: string | undefined;
  capTools?: CapToolList | undefined;
  capToolsError?: string | undefined;
  capItems?: CapItems | undefined;
  capItemsError?: string | undefined;
  capSecrets?: CapabilitySecretFacts | undefined;
  features: Features;
  now: number;
}

export const OK = "testing.iconPassed";
export const WARN = "list.warningForeground";
export const ERR = "list.errorForeground";

export const HEALTH: Record<Health, { icon: string; color?: string }> = {
  connected: { icon: "pass", color: OK },
  degraded: { icon: "warning", color: WARN },
  blocked: { icon: "error", color: ERR },
  inactive: { icon: "circle-outline" },
  unsupported: { icon: "circle-slash" },
  notConfigured: { icon: "gear" },
};

export function healthWord(h: Health): string {
  switch (h) {
    case "connected": return t("ui.models.connected");
    case "degraded": return t("ui.models.degraded");
    case "blocked": return t("ui.models.blocked");
    case "inactive": return t("ui.models.inactive");
    case "unsupported": return t("ui.models.unsupported");
    case "notConfigured": return t("ui.models.not_configured");
  }
}

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return t("ui.models.value_s", { value: s });
  if (s < 3600) return t("ui.models.value_m_value2_s", { value: Math.floor(s / 60), value2: s % 60 });
  return t("ui.models.value_h_value2_m", { value: Math.floor(s / 3600), value2: Math.floor((s % 3600) / 60) });
}

// ---------------------------------------------------------------- component health

export function gatewayHealth(s: Snapshot): { health: Health; detail: string } {
  switch (s.link.state) {
    case "attached": return { health: "connected", detail: `v${s.link.gatewayVersion}${s.link.owner ? ` ${t("ui.models.started_by_this_window")}` : ""}` };
    case "connecting": return { health: "degraded", detail: t("ui.models.starting") };
    case "reconnecting": return { health: "degraded", detail: t("ui.models.reconnecting_attempt", { attempt: s.link.attempt }) };
    case "stopped": return { health: "inactive", detail: t("ui.models.stopped") };
    case "failed": return { health: "blocked", detail: s.link.reason };
  }
}

export function workspaceHealth(s: Snapshot): { health: Health; detail: string } {
  const c = s.coordination;
  switch (c.state) {
    case "unknown": return { health: "degraded", detail: t("common.not_attached_to_the_gateway") };
    case "blocked": return { health: "blocked", detail: t("ui.models.blocked_reconcile_to_continue", { value: c.blockedReason ?? t("common.unknown") }) };
    case "transferring": return { health: "degraded", detail: t("ui.models.handing_off_to_another_window") };
    case "active": return c.role === "holder" ? { health: "connected", detail: t("ui.models.active_in_this_window") } : { health: "inactive", detail: c.holderLabel !== null ? t("ui.models.active_in", { holderLabel: c.holderLabel }) : t("ui.models.active_in_another_window") };
    default: return { health: "inactive", detail: t("ui.models.no_active_workspace") };
  }
}

export function nativeHealth(s: Snapshot): { health: Health; detail: string } {
  if (s.companion.state !== "connected") return { health: "degraded", detail: t("ui.models.companion", { state: s.companion.state }) };
  const n = s.companion.hello.native;
  return n.state === "loaded" ? { health: "connected", detail: t("ui.models.loaded_loaded", { loaded: n.version ?? "" }).trim() } : { health: "degraded", detail: t("ui.models.unavailable_the_editor_native_tools_still", { detail: n.reason ?? t("common.unknown") }) };
}

export function openaiHealth(nonNullable: NonNullable<Snapshot["openai"]>): { health: Health; detail: string } {
  if (!nonNullable.enabled) return nonNullable.hasCredential && nonNullable.tunnelId ? { health: "inactive", detail: t("ui.models.configured_but_disabled") } : { health: "notConfigured", detail: t("ui.models.no_tunnel_id_or_api_key") };
  if (nonNullable.blocker) return { health: "blocked", detail: nonNullable.blocker };
  switch (nonNullable.state) {
    case "connected": return { health: "connected", detail: t("ui.models.running_answered", { value: nonNullable.inFlight ?? 0, value2: nonNullable.completed ?? 0 }) };
    case "reconnecting": return { health: "degraded", detail: t("ui.models.retry_in_s", { value: nonNullable.lastError ?? t("ui.models.error"), value2: Math.round((nonNullable.nextRetryMs ?? 0) / 1000) }) };
    case "authFailed": return { health: "blocked", detail: t("ui.models.credentials_rejected_http_update_the_key", { http: nonNullable.rejectedStatus ?? "?" }) };
    case "connecting": return { health: "degraded", detail: t("ui.models.connecting") };
    default: return { health: "inactive", detail: t("ui.models.stopped") };
  }
}

const staleNote = (): string => t("ui.models.last_known_the_gateway_did_not");
const why = (n: { lastError?: string | undefined }): string => (n.lastError ? `: ${n.lastError}` : "");

export function cloudflareNamedHealth(c: NonNullable<Snapshot["cloudflare"]>): { health: Health; detail: string } {
  if (!c.namedEnabled) return c.hasNamedToken ? { health: "inactive", detail: t("ui.models.configured_but_disabled") } : { health: "notConfigured", detail: t("ui.models.no_tunnel_token") };
  if (c.blocker) return { health: "blocked", detail: c.blocker };
  const n = c.named;
  if (!n.configured) return { health: "degraded", detail: t("ui.models.starting") };
  const where = n.hostname ? ` (${n.hostname})` : "";
  const edge = n.edgeLocation ? t("ui.models.edge_edgelocation", { edgeLocation: n.edgeLocation }) : "";
  const stale = c.stale === true ? staleNote() : "";
  switch (n.state) {
    case "ready": return n.routesReady === false
      ? { health: "degraded", detail: `${t("ui.models.registered_waiting_for_the_route")}${where}${stale}` }
      : { health: "connected", detail: `${t("ui.models.ready")}${where}${edge}${stale}` };
    case "waiting_for_remote_config": return { health: "degraded", detail: `${t("ui.models.waiting_for_route")}${where}${t("ui.models.the_cloudflare_dashboard_needs_a_public")}${stale}` };
    case "connecting": return { health: "degraded", detail: `${t("ui.models.connecting")}${where}${stale}` };
    case "retrying": return { health: "degraded", detail: `${t("ui.models.retrying")}${where}${why(n)}${stale}` };
    case "auth_failed": return { health: "blocked", detail: `${t("ui.models.cloudflare_refused_the_tunnel_token")}${where}${why(n)}${t("ui.models.replace_it")}${stale}` };
    case "failed": return { health: "blocked", detail: `${t("ui.models.failed")}${where}${why(n)}${stale}` };
    case "stopping": return { health: "degraded", detail: `${t("ui.models.stopping")}${where}${stale}` };
    case "stopped": return { health: "inactive", detail: `${t("ui.models.stopped")}${stale}` };
    default: return { health: "degraded", detail: `${n.state ?? t("common.unknown")}${where}${stale}` };
  }
}

export function cloudflareQuickHealth(c: NonNullable<Snapshot["cloudflare"]>): { health: Health; detail: string } {
  const q = c.quick;
  if (!q.configured) return c.quickBlocker ? { health: "blocked", detail: c.quickBlocker } : { health: "inactive", detail: t("ui.models.not_running") };
  const stale = c.stale === true ? staleNote() : "";
  switch (q.state) {
    case "ready": return q.routesReady === false
      ? { health: "degraded", detail: `${t("ui.models.registered_waiting_for_the_route")}${stale}` }
      : { health: "connected", detail: (q.url ? `${q.url}${t("ui.models.anyone_with_the_url_and_token")}` : t("ui.models.ready")) + stale };
    case "retrying": return { health: "degraded", detail: `${t("ui.models.retrying")}${why(q)}${stale}` };
    case "auth_failed": return { health: "blocked", detail: `${t("ui.models.cloudflare_refused_the_connector")}${why(q)}${stale}` };
    case "failed": return { health: "blocked", detail: `${t("ui.models.failed")}${why(q)}${stale}` };
    case "stopped": return { health: "inactive", detail: t("ui.models.stopped") };
    default: return { health: "degraded", detail: `${(q.state ?? "starting").replace(/_/g, " ")}${stale}` };
  }
}

/** Local MCP HTTP: off is a normal state, never an error. */
export function localHttpHealth(s: Snapshot, info: GatewayInfo | undefined): { health: Health; detail: string } {
  const lh = s.localHttp;
  const actual = lh?.actual ?? info?.localHttp;
  if (lh && !lh.enabled && actual?.enabled !== true) return { health: "inactive", detail: t("ui.models.off_turn_it_on_with_codemcp") };
  if (lh && lh.enabled && actual?.error) return { health: "blocked", detail: t("ui.models.could_not_turn_on", { error: actual.error }) };
  if (lh && lh.enabled && actual?.enabled !== true) return { health: "degraded", detail: lh.stale === true ? `${t("ui.models.not_applied_yet")}${staleNote()}` : t("ui.models.turning_on") };
  if (!lh && info && info.localHttp?.enabled !== true && info.bindAddress === null) return { health: "inactive", detail: t("ui.models.off_no_listening_socket_and_no") };
  if (info) return { health: "connected", detail: `${t("ui.models.versions_tools_recent_calls_not_ok", { value: info.bindAddress ?? actual?.url ?? "loopback", versions: info.mcpVersions.join(", "), toolCount: info.toolCount, errors: info.metrics.errors, total: info.metrics.total })}${lh?.stale === true ? staleNote() : ""}` };
  if (actual?.enabled === true) return { health: "connected", detail: `${t("ui.models.on")}${lh?.stale === true ? staleNote() : ""}` };
  return { health: "degraded", detail: t("ui.models.no_facts_from_the_gateway") };
}

export function browserHealth(info: GatewayInfo | undefined): { health: Health; detail: string } {
  if (!info) return { health: "degraded", detail: t("ui.models.gateway_facts_unavailable") };
  return { health: "connected", detail: t("ui.models.camoufox_open_sessions", { sessions: info.browser?.sessions ?? 0 }) };
}

export interface SkillRow { name: string; description: string; scope: string; /** Folder of a project skill in a multi-root workspace. */ root?: number; rootName?: string; location: string; shadows: string[]; userInvocable: boolean; disableModelInvocation: boolean }
export interface MemoryRow { id: string; scope: string; kind: string; text: string; source: string; principal: string; confidence: number; verified: boolean; createdAtUnixMs: number; /** The folder whose own store holds it, and that store; absent for workspace memory. */ project?: string; store?: string }

// ---------------------------------------------------------------- diagnostics

export type CheckId = "editor" | "workspaceHost" | "native" | "gateway" | "overall" | "mcp" | "workspace" | "trust" | "openai" | "cloudflareNamed" | "cloudflareQuick" | "browser";

export interface Check {
  id: CheckId;
  name: string;
  health: Health;
  detail: string;
}

/** Everything the former CLI doctor would say, from live state. */
export function diagnosticsChecks(st: UiState): Check[] {
  const s = st.snapshot;
  const f = st.features;
  const c: Check[] = [];
  const where = f.remoteName ? t("ui.models.remote_remotename", { remoteName: f.remoteName }) : t("common.local");
  c.push({ id: "editor", name: t("ui.models.editor"), health: "connected", detail: t("ui.models.ui_host_window", { appName: f.appName, uiKind: f.uiKind, where }) });
  if (s.companion.state === "connected") {
    const h = s.companion.hello;
    c.push({ id: "workspaceHost", name: t("ui.models.workspace_host"), health: "connected", detail: t("ui.models.component_protocol_v", { value: h.remoteName ?? t("common.local"), platform: h.platform, arch: h.arch, componentVersion: h.componentVersion, protocolVersion: h.protocolVersion }) });
  } else c.push({ id: "workspaceHost", name: t("ui.models.workspace_host"), health: s.companion.state === "connecting" ? "degraded" : "blocked", detail: s.companion.state === "connecting" ? t("ui.models.connecting") : `${s.companion.state}: ${s.companion.reason}` });
  const n = nativeHealth(s);
  c.push({ id: "native", name: t("ui.models.native_module"), ...n });
  const g = gatewayHealth(s);
  c.push({ id: "gateway", name: t("ui.models.gateway_ipc"), ...g });
  c.push({ id: "overall", name: t("ui.models.overall"), health: computeOverall(s).severity === "ok" ? "connected" : computeOverall(s).severity === "error" ? "blocked" : "degraded", detail: computeOverall(s).label });
  c.push(st.info || s.localHttp
    ? { id: "mcp", name: t("ui.models.mcp_endpoint"), ...localHttpHealth(s, st.info) }
    : { id: "mcp", name: t("ui.models.mcp_endpoint"), health: g.health === "connected" ? "degraded" : "inactive", detail: st.infoError ?? t("ui.models.no_facts_from_the_gateway") });
  const w = workspaceHealth(s);
  c.push({ id: "workspace", name: t("common.active_workspace"), ...w });
  c.push({ id: "trust", name: t("ui.models.workspace_trust"), health: f.trusted ? "connected" : "blocked", detail: f.trusted ? t("ui.models.trusted") : t("ui.models.untrusted_commands_and_edits_are_disabled") });
  if (s.openai) c.push({ id: "openai", name: t("common.openai_tunnel"), ...openaiHealth(s.openai) });
  if (s.cloudflare) {
    c.push({ id: "cloudflareNamed", name: t("common.cloudflare_named_tunnel"), ...cloudflareNamedHealth(s.cloudflare) });
    c.push({ id: "cloudflareQuick", name: t("ui.models.cloudflare_quick_tunnel"), ...cloudflareQuickHealth(s.cloudflare) });
  }
  c.push({ id: "browser", name: t("ui.models.browser_tools"), ...browserHealth(st.info) });
  return c;
}

/** Expected fallbacks for degraded or unsupported parts, in plain words. */
export function fallbacks(checks: Check[]): string[] {
  const out: string[] = [];
  for (const k of checks) {
    if (k.id === "native" && k.health !== "connected") out.push(t("ui.models.without_the_native_module_memory_and"));
  }
  return [...new Set(out)];
}



/** Plain-text report for “Copy Diagnostics”: facts only; sanitized, never any token, key, URL query or local path. */
export function diagnosticsText(st: UiState): string {
  const lines = [t("ui.models.codemcp_diagnostics"), ...diagnosticsChecks(st).map((k) => `- ${k.name}: ${healthWord(k.health)} — ${k.detail}`)];
  const fb = fallbacks(diagnosticsChecks(st));
  if (fb.length) lines.push("", t("ui.models.expected_fallbacks"), ...fb.map((item) => `- ${item}`));
  return redactReport(lines.join("\n"));
}

/** The facts of the About page, as label/value rows. Shared by the page and “Copy About info”; nothing here is secret or a path. */
export function aboutRows(st: UiState): { k: string; v: string }[] {
  const s = st.snapshot;
  const f = st.features;
  const a = f.about;
  const rows: { k: string; v: string }[] = [];
  const version = a?.version ?? s.componentVersion;
  rows.push({ k: t("ui.models.extension"), v: a?.extensionId ?? "codemcp" }, { k: t("common.version"), v: version });
  if (a) {
    rows.push({ k: t("ui.models.commit"), v: a.commit === "unknown" ? t("common.unknown_2") : a.dirty ? t("ui.models.built_with_uncommitted_changes", { commit: a.commit }) : a.commit });
    if (a.builtAt !== "") rows.push({ k: t("ui.models.built"), v: a.builtAt });
  }
  rows.push({ k: t("ui.models.protocol_2"), v: `v${s.protocolVersion}` });
  const where = f.remoteName ? t("ui.models.remote_remotename", { remoteName: f.remoteName }) : t("common.local");
  rows.push({ k: t("ui.models.editor"), v: t("ui.models.ui_host_window", { appName: a?.editorVersion ? `${f.appName} ${a.editorVersion}` : f.appName, uiKind: f.uiKind, where }) });
  if (s.companion.state === "connected") {
    const h = s.companion.hello;
    rows.push({ k: t("ui.models.workspace_host"), v: t("ui.models.component", { value: h.remoteName ?? t("common.local"), platform: h.platform, arch: h.arch, componentVersion: h.componentVersion }) });
  } else rows.push({ k: t("ui.models.workspace_host"), v: s.companion.state === "connecting" ? t("ui.models.connecting") : `${s.companion.state}: ${s.companion.reason}` });
  const n = nativeHealth(s);
  rows.push({ k: t("ui.models.native_module"), v: n.detail });
  rows.push({ k: t("common.gateway"), v: st.info ? t("ui.models.protocol", { version: st.info.version, protocolVersion: st.info.protocolVersion }) : st.infoError ?? t("ui.models.no_facts_from_the_gateway") });
  if (a?.license) rows.push({ k: t("ui.models.license"), v: a.license });
  if (a?.repository) rows.push({ k: t("ui.models.repository"), v: a.repository });
  return rows;
}

/** True when the gateway answered with a version other than this extension's: the components must match exactly. */
export const gatewayVersionMismatch = (st: UiState): boolean => st.info !== undefined && st.info.version !== (st.features.about?.version ?? st.snapshot.componentVersion);

/** Plain-text report for “Copy About info”, for bug reports. */
export function aboutText(st: UiState): string {
  const repo = t("ui.models.repository");
  return [t("ui.models.codemcp"), ...aboutRows(st).map((r) => `- ${r.k}: ${r.k === repo ? r.v : redactReport(r.v)}`)].join("\n");
}

/** Keeps line structure; URLs shrink to scheme and host, local paths and long token-like strings are removed. */
export function redactReport(text: string): string {
  return text
    .replace(/(https?:\/\/[^\s/?#]+)[^\s]*/g, "$1")
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s'"`<>|:*?\\/]+[\\/])+[^\s'"`<>|:*?\\/]*/g, "<path>")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "<redacted>");
}
