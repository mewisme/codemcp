// Facts about CodeMCP's components as the sidebar, the Control Center and the diagnostics report need them. No VS Code imports: everything here is
// derived from real state (nothing is assumed healthy), and unit-tested.
import type { Snapshot } from "./status.js";
import { computeOverall } from "./status.js";
import type { ManagedAgent, ManagedAgentPage, ManagedStatus } from "./managed.js";
import type { ClientList, GrantPage, LocalAuth, OAuthStatus, OAuthTestResult } from "./oauth.js";
import type { AccountView, ActivityPage, FeaturesView, NotificationsView, PairingRequest, TelegramStatus } from "./telegram.js";
import { tr } from "../i18n.js";
import type { RuntimesFacts } from "../workspace/runtimes-facts.js";
import type { LogInfo } from "../workspace/exec-log.js";

/** What `inspect.logs` answers: whether new runs are being logged, the active workspace, and the logs kept so far, newest first. */
import type { TraceView } from "./trace-feed.js";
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
  files: { root: number; path: string; kind: string; added: number; removed: number; dirty: boolean | null; saved: boolean; verified: boolean; tracked: boolean }[];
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
  /** API feature detection results: `present`, `absent`, or a note. */
  api: Record<string, string>;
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
  browser?: BrowserStatus | undefined;
  providers?: ProviderRow[] | undefined;
  providersError?: string | undefined;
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
  approvals: { pending: Pending[]; history: ApprovalRecord[] };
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
    case "connected": return tr("connected");
    case "degraded": return tr("degraded");
    case "blocked": return tr("blocked");
    case "inactive": return tr("inactive");
    case "unsupported": return tr("unsupported");
    case "notConfigured": return tr("not configured");
  }
}

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return tr("{0}s", s);
  if (s < 3600) return tr("{0}m {1}s", Math.floor(s / 60), s % 60);
  return tr("{0}h {1}m", Math.floor(s / 3600), Math.floor((s % 3600) / 60));
}

// ---------------------------------------------------------------- component health

export function gatewayHealth(s: Snapshot): { health: Health; detail: string } {
  switch (s.link.state) {
    case "attached": return { health: "connected", detail: `v${s.link.gatewayVersion}${s.link.owner ? ` ${tr("(started by this window)")}` : ""}` };
    case "connecting": return { health: "degraded", detail: tr("starting") };
    case "reconnecting": return { health: "degraded", detail: tr("reconnecting, attempt {0}", s.link.attempt) };
    case "stopped": return { health: "inactive", detail: tr("stopped") };
    case "failed": return { health: "blocked", detail: s.link.reason };
  }
}

export function workspaceHealth(s: Snapshot): { health: Health; detail: string } {
  const c = s.coordination;
  switch (c.state) {
    case "unknown": return { health: "degraded", detail: tr("not attached to the gateway") };
    case "blocked": return { health: "blocked", detail: tr("blocked ({0}): reconcile to continue", c.blockedReason ?? tr("unknown")) };
    case "transferring": return { health: "degraded", detail: tr("handing off to another window") };
    case "active": return c.role === "holder" ? { health: "connected", detail: tr("active in this window") } : { health: "inactive", detail: c.holderLabel !== null ? tr("active in {0}", c.holderLabel) : tr("active in another window") };
    default: return { health: "inactive", detail: tr("no active workspace") };
  }
}

export function nativeHealth(s: Snapshot): { health: Health; detail: string } {
  if (s.companion.state !== "connected") return { health: "degraded", detail: tr("companion {0}", s.companion.state) };
  const n = s.companion.hello.native;
  return n.state === "loaded" ? { health: "connected", detail: tr("loaded {0}", n.version ?? "").trim() } : { health: "degraded", detail: tr("unavailable: {0}; the editor-native tools still work, memory and agents do not", n.reason ?? tr("unknown")) };
}

export function openaiHealth(t: NonNullable<Snapshot["openai"]>): { health: Health; detail: string } {
  if (!t.enabled) return t.hasCredential && t.tunnelId ? { health: "inactive", detail: tr("configured but disabled") } : { health: "notConfigured", detail: tr("no tunnel ID or API key") };
  if (t.blocker) return { health: "blocked", detail: t.blocker };
  switch (t.state) {
    case "connected": return { health: "connected", detail: tr("{0} running, {1} answered", t.inFlight ?? 0, t.completed ?? 0) };
    case "reconnecting": return { health: "degraded", detail: tr("{0}; retry in {1}s", t.lastError ?? tr("error"), Math.round((t.nextRetryMs ?? 0) / 1000)) };
    case "authFailed": return { health: "blocked", detail: tr("credentials rejected (HTTP {0}): update the key", t.rejectedStatus ?? "?") };
    case "connecting": return { health: "degraded", detail: tr("connecting") };
    default: return { health: "inactive", detail: tr("stopped") };
  }
}

const staleNote = (): string => tr(" (last known: the gateway did not answer)");
const why = (n: { lastError?: string | undefined }): string => (n.lastError ? `: ${n.lastError}` : "");

export function cloudflareNamedHealth(c: NonNullable<Snapshot["cloudflare"]>): { health: Health; detail: string } {
  if (!c.namedEnabled) return c.hasNamedToken ? { health: "inactive", detail: tr("configured but disabled") } : { health: "notConfigured", detail: tr("no tunnel token") };
  if (c.blocker) return { health: "blocked", detail: c.blocker };
  const n = c.named;
  if (!n.configured) return { health: "degraded", detail: tr("starting") };
  const where = n.hostname ? ` (${n.hostname})` : "";
  const edge = n.edgeLocation ? tr(", edge {0}", n.edgeLocation) : "";
  const stale = c.stale === true ? staleNote() : "";
  switch (n.state) {
    case "ready": return n.routesReady === false
      ? { health: "degraded", detail: `${tr("registered, waiting for the route")}${where}${stale}` }
      : { health: "connected", detail: `${tr("ready")}${where}${edge}${stale}` };
    case "waiting_for_remote_config": return { health: "degraded", detail: `${tr("waiting for route")}${where}${tr(": the Cloudflare Dashboard needs a public hostname route for this tunnel (any HTTP service value is accepted; it is never contacted)")}${stale}` };
    case "connecting": return { health: "degraded", detail: `${tr("connecting")}${where}${stale}` };
    case "retrying": return { health: "degraded", detail: `${tr("retrying")}${where}${why(n)}${stale}` };
    case "auth_failed": return { health: "blocked", detail: `${tr("Cloudflare refused the tunnel token")}${where}${why(n)}${tr(": replace it")}${stale}` };
    case "failed": return { health: "blocked", detail: `${tr("failed")}${where}${why(n)}${stale}` };
    case "stopping": return { health: "degraded", detail: `${tr("stopping")}${where}${stale}` };
    case "stopped": return { health: "inactive", detail: `${tr("stopped")}${stale}` };
    default: return { health: "degraded", detail: `${n.state ?? tr("unknown")}${where}${stale}` };
  }
}

export function cloudflareQuickHealth(c: NonNullable<Snapshot["cloudflare"]>): { health: Health; detail: string } {
  const q = c.quick;
  if (!q.configured) return { health: "inactive", detail: tr("not running") };
  const stale = c.stale === true ? staleNote() : "";
  switch (q.state) {
    case "ready": return q.routesReady === false
      ? { health: "degraded", detail: `${tr("registered, waiting for the route")}${stale}` }
      : { health: "connected", detail: (q.url ? `${q.url}${tr(" — anyone with the URL and token can read")}` : tr("ready")) + stale };
    case "retrying": return { health: "degraded", detail: `${tr("retrying")}${why(q)}${stale}` };
    case "auth_failed": return { health: "blocked", detail: `${tr("Cloudflare refused the connector")}${why(q)}${stale}` };
    case "failed": return { health: "blocked", detail: `${tr("failed")}${why(q)}${stale}` };
    case "stopped": return { health: "inactive", detail: tr("stopped") };
    default: return { health: "degraded", detail: `${(q.state ?? "starting").replace(/_/g, " ")}${stale}` };
  }
}

/** Local MCP HTTP: off is a normal state, never an error. */
export function localHttpHealth(s: Snapshot, info: GatewayInfo | undefined): { health: Health; detail: string } {
  const lh = s.localHttp;
  const actual = lh?.actual ?? info?.localHttp;
  if (lh && !lh.enabled && actual?.enabled !== true) return { health: "inactive", detail: tr("Off (turn it on with codemcp.localHttp.enabled): no listening socket and no token") };
  if (lh && lh.enabled && actual?.error) return { health: "blocked", detail: tr("could not turn on: {0}", actual.error) };
  if (lh && lh.enabled && actual?.enabled !== true) return { health: "degraded", detail: lh.stale === true ? `${tr("not applied yet")}${staleNote()}` : tr("turning on") };
  if (!lh && info && info.localHttp?.enabled !== true && info.bindAddress === null) return { health: "inactive", detail: tr("Off: no listening socket and no token") };
  if (info) return { health: "connected", detail: `${tr("{0}; versions {1}; {2} tools; {3}/{4} recent calls not ok", info.bindAddress ?? actual?.url ?? "loopback", info.mcpVersions.join(", "), info.toolCount, info.metrics.errors, info.metrics.total)}${lh?.stale === true ? staleNote() : ""}` };
  if (actual?.enabled === true) return { health: "connected", detail: `${tr("on")}${lh?.stale === true ? staleNote() : ""}` };
  return { health: "degraded", detail: tr("no facts from the gateway") };
}

export function browserHealth(info: GatewayInfo | undefined): { health: Health; detail: string } {
  if (!info) return { health: "degraded", detail: tr("gateway facts unavailable") };
  const b = info.browser;
  if (b.backend === "external") {
    if (b.external.state !== "available") return { health: "unsupported", detail: b.external.reason ?? tr("the installed browser you chose is not usable; browser tools are unavailable, everything else works") };
    return { health: "connected", detail: tr("installed browser you chose, {0} open session(s)", b.sessions) };
  }
  return { health: "inactive", detail: tr("Integrated Browser (the editor's own tab); it is checked when a tool first opens a tab, {0} open session(s)", b.sessions) };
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
  const where = f.remoteName ? tr("remote ({0})", f.remoteName) : tr("local");
  c.push({ name: tr("Editor"), health: "connected", detail: tr("{0}, UI host {1}, window {2}", f.appName, f.uiKind, where) });
  if (s.companion.state === "connected") {
    const h = s.companion.hello;
    c.push({ name: tr("Workspace host"), health: "connected", detail: tr("{0} {1}-{2}, component {3}, protocol v{4}", h.remoteName ?? tr("local"), h.platform, h.arch, h.componentVersion, h.protocolVersion) });
  } else c.push({ name: tr("Workspace host"), health: s.companion.state === "connecting" ? "degraded" : "blocked", detail: s.companion.state === "connecting" ? tr("connecting") : `${s.companion.state}: ${s.companion.reason}` });
  const n = nativeHealth(s);
  c.push({ name: tr("Native module"), ...n });
  const g = gatewayHealth(s);
  c.push({ name: tr("Gateway IPC"), ...g });
  c.push({ name: tr("Overall"), health: computeOverall(s).severity === "ok" ? "connected" : computeOverall(s).severity === "error" ? "blocked" : "degraded", detail: computeOverall(s).label });
  c.push(st.info || s.localHttp
    ? { name: tr("MCP endpoint"), ...localHttpHealth(s, st.info) }
    : { name: tr("MCP endpoint"), health: g.health === "connected" ? "degraded" : "inactive", detail: st.infoError ?? tr("no facts from the gateway") });
  const w = workspaceHealth(s);
  c.push({ name: tr("Active workspace"), ...w });
  c.push({ name: tr("Workspace trust"), health: f.trusted ? "connected" : "blocked", detail: f.trusted ? tr("trusted") : tr("untrusted: commands and edits are disabled") });
  if (s.openai) c.push({ name: tr("OpenAI tunnel"), ...openaiHealth(s.openai) });
  if (s.cloudflare) {
    c.push({ name: tr("Cloudflare Named Tunnel"), ...cloudflareNamedHealth(s.cloudflare) });
    c.push({ name: tr("Cloudflare Quick Tunnel"), ...cloudflareQuickHealth(s.cloudflare) });
  }
  c.push({ name: tr("Browser tools"), ...browserHealth(st.info) });
  for (const [k, v] of Object.entries(f.api).sort()) {
    c.push({ name: tr("Editor API: {0}", k), health: v === "present" ? "connected" : "unsupported", detail: v });
  }
  return c;
}

/** Expected fallbacks for degraded or unsupported parts, in plain words. */
export function fallbacks(checks: Check[]): string[] {
  const out: string[] = [];
  for (const k of checks) {
    if (k.name === tr("Native module") && k.health !== "connected") out.push(tr("Without the native module, memory and chat tasks are unavailable; file, search, editing, git and command tools still work."));
    if (k.name === tr("Browser tools") && k.health === "unsupported") out.push(tr("Without a usable browser backend, browser tools return an explicit error; there is no automatic fallback and nothing else is affected."));
    if (k.name === tr("Editor API: {0}", "integratedBrowser") && k.health !== "connected") out.push(tr("The Integrated Browser is reached through VS Code's public browser debug type; when it is missing (the built-in feature is disabled by policy or this VS Code is too old) the adapter reports Unavailable and an installed browser is only used when you choose one in Settings."));
  }
  return [...new Set(out)];
}



/** Plain-text report for “Copy Diagnostics”: facts only; sanitized, never any token, key, URL query or local path. */
export function diagnosticsText(st: UiState): string {
  const lines = [tr("CodeMCP diagnostics"), ...diagnosticsChecks(st).map((k) => `- ${k.name}: ${healthWord(k.health)} — ${k.detail}`)];
  const fb = fallbacks(diagnosticsChecks(st));
  if (fb.length) lines.push("", tr("Expected fallbacks:"), ...fb.map((t) => `- ${t}`));
  return redactReport(lines.join("\n"));
}

/** The facts of the About page, as label/value rows. Shared by the page and “Copy About info”; nothing here is secret or a path. */
export function aboutRows(st: UiState): { k: string; v: string }[] {
  const s = st.snapshot;
  const f = st.features;
  const a = f.about;
  const rows: { k: string; v: string }[] = [];
  const version = a?.version ?? s.componentVersion;
  rows.push({ k: tr("Extension"), v: a?.extensionId ?? "codemcp" }, { k: tr("Version"), v: version });
  if (a) {
    rows.push({ k: tr("Commit"), v: a.commit === "unknown" ? tr("Unknown") : a.dirty ? tr("{0} (built with uncommitted changes)", a.commit) : a.commit });
    if (a.builtAt !== "") rows.push({ k: tr("Built"), v: a.builtAt });
  }
  rows.push({ k: tr("Protocol"), v: `v${s.protocolVersion}` });
  const where = f.remoteName ? tr("remote ({0})", f.remoteName) : tr("local");
  rows.push({ k: tr("Editor"), v: tr("{0}, UI host {1}, window {2}", a?.editorVersion ? `${f.appName} ${a.editorVersion}` : f.appName, f.uiKind, where) });
  if (s.companion.state === "connected") {
    const h = s.companion.hello;
    rows.push({ k: tr("Workspace host"), v: tr("{0} {1}-{2}, component {3}", h.remoteName ?? tr("local"), h.platform, h.arch, h.componentVersion) });
  } else rows.push({ k: tr("Workspace host"), v: s.companion.state === "connecting" ? tr("connecting") : `${s.companion.state}: ${s.companion.reason}` });
  const n = nativeHealth(s);
  rows.push({ k: tr("Native module"), v: n.detail });
  rows.push({ k: tr("Gateway"), v: st.info ? tr("{0} (protocol {1})", st.info.version, st.info.protocolVersion) : st.infoError ?? tr("no facts from the gateway") });
  if (a?.license) rows.push({ k: tr("License"), v: a.license });
  if (a?.repository) rows.push({ k: tr("Repository"), v: a.repository });
  return rows;
}

/** True when the gateway answered with a version other than this extension's: the components must match exactly. */
export const gatewayVersionMismatch = (st: UiState): boolean => st.info !== undefined && st.info.version !== (st.features.about?.version ?? st.snapshot.componentVersion);

/** Plain-text report for “Copy About info”, for bug reports. */
export function aboutText(st: UiState): string {
  const repo = tr("Repository");
  return [tr("CodeMCP"), ...aboutRows(st).map((r) => `- ${r.k}: ${r.k === repo ? r.v : redactReport(r.v)}`)].join("\n");
}

/** Keeps line structure; URLs shrink to scheme and host, local paths and long token-like strings are removed. */
export function redactReport(text: string): string {
  return text
    .replace(/(https?:\/\/[^\s/?#]+)[^\s]*/g, "$1")
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s'"`<>|:*?\\/]+[\\/])+[^\s'"`<>|:*?\\/]*/g, "<path>")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "<redacted>");
}
