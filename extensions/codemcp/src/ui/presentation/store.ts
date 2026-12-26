// The facts every view shows, fetched once and shared. A topic is fetched only while something that shows it is visible; a
// result is applied only if nothing newer was asked for and the gateway is still the one it was asked of; listeners hear about
// a topic only when its content really changed. When the gateway detaches, everything fetched from it is dropped at once, so no
// view can keep showing a state that is no longer true.
import { parseHub, type BrowserHub } from "../browser-hub.js";
import { t } from "../../i18n.js";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { redactReport } from "../models.js";
import { parseEndpoints } from "../backends.js";
import type { CredentialIssue } from "../endpoint-credentials.js";
import { PAGE_LIMIT, parseManagedAgent, parseManagedAgentPage, parseManagedStatus } from "../managed.js";
import { parseClientList, parseGrantPage, parseOAuthStatus, PAGE_SIZE, type OAuthTestResult } from "../oauth.js";
import { parseAuthSnapshot } from "../auth-policy.js";
import { parseTokenList } from "../tokens.js";
import { ACTIVITY_PAGE, TelegramClient } from "../telegram.js";
import { loadPlanDetail, parsePlanList, parseSessions } from "../plans.js";
import { parseSnapshot, readTools, parseItems, type CapItems, type CapSnapshot, type CapToolList } from "../capabilities-model.js";
import type { AgentRow, BrowserStatus, Features, GatewayApproval, GatewayInfo, CapabilitiesFacts, ChangesFacts, LogsFacts, MemoryRow, OperationView, OperationsFacts, PolicyFacts, AccountRow, SkillRow, UiState, WorkOverview, ApprovalRecord, Pending } from "../models.js";
import type { Snapshot } from "../status.js";
import type { TraceView } from "../trace-feed.js";
import type { RuntimesFacts } from "../../workspace/runtimes-facts.js";

export type Topic = "info" | "accounts" | "agents" | "work" | "changes" | "capabilities" | "trace" | "skills" | "memory" | "operations" | "policy" | "approvals" | "oauth" | "oauthGrants" | "oauthClients" | "tokens" | "authPolicy" | "managed" | "managedDetail" | "endpoints" | "runtimes" | "browserHub" | "logs" | "telegram" | "telegramAccounts" | "telegramFeatures" | "telegramNotifications" | "telegramActivity" | "plans" | "planDetail" | "planSessions" | "capSnapshot" | "capTools" | "capItems";
export const TOPICS: readonly Topic[] = ["info", "accounts", "agents", "work", "changes", "capabilities", "trace", "skills", "memory", "operations", "policy", "approvals", "oauth", "oauthGrants", "oauthClients", "tokens", "authPolicy", "managed", "managedDetail", "endpoints", "runtimes", "browserHub", "logs", "telegram", "telegramAccounts", "telegramFeatures", "telegramNotifications", "telegramActivity", "plans", "planDetail", "planSessions", "capSnapshot", "capTools", "capItems"];
/** The topics that ask the gateway for Telegram facts (the gateway pushes `telegram.changed` when they may have changed). */
export const TELEGRAM_TOPICS: readonly Topic[] = ["telegram", "telegramAccounts", "telegramFeatures", "telegramNotifications", "telegramActivity"];
/** How often a visible topic is asked again (milliseconds). Nothing is polled while nothing shows it. */
export const CADENCE: Record<Topic, number> = { agents: 3000, accounts: 5000, info: 5000, work: 5000, changes: 3000, capabilities: 15000, trace: 60000, skills: 15000, memory: 15000, operations: 3000, policy: 15000, approvals: 5000, oauth: 5000, oauthGrants: 5000, oauthClients: 5000, tokens: 5000, authPolicy: 5000, managed: 5000, managedDetail: 3000, endpoints: 2000, runtimes: 3000, browserHub: 3000, logs: 3000, telegram: 5000, telegramAccounts: 5000, telegramFeatures: 15000, telegramNotifications: 15000, telegramActivity: 5000, plans: 4000, planDetail: 3000, planSessions: 4000, capSnapshot: 5000, capTools: 15000, capItems: 15000 };

export interface StoreDeps {
  snapshot(): Snapshot;
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The downloaded programs this half owns (Camoufox); their rows join the workspace host's on the Runtimes page. */
  localAssets?(): Promise<{ assets: RuntimesFacts["assets"]; pending: RuntimesFacts["pending"] }>;
  identity(): string | undefined;
  approvals(): { pending: Pending[]; history: ApprovalRecord[] };
  features(): Features;
  /** The live Activity feed (its own stream; nothing is fetched for it here). */
  trace?(): TraceView | undefined;
  /** The Activity page became visible or hidden: the feed subscribes only while it is shown. */
  traceVisible?(visible: boolean): void;
  /** What this editor knows of the endpoint secrets (never a value): the keys it holds and the pushes that failed. */
  oauthPending?(): UiState["oauthPending"];
  capabilitySecrets?(): UiState["capSecrets"];
  endpointSecrets?(): { saved: readonly string[]; issues: readonly CredentialIssue[] };
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  log(line: string): void;
}

const err = (e: unknown): string => redactReport(sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed")));

type Data = {
  info?: GatewayInfo; infoError?: string;
  accounts?: AccountRow[]; accountsError?: string;
  browserHub?: BrowserHub; browserHubError?: string;
  agents?: AgentRow[]; agentsError?: string;
  work?: WorkOverview; workError?: string;
  changes?: ChangesFacts; changesError?: string;
  capSnapshot?: CapSnapshot; capSnapshotError?: string; capTools?: CapToolList; capToolsError?: string; capItems?: CapItems; capItemsError?: string;
  capabilities?: CapabilitiesFacts; capabilitiesError?: string;
  skills?: { list: SkillRow[]; problems: { location: string; reason: string }[] }; skillsError?: string;
  memory?: MemoryRow[]; memoryError?: string;
  operations?: OperationsFacts; operationsError?: string;
  policy?: PolicyFacts; policyError?: string;
  gatewayApprovals?: GatewayApproval[]; gatewayApprovalsError?: string;
  oauth?: UiState["oauth"]; oauthError?: string;
  oauthGrants?: UiState["oauthGrants"]; oauthGrantsError?: string;
  oauthClients?: UiState["oauthClients"]; oauthClientsError?: string;
  tokens?: UiState["tokens"]; tokensError?: string;
  authPolicy?: UiState["authPolicy"]; authPolicyError?: string;
  oauthTest?: OAuthTestResult;
  managed?: UiState["managed"]; managedError?: string;
  managedAgents?: UiState["managedAgents"]; managedAgentsError?: string;
  managedDetail?: UiState["managedDetail"]; managedDetailError?: string;
  endpoints?: UiState["endpoints"]; endpointsError?: string;
  runtimes?: UiState["runtimes"]; runtimesError?: string;
  logs?: LogsFacts; logsError?: string;
  telegram?: UiState["telegram"]; telegramPending?: UiState["telegramPending"]; telegramError?: string;
  telegramAccounts?: UiState["telegramAccounts"]; telegramAccountsError?: string;
  telegramFeatures?: UiState["telegramFeatures"]; telegramFeaturesError?: string;
  telegramNotifications?: UiState["telegramNotifications"]; telegramNotificationsError?: string;
  telegramActivity?: UiState["telegramActivity"]; telegramActivityError?: string;
  plans?: UiState["plans"]; plansError?: string;
  planDetail?: UiState["planDetail"]; planDetailError?: string;
  planSessions?: UiState["planSessions"]; planSessionsError?: string;
};

/** Operations are read in pages of this size, at most this many per refresh. */
const OPERATIONS_PAGE = 200;
const OPERATIONS_MAX_PAGES = 10;

export class PresentationStore {
  private data: Data = {};
  private readonly sig = new Map<Topic, string>();
  private readonly ticket = new Map<Topic, number>();
  private readonly lastAsked = new Map<Topic, number>();
  private readonly listeners = new Set<(changed: ReadonlySet<Topic | "snapshot">) => void>();
  private readonly watchers = new Map<symbol, Set<Topic>>();
  private timer: unknown;
  private tracing = false;
  private epoch = "";
  private oauthOffset = 0;
  private managedSelected: string | undefined;
  private telegramBefore: number | undefined;
  private planSelected: string | undefined;
  private forced: (Partial<Omit<UiState, "snapshot">> & { snapshot?: Partial<Snapshot> }) | undefined;
  /** Counters for tests and the idle-refresh measurement. */
  readonly stats = { fetches: 0, changes: 0, byTopic: {} as Record<string, number> };

  constructor(private readonly d: StoreDeps) {}

  /** The current facts. Remote facts exist only while the gateway they came from is attached. */
  state(): UiState {
    const trace = this.d.trace?.();
    const base: UiState = { snapshot: this.d.snapshot(), ...this.data, ...(trace ? { trace } : {}), approvals: this.d.approvals(), features: this.d.features(), now: this.d.now(), ...(this.d.endpointSecrets ? { endpointSecrets: this.d.endpointSecrets() } : {}), ...(this.d.oauthPending ? { oauthPending: this.d.oauthPending() } : {}), ...(this.d.capabilitySecrets ? { capSecrets: this.d.capabilitySecrets() } : {}) };
    const f = this.forced;
    if (!f) return base;
    const merged: Record<string, unknown> = { ...base, ...f, snapshot: { ...base.snapshot, ...f.snapshot } };
    // A fixture cannot say "undefined" in JSON, so null clears a fact: "this was never fetched".
    for (const [k, v] of Object.entries(f)) if (v === null) delete merged[k];
    return merged as unknown as UiState;
  }

  /**
   * Replaces parts of the state with a fixture. Only the non-production visual-QA hook calls this, to show states a machine
   * cannot reach on demand (a verified sign-in, a rejected tunnel key); a shipped build never does.
   */
  force(patch: (Partial<Omit<UiState, "snapshot">> & { snapshot?: Partial<Snapshot> }) | undefined): void {
    this.forced = patch;
    this.emit(new Set<Topic | "snapshot">(["snapshot", ...TOPICS]));
  }

  onDidChange(fn: (changed: ReadonlySet<Topic | "snapshot">) => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => { this.listeners.delete(fn); } };
  }

  private emit(changed: Set<Topic | "snapshot">): void {
    if (changed.size === 0) return;
    this.stats.changes++;
    for (const l of [...this.listeners]) l(changed);
  }

  private key(): string {
    const s = this.d.snapshot();
    return s.companion.state === "connected" && s.link.state === "attached" ? `${s.link.pid}:${this.d.identity() ?? ""}` : "";
  }

  /** Call whenever the editor-side snapshot changed: drops remote facts when the gateway they came from is gone. */
  noteSnapshot(): void {
    const now = this.key();
    const changed = new Set<Topic | "snapshot">(["snapshot"]);
    if (now !== this.epoch) {
      this.epoch = now;
      for (const item of TOPICS) { this.ticket.set(item, (this.ticket.get(item) ?? 0) + 1); this.lastAsked.delete(item); }
      if (Object.keys(this.data).length > 0) for (const item of TOPICS) this.sig.delete(item);
      this.data = {};
      for (const item of TOPICS) changed.add(item);
      this.kick();
    }
    this.emit(changed);
  }

  /** Something visible needs these topics now and while the returned handle lives. */
  watch(topics: readonly Topic[]): { set(topics: readonly Topic[]): void; dispose(): void } {
    const id = Symbol("watch");
    this.watchers.set(id, new Set(topics));
    this.kick();
    return {
      set: (next) => { this.watchers.set(id, new Set(next)); this.kick(); },
      dispose: () => { this.watchers.delete(id); this.kick(); },
    };
  }

  /** The first row of the authorized-clients page; the next fetch of `oauthGrants` asks for it. */
  setOAuthOffset(offset: number): void {
    this.oauthOffset = Math.max(0, Math.trunc(offset));
  }

  /** The managed agent whose details are open; the next fetch of `managedDetail` asks for it. */
  setManagedSelected(id: string | undefined): void {
    this.managedSelected = id;
  }

  /** The plan whose details are open; the next fetch of `planDetail` reads it. */
  setPlanSelected(id: string | undefined): void {
    this.planSelected = id;
  }

  /** The activity cursor (rows older than this time); the next fetch of `telegramActivity` asks for it. `undefined` is the newest page. */
  setTelegramBefore(before: number | undefined): void {
    this.telegramBefore = before;
  }

  /** Keeps the answer of Test connection with the facts until the gateway detaches. */
  setOAuthTest(result: OAuthTestResult | undefined): void {
    if (result) this.data.oauthTest = result;
    else delete this.data.oauthTest;
    this.emit(new Set<Topic | "snapshot">(["oauth"]));
  }

  /** A secret of an endpoint was stored, sent or failed to send: redraw what shows it. */
  noteEndpointSecrets(): void {
    this.emit(new Set<Topic | "snapshot">(["endpoints"]));
  }

  /** The gateway said definitions or connections changed, or a stored credential did: ask again for what is on screen. */
  noteCapabilities(): void {
    const shown = [...this.watchedTopics()].filter((item) => item === "capSnapshot" || item === "capTools" || item === "capItems");
    if (shown.length > 0) void this.fetch(shown).catch((e: unknown) => this.d.log(`view refresh failed: ${err(e)}`));
    this.emit(new Set<Topic | "snapshot">(["capSnapshot"]));
  }

  /** The live pairing code appeared, changed or was dropped (it is not part of the shared state; the page redraws). */
  notePairing(): void {
    this.emit(new Set<Topic | "snapshot">(["telegram"]));
  }

  /** The topics something visible is showing right now. */
  watchedTopics(): Set<Topic> {
    const all = new Set<Topic>();
    for (const w of this.watchers.values()) for (const item of w) all.add(item);
    return all;
  }

  /** Fetches what is due and re-arms the timer only while something is watched. */
  /** The feed changed (a live event, a page, a filter): redraw what shows it. */
  noteTrace(): void {
    this.emit(new Set<Topic | "snapshot">(["trace"]));
  }

  private kick(): void {
    if (this.timer !== undefined) { this.d.clearTimeout(this.timer); this.timer = undefined; }
    const topics = this.watchedTopics();
    const tracing = topics.has("trace");
    if (tracing !== this.tracing) { this.tracing = tracing; this.d.traceVisible?.(tracing); }
    topics.delete("trace"); // live, never polled
    if (topics.size === 0) return;
    const now = this.d.now();
    const due = [...topics].filter((item) => now - (this.lastAsked.get(item) ?? -Infinity) >= CADENCE[item]);
    if (due.length > 0) void this.fetch(due).catch((e: unknown) => this.d.log(`view refresh failed: ${err(e)}`));
    this.timer = this.d.setTimeout(() => { this.timer = undefined; this.kick(); }, 1000);
  }

  /** Asks for these topics now (a command just changed something, or a page opened). */
  async fetch(topics: readonly Topic[]): Promise<void> {
    const changed = new Set<Topic | "snapshot">();
    await Promise.all(topics.map((item) => this.one(item, changed)));
    this.emit(changed);
  }

  private async one(topic: Topic, changed: Set<Topic | "snapshot">): Promise<void> {
    const s = this.d.snapshot();
    const attached = s.companion.state === "connected" && s.link.state === "attached";
    const identity = this.d.identity();
    const ticket = (this.ticket.get(topic) ?? 0) + 1;
    this.ticket.set(topic, ticket);
    this.lastAsked.set(topic, this.d.now());
    const epoch = this.key();
    const needsGateway = topic === "info" || topic === "accounts" || topic === "operations" || topic === "policy" || topic === "approvals" || topic === "oauth" || topic === "oauthGrants" || topic === "oauthClients" || topic === "tokens" || topic === "authPolicy" || topic === "managed" || topic === "managedDetail" || topic === "endpoints" || topic === "planSessions" || topic === "capSnapshot" || topic === "capTools" || topic === "capItems" || TELEGRAM_TOPICS.includes(topic);
    if ((needsGateway && !attached) || (!needsGateway && !identity)) return;
    this.stats.fetches++;
    this.stats.byTopic[topic] = (this.stats.byTopic[topic] ?? 0) + 1;
    let patch: Data;
    try {
      patch = await this.ask(topic, identity ?? "");
    } catch (e) {
      patch = this.failure(topic, err(e));
    }
    // Newer request issued, or the gateway changed while we waited: this answer describes the past.
    if (this.ticket.get(topic) !== ticket || this.key() !== epoch) return;
    for (const k of this.keys(topic)) delete (this.data as Record<string, unknown>)[k];
    Object.assign(this.data, patch);
    // A running operation's duration and last-update time move on every poll; they are not a change worth redrawing for
    // (the pages show ages coarsely and derive them from the start time).
    const quiet = topic === "operations" ? (k: string, v: unknown): unknown => (k === "durationMs" || k === "updatedAt" ? undefined : v) : topic === "runtimes" ? (k: string, v: unknown): unknown => (k === "ageMs" || k === "idleMs" ? undefined : v) : topic === "telegram" ? (k: string, v: unknown): unknown => (k === "lastSuccessAtMs" ? undefined : v) : topic === "browserHub" ? (k: string, v: unknown): unknown => (k === "lastUsedMs" ? undefined : v) : undefined;
    const next = JSON.stringify(this.keys(topic).map((k) => (this.data as Record<string, unknown>)[k] ?? null), quiet);
    if (this.sig.get(topic) !== next) { this.sig.set(topic, next); changed.add(topic); }
  }

  private keys(topic: Topic): (keyof Data)[] {
    switch (topic) {
      case "info": return ["info", "infoError"];
      case "accounts": return ["accounts", "accountsError"];
      case "agents": return ["agents", "agentsError"];
      case "work": return ["work", "workError"];
      case "changes": return ["changes", "changesError"];
      case "capabilities": return ["capabilities", "capabilitiesError"];
      case "trace": return [];
      case "skills": return ["skills", "skillsError"];
      case "memory": return ["memory", "memoryError"];
      case "operations": return ["operations", "operationsError"];
      case "policy": return ["policy", "policyError"];
      case "approvals": return ["gatewayApprovals", "gatewayApprovalsError"];
      case "oauth": return ["oauth", "oauthError"];
      case "oauthGrants": return ["oauthGrants", "oauthGrantsError"];
      case "oauthClients": return ["oauthClients", "oauthClientsError"];
      case "tokens": return ["tokens", "tokensError"];
      case "authPolicy": return ["authPolicy", "authPolicyError"];
      case "managed": return ["managed", "managedError", "managedAgents", "managedAgentsError"];
      case "managedDetail": return ["managedDetail", "managedDetailError"];
      case "endpoints": return ["endpoints", "endpointsError"];
      case "runtimes": return ["runtimes", "runtimesError"];
      case "browserHub": return ["browserHub", "browserHubError"];
      case "logs": return ["logs", "logsError"];
      case "telegram": return ["telegram", "telegramPending", "telegramError"];
      case "telegramAccounts": return ["telegramAccounts", "telegramAccountsError"];
      case "telegramFeatures": return ["telegramFeatures", "telegramFeaturesError"];
      case "telegramNotifications": return ["telegramNotifications", "telegramNotificationsError"];
      case "telegramActivity": return ["telegramActivity", "telegramActivityError"];
      case "plans": return ["plans", "plansError"];
      case "planDetail": return ["planDetail", "planDetailError"];
      case "planSessions": return ["planSessions", "planSessionsError"];
      case "capSnapshot": return ["capSnapshot", "capSnapshotError"];
      case "capTools": return ["capTools", "capToolsError"];
      case "capItems": return ["capItems", "capItemsError"];
    }
  }

  private failure(topic: Topic, why: string): Data {
    switch (topic) {
      case "info": return { infoError: why };
      case "accounts": return { accountsError: why };
      case "agents": return { agentsError: why };
      case "work": return { workError: why };
      case "changes": return { changesError: why };
      case "capabilities": return { capabilitiesError: why };
      case "trace": return {};
      case "skills": return { skillsError: why };
      case "memory": return { memoryError: why };
      case "operations": return { operationsError: why };
      case "policy": return { policyError: why };
      case "approvals": return { gatewayApprovalsError: why };
      case "oauth": return { oauthError: why };
      case "oauthGrants": return { oauthGrantsError: why };
      case "oauthClients": return { oauthClientsError: why };
      case "tokens": return { tokensError: why };
      case "authPolicy": return { authPolicyError: why };
      case "managed": return { managedError: why };
      case "managedDetail": return { managedDetailError: why };
      case "endpoints": return { endpointsError: why };
      case "runtimes": return { runtimesError: why };
      case "browserHub": return { browserHubError: why };
      case "logs": return { logsError: why };
      case "telegram": return { telegramError: why };
      case "telegramAccounts": return { telegramAccountsError: why };
      case "telegramFeatures": return { telegramFeaturesError: why };
      case "telegramNotifications": return { telegramNotificationsError: why };
      case "telegramActivity": return { telegramActivityError: why };
      case "plans": return { plansError: why };
      case "planDetail": return { planDetailError: why };
      case "planSessions": return { planSessionsError: why };
      case "capSnapshot": return { capSnapshotError: why };
      case "capTools": return { capToolsError: why };
      case "capItems": return { capItemsError: why };
    }
  }

  private async ask(topic: Topic, identity: string): Promise<Data> {
    switch (topic) {
      case "info": {
        const info = { ...((await this.d.gateway("gateway.info", {})) as unknown as GatewayInfo) };
        if (info.localAuth !== "bearer" && info.localAuth !== "none") delete info.localAuth;
        return { info };
      }
      case "accounts": {
        const l = await this.d.gateway("accounts.list", {});
        return { accounts: (l["providers"] as AccountRow[] | undefined) ?? [] };
      }
      case "agents": return { agents: ((await this.d.host("agents.monitor", { identity }))["agents"] as AgentRow[] | undefined) ?? [] };
      case "work": return { work: (await this.d.host("inspect.work", {})) as unknown as WorkOverview };
      case "changes": return { changes: (await this.d.host("inspect.changes", {})) as unknown as ChangesFacts };
      case "capabilities": return { capabilities: (await this.d.host("inspect.capabilities", {})) as unknown as CapabilitiesFacts };
      case "trace": return {};
      case "skills": {
        const r = await this.d.host("skills.list", {});
        return { skills: { list: (r["skills"] as SkillRow[] | undefined) ?? [], problems: (r["problems"] as { location: string; reason: string }[] | undefined) ?? [] } };
      }
      case "memory": return { memory: (await this.d.host("memory.call", { identity, method: "list", args: { limit: 100 } }))["memories"] as MemoryRow[] };
      case "operations": {
        // The blockers answer is only an enrichment: the list alone is still an honest page.
        const [list, blockers] = await Promise.all([this.d.gateway("operations.list", { limit: OPERATIONS_PAGE }), this.d.gateway("operations.blockers", {}).catch(() => undefined)]);
        const counts = (list["counts"] ?? {}) as Partial<OperationsFacts["counts"]>;
        const items = Array.isArray(list["items"]) ? [...(list["items"] as OperationView[])] : [];
        // Follow the cursor so nothing past the first page is silently dropped; a bounded number of pages keeps one
        // refresh cheap (the page says so when the list is still partial).
        let cursor = typeof list["nextCursor"] === "string" ? list["nextCursor"] : undefined;
        for (let page = 1; cursor !== undefined && page < OPERATIONS_MAX_PAGES; page += 1) {
          const next = await this.d.gateway("operations.list", { limit: OPERATIONS_PAGE, cursor });
          if (Array.isArray(next["items"])) items.push(...(next["items"] as OperationView[]));
          cursor = typeof next["nextCursor"] === "string" ? next["nextCursor"] : undefined;
        }
        return {
          operations: {
            items,
            counts: { running: counts.running ?? 0, blocking: counts.blocking ?? 0, unknown: counts.unknown ?? 0, total: counts.total ?? items.length },
            quiescing: list["quiescing"] === true,
            hostAnswered: list["hostAnswered"] !== false,
            blockers: blockers && Array.isArray(blockers["blockers"]) ? (blockers["blockers"] as OperationView[]) : undefined,
            canDeactivate: blockers && typeof blockers["canDeactivate"] === "boolean" ? blockers["canDeactivate"] : undefined,
          },
        };
      }
      case "policy": return { policy: (await this.d.gateway("policy.get", {})) as unknown as PolicyFacts };
      case "approvals": return { gatewayApprovals: ((await this.d.gateway("approvals.pending", {}))["pending"] as GatewayApproval[] | undefined) ?? [] };
      case "oauth": {
        const status = parseOAuthStatus(await this.d.gateway("oauth.status", {}));
        return status ? { oauth: status } : { oauthError: "the gateway sent an OAuth status this editor could not read" };
      }
      case "oauthGrants": {
        let offset = this.oauthOffset;
        let page = parseGrantPage(await this.d.gateway("oauth.grants", { offset, limit: PAGE_SIZE }), offset);
        if (page && page.grants.length === 0 && page.total > 0 && offset > 0) {
          // The page the person was on no longer exists (clients were revoked): show the last one.
          offset = Math.floor((page.total - 1) / PAGE_SIZE) * PAGE_SIZE;
          this.oauthOffset = offset;
          page = parseGrantPage(await this.d.gateway("oauth.grants", { offset, limit: PAGE_SIZE }), offset);
        }
        return page ? { oauthGrants: page } : { oauthGrantsError: "the gateway sent a list of authorized clients this editor could not read" };
      }
      case "oauthClients": {
        const list = parseClientList(await this.d.gateway("oauth.clients", {}));
        return list ? { oauthClients: list } : { oauthClientsError: "the gateway sent a list of OAuth clients this editor could not read" };
      }
      case "tokens": {
        const list = parseTokenList(await this.d.gateway("tokens.list", {}));
        return list ? { tokens: list } : { tokensError: "the gateway sent a list of bearer tokens this editor could not read" };
      }
      case "authPolicy": {
        const policy = parseAuthSnapshot(await this.d.gateway("auth.status", {}));
        return policy ? { authPolicy: policy } : { authPolicyError: "the gateway sent an authentication policy this editor could not read" };
      }
      case "managed": {
        const status = parseManagedStatus(await this.d.gateway("managed.status", {}));
        if (!status) return { managedError: "the gateway sent a managed agents state this editor could not read" };
        // The list is only asked while managed agents are on; a list that fails does not hide the setup.
        if (!status.enabled) return { managed: status };
        try {
          const page = parseManagedAgentPage(await this.d.gateway("agents.managed.list", { offset: 0, limit: PAGE_LIMIT }));
          return page ? { managed: status, managedAgents: page } : { managed: status, managedAgentsError: "the gateway sent a list of managed agents this editor could not read" };
        } catch (e) {
          return { managed: status, managedAgentsError: err(e) };
        }
      }
      case "runtimes": {
        const host = (await this.d.host("inspect.runtimes", {})) as unknown as RuntimesFacts;
        // A half that cannot read its own manager must not hide the host's facts: the page then simply lacks that row.
        const local = await this.d.localAssets?.().catch(() => undefined);
        return { runtimes: local ? { ...host, assets: [...host.assets, ...local.assets], pending: [...host.pending, ...local.pending] } : host };
      }
      case "browserHub": {
        // The engine facts come from this half (the gateway and the Asset Manager live here); a page that cannot read one still shows the other.
        const [profiles, sessions, status, local] = await Promise.all([this.d.gateway("profiles.list", {}), this.d.gateway("browser.sessions", {}), this.d.gateway("browser.status", {}).catch(() => undefined), this.d.localAssets?.().catch(() => undefined)]);
        const hub = parseHub(profiles, sessions, status as unknown as BrowserStatus | undefined, local?.assets.find((a) => a.id === "camoufox"));
        return hub ? { browserHub: hub } : { browserHubError: "the gateway sent browser profiles or sessions this editor could not read" };
      }
      case "logs": {
        const r = await this.d.host("inspect.logs", {});
        return { logs: { enabled: r["enabled"] !== false, currentWorkspace: typeof r["currentWorkspace"] === "string" ? r["currentWorkspace"] : null, autoCleanup: r["autoCleanup"] !== false, retentionMs: typeof r["retentionMs"] === "number" ? r["retentionMs"] : 24 * 60 * 60_000, logs: Array.isArray(r["logs"]) ? (r["logs"] as LogsFacts["logs"]) : [], ...(typeof r["storage"] === "object" && r["storage"] !== null ? { storage: r["storage"] as NonNullable<LogsFacts["storage"]> } : {}) } };
      }
      case "telegram": {
        const c = new TelegramClient(this.d.gateway);
        const status = await c.status();
        return { telegram: status, telegramPending: status.counts.pending > 0 ? await c.pairingPending() : [] };
      }
      case "telegramAccounts": return { telegramAccounts: await new TelegramClient(this.d.gateway).accountsList() };
      case "telegramFeatures": return { telegramFeatures: await new TelegramClient(this.d.gateway).featuresGet() };
      case "telegramNotifications": return { telegramNotifications: await new TelegramClient(this.d.gateway).notificationsGet() };
      case "telegramActivity": {
        const before = this.telegramBefore;
        const page = await new TelegramClient(this.d.gateway).activityList({ limit: ACTIVITY_PAGE, ...(before !== undefined ? { before } : {}) });
        return { telegramActivity: { ...page, ...(before !== undefined ? { before } : {}) } };
      }
      case "plans": {
        const list = parsePlanList(await this.d.host("plans.call", { identity, method: "list", args: { includeArchived: true, limit: 200 } }));
        return list ? { plans: list } : { plansError: "the plan store sent a list of plans this editor could not read" };
      }
      case "planDetail": {
        const id = this.planSelected;
        if (id === undefined) return {};
        return { planDetail: await loadPlanDetail((method, args) => this.d.host("plans.call", { identity, method, args }), id) };
      }
      case "planSessions": {
        const list = parseSessions(await this.d.gateway("plansession.list", {}));
        return list ? { planSessions: list } : { planSessionsError: "the gateway sent a list of Plan Mode sessions this editor could not read" };
      }
      case "capSnapshot": {
        const snapshot = parseSnapshot(await this.d.gateway("capabilities.snapshot", {}));
        return snapshot ? { capSnapshot: snapshot } : { capSnapshotError: "the gateway sent a capability snapshot this editor could not read" };
      }
      case "capTools": {
        const tools = await readTools(this.d.gateway);
        return tools ? { capTools: tools } : { capToolsError: "the gateway sent a list of tools this editor could not read" };
      }
      case "capItems": {
        const items = parseItems(await this.d.gateway("capabilities.items", {}));
        return items ? { capItems: items } : { capItemsError: "the gateway sent a list of prompts and resources this editor could not read" };
      }
      case "endpoints": {
        const list = parseEndpoints(await this.d.gateway("managed.endpoint.list", {}));
        return list ? { endpoints: list } : { endpointsError: "the gateway sent a list of model endpoints this editor could not read" };
      }
      case "managedDetail": {
        const id = this.managedSelected;
        if (id === undefined) return {};
        const agent = parseManagedAgent(await this.d.gateway("agents.managed.get", { agentId: id }));
        return agent ? { managedDetail: agent } : { managedDetailError: "the gateway sent a managed agent this editor could not read" };
      }
    }
  }

  dispose(): void {
    if (this.timer !== undefined) this.d.clearTimeout(this.timer);
    this.timer = undefined;
    this.watchers.clear();
    this.listeners.clear();
  }
}
