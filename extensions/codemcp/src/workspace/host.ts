import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  BRIDGE_COMMANDS, ProtocolError, encodeEnvelope, errorResponse, okResponse, parseEnvelope, parseExecution,
  type BuildIdentity, type Category, type Envelope, type ExecutionEnvelope, type NativeState, type WorkspaceInfoResult,
  type WorkspaceRoot,
} from "@codemcp/protocol";
import { CATALOG, type MemoryHandle, type ToolCtx } from "./catalog.js";
import { callPlan, requirePlans, type PlanHandle } from "./plans.js";
import { assertPathClass, confineToolCtx } from "./pathpolicy.js";
import { assertRootBinding, rootIndexOf } from "./roots.js";
import type { AgentEngineHandle } from "./native.js";
import { ContextCache, buildContext, scanMemoryRules, type SourceId } from "./context.js";
import { discoverSkills } from "./skills.js";
import { narrowed, parseEffective, type EffectiveContext } from "./capabilities/effective.js";
import { fileURLToPath } from "node:url";
import { astOf } from "./ast.js";
import type { AstCacheHandle } from "./native.js";
import type { GrammarFetch } from "./grammars.js";
import { editOf, ProposalStore, proposalDetail } from "./edit.js";
import { minimizeOf } from "./output-intel.js";
import { approvalPreview } from "./approval-preview.js";
import { CommitPlanStore, planDetail, vcsOf } from "./gitops.js";
import { ExperimentStore, experimentOverview, isolationOf } from "./experiment.js";
import { ReviewStore, reviewOverview } from "./review.js";
import { ChangeJournal, journalled } from "./changes.js";
import { ProblemStore, captureProblems } from "./problems.js";
import { GitDraftStore } from "./drafts.js";
import { ArtifactStore } from "./artifacts.js";
import { ExecLogStore, LogOffsetError, LogStaleError, type LogPage } from "./exec-log.js";
import { hostCapabilities } from "./capabilities.js";
import { join } from "node:path";
import { DebugRegistry } from "./debug.js";
import { ProcessSupervisor } from "./processes.js";
import { ShellSessionStore } from "./shell-sessions.js";
import type { EditorApi } from "./editor-api.js";
import type { FileAccess, ToolResult } from "./files.js";
import type { NativeApi } from "./native.js";
import type { EvalManager } from "./eval/manager.js";
import { createToolBridge, type GatewayLink } from "./eval/bridge.js";
import type { AssetManager } from "./assets/index.js";
import { Runtimes } from "./runtimes.js";
import type { RuntimeSettingsReading } from "./runtime-settings.js";

/** Largest subject the approval page shows completely (mirrors the UI limit). */
const MAX_SUBJECT_BYTES = 512 * 1024;

export { BRIDGE_COMMANDS };

export interface HostFacts {
  remoteName: string | null;
  platform: string;
  arch: string;
  isTrusted(): boolean;
  workspaceFolderCount(): number;
  workspaceRoots(): WorkspaceRoot[];
}

export type { FileAccess };

/** Something an ended activation left running (or could not prove gone), by kind and number; never a name, path or command. */
export interface DrainBlocker {
  kind: "call" | "process" | "shell_session" | "debug_session" | "eval_kernel" | "drain_error";
  count: number;
}

/** The outcome of ending an activation: `drained` only when nothing it started is left or unproven. */
export interface DrainResult {
  drained: boolean;
  blockers: DrainBlocker[];
}

const DRAIN_MS = 4000;
const CALLS_SETTLE_MS = 1000;

const describeBlockers = (b: readonly DrainBlocker[]): string => b.map((x) => `${x.count} ${x.kind.replace("_", " ")}`).join(", ");

interface Lease {
  generation: number;
  workspaceIdentity: string;
}

export interface HostDeps {
  identity: BuildIdentity;
  /** Grammar downloader, or undefined while downloads are turned off; read on every call. */
  grammarFetch?: (() => GrammarFetch | undefined) | undefined;
  native: { state: NativeState; api?: NativeApi | undefined };
  facts: HostFacts;
  files: FileAccess;
  editor: EditorApi;
  /** Opens a workspace's memory database; undefined when the native module is unavailable. */
  memory(identity: string): MemoryHandle | undefined;
  /** Opens a workspace's plan database; undefined when the native module is unavailable. */
  plans?(identity: string): PlanHandle | undefined;
  /** Agent engines per workspace identity. `fenceAll` stops every running agent (lease change or deactivation). */
  agents: { open(identity: string): AgentEngineHandle | undefined; fenceAll(): void };
  /** Private directory for isolated copies (experiments); undefined disables them. */
  scratch?: string | undefined;
  /** Home directory of this host (personal skills). */
  home: string | undefined;
  /** `codemcp.capabilities.enabled`, read at every use; on when absent. */
  capabilitiesEnabled?: (() => boolean) | undefined;
  /** Absolute path of the gateway binary that serves the isolated shell worker; undefined when it is not shipped here. */
  shellWorker?: string | undefined;
  /** Retained code kernels (eval). Stopped whenever the workspace activation ends and when the host is disposed. */
  eval?: EvalManager | undefined;
  /** The Asset Manager (downloaded programs) and the checked runtime settings; with `execute` they make the Runtimes & Assets view. */
  assets?: AssetManager | undefined;
  runtimeSettings?: (() => RuntimeSettingsReading) | undefined;
  /** The execution log settings, read at every use (codemcp.logs.*); logging is on with a 24 h retention when absent. */
  logSettings?: (() => { enabled: boolean; retentionMs: number; autoCleanup: boolean; logInput: boolean }) | undefined;
  /** How long ending an activation may take before what is left is reported as blockers (the lease calls themselves are bounded to 5 s by the caller). */
  drainMs?: number | undefined;
  now(): number;
}

/** Wire reply of the bridge command: the response frame plus the callee's activation nonce (identity echo). */
export interface BridgeReply {
  instanceNonce: string;
  frame: string;
}

/**
 * Workspace-side request handler. Pure with respect to VS Code (everything it needs is injected) so it can be
 * tested exhaustively; `extension.ts` only wires it to the command.
 *
 * Binding rule: `hello` (re)binds the host to the caller's `windowInstanceId`; the previous id is fenced
 * immediately. Every other method must carry the bound id.
 */
export class WorkspaceHost {
  readonly instanceNonce = randomUUID();
  private pairing: Buffer | undefined;
  private boundWindow: string | undefined;
  private lease: Lease | undefined;
  /** The drain in flight (callers share it) and what the last finished one could not stop: while non-empty, no lease is granted. */
  private draining: Promise<DrainResult> | undefined;
  private undrained: DrainBlocker[] = [];
  private seq = 0;
  /**
   * Calls currently executing. A lease change or unbind aborts them: an operation started for the previous
   * workspace must not keep running (or finish writing) after the active workspace changed.
   */
  private readonly running = new Map<string, AbortController>();
  /** The envelopes of those calls: a call of an eval cell is only accepted for an eval call that is running here with the same identity. */
  private readonly runningEnvs = new Map<string, ExecutionEnvelope>();
  private readonly cache = new ContextCache();
  /** What `capabilities.apply` last sent for this window's definitions; undefined while nothing applies. */
  private capabilities: EffectiveContext | undefined;
  private readonly proposals = new ProposalStore();
  private readonly processes = new ProcessSupervisor();
  private readonly shellSessions = new ShellSessionStore();
  private readonly commitPlans = new CommitPlanStore();
  private readonly reviews = new ReviewStore();
  private astCache: AstCacheHandle | undefined;
  private readonly artifacts: ArtifactStore;
  private readonly execLog: ExecLogStore;
  private readonly changes = new ChangeJournal();
  readonly problems = new ProblemStore();
  private readonly drafts = new GitDraftStore();
  private readonly experiments = new ExperimentStore(Date.now, () => isolationOf(this.deps.native.api));
  private readonly debug: DebugRegistry;

  constructor(readonly deps: HostDeps) {
    this.cache.attach(deps.editor);
    this.artifacts = new ArtifactStore(deps.scratch === undefined ? undefined : join(deps.scratch, "artifacts"));
    // Logs outlive an activation (they are the history of what ran) but not this host; the person clears them or they expire.
    this.execLog = new ExecLogStore(deps.scratch === undefined ? undefined : join(deps.scratch, "exec-logs"), { now: deps.now, enabled: () => deps.logSettings?.().enabled ?? true, logInput: () => deps.logSettings?.().logInput ?? false, ttlMs: () => deps.logSettings?.().retentionMs ?? 24 * 60 * 60_000, autoCleanup: () => deps.logSettings?.().autoCleanup ?? true });
    this.debug = new DebugRegistry(deps.editor.debug);
  }

  private id(): string {
    this.seq += 1;
    return `w${this.seq}`;
  }

  private reply(env: Envelope): BridgeReply {
    return { instanceNonce: this.instanceNonce, frame: encodeEnvelope(env) };
  }

  private fail(request: Envelope | undefined, e: ProtocolError): BridgeReply {
    return this.reply(errorResponse(request, this.id(), e.toWire()));
  }

  private validate(frame: string): Envelope {
    const native = this.deps.native.api;
    if (native) {
      // Real Rust validation (shared contract) when the module is loaded; TypeScript parser is the fallback.
      try {
        return parseEnvelope(native.validateEnvelope(frame));
      } catch (e) {
        throw fromNativeError(e);
      }
    }
    return parseEnvelope(frame);
  }

  async handle(frame: unknown): Promise<BridgeReply> {
    if (typeof frame !== "string") {
      return this.fail(undefined, new ProtocolError("InvalidRequest", "frame must be a string"));
    }
    let req: Envelope;
    try {
      req = this.validate(frame);
    } catch (e) {
      return this.fail(undefined, e instanceof ProtocolError ? e : new ProtocolError("Internal", "validation failed"));
    }
    if (req.kind !== "request") return this.fail(req, new ProtocolError("InvalidRequest", "only requests are accepted"));
    if (req.deadlineUnixMs !== undefined && this.deps.now() > req.deadlineUnixMs) {
      return this.fail(req, new ProtocolError("DeadlineExceeded", "deadline passed before execution"));
    }
    const denied = this.checkPairing(req);
    if (denied) return this.fail(req, denied);
    try {
      if (req.method === "hello") return this.hello(req);
      if (req.windowInstanceId === undefined || req.windowInstanceId !== this.boundWindow) {
        return this.fail(req, new ProtocolError("InvalidRequest", "request is not bound to this workspace host"));
      }
      switch (req.method) {
        case "lease.set":
          return await this.setLease(req);
        case "lease.clear":
          this.lease = undefined; // refused at once; the drain below reports what is left
          return this.reply(okResponse(req, this.id(), { ...(await this.drain()) }));
        case "exec":
          return await this.exec(req);
        case "cancel":
          return this.reply(okResponse(req, this.id(), this.cancelCall(req.payload)));
        case "memory.call":
          return this.reply(okResponse(req, this.id(), this.memoryCall(req.payload)));
        case "plans.call":
          return this.reply(okResponse(req, this.id(), this.plansCall(req.payload)));
        case "agents.monitor":
          return this.reply(okResponse(req, this.id(), this.agentsMonitor(req.payload)));
        case "inspect.subject":
          return this.reply(okResponse(req, this.id(), await this.inspectSubject(req.payload)));
        case "inspect.approvalPreview":
          return this.reply(okResponse(req, this.id(), await this.inspectApprovalPreview(req.payload)));
        case "inspect.changes":
          return this.reply(okResponse(req, this.id(), this.inspectChanges()));
        case "inspect.capabilities":
          return this.reply(okResponse(req, this.id(), this.inspectCapabilities()));
        case "inspect.runtimes":
          return this.reply(okResponse(req, this.id(), await this.inspectRuntimes()));
        case "runtimes.act":
          return this.reply(okResponse(req, this.id(), await this.runtimesAct(req.payload)));
        case "problem.capture":
          // Reads no file, so neither a lease nor Workspace Trust is needed: the user may copy a prompt before activating.
          return this.reply(okResponse(req, this.id(), captureProblems(this.problems, req.payload, this.deps.facts.workspaceRoots(), this.deps.files.caseInsensitive)));
        case "inspect.logs":
          return this.reply(okResponse(req, this.id(), this.inspectLogs()));
        case "inspect.logRead":
          return this.reply(okResponse(req, this.id(), await this.inspectLogRead(req.payload)));
        case "logs.clear":
          return this.reply(okResponse(req, this.id(), await this.logsClear(req.payload)));
        case "inspect.work":
          return this.reply(okResponse(req, this.id(), this.inspectWork()));
        case "skills.list":
          return this.reply(okResponse(req, this.id(), await this.skillsList()));
        case "context.build":
          return this.reply(okResponse(req, this.id(), await this.contextBuild(req.payload)));
        case "capabilities.apply":
          return this.reply(okResponse(req, this.id(), this.applyCapabilities(req.payload)));
        case "ping":
          return this.reply(okResponse(req, this.id(), { pong: true, echo: req.payload }));
        case "status":
          return this.reply(okResponse(req, this.id(), {
            component: "workspace",
            ...this.deps.identity,
            remoteName: this.deps.facts.remoteName,
            trusted: this.deps.facts.isTrusted(),
            workspaceFolders: this.deps.facts.workspaceFolderCount(),
            native: this.deps.native.state,
          }));
        default:
          return this.fail(req, new ProtocolError("UnknownMethod", "unknown method"));
      }
    } catch (e) {
      return this.fail(req, e instanceof ProtocolError ? e : new ProtocolError("Internal", "request failed"));
    }
  }

  /**
   * Editor-UI management of memory (list, edit, verify, delete, export, import, adopt). These are user-initiated calls from
   * the bound UI window, so entries written here are attributed to the user; MCP callers can never take this path.
   */
  private memoryCall(p: Record<string, unknown>): Record<string, unknown> {
    const identity = p["identity"];
    const method = p["method"];
    const allowed = ["list", "search", "get", "save", "update", "delete", "export", "import", "adopt", "compact", "stats"];
    if (typeof identity !== "string" || typeof method !== "string" || !allowed.includes(method)) throw new ProtocolError("InvalidRequest", "invalid memory request");
    const handle = this.deps.memory(identity);
    if (!handle) throw new ProtocolError("UnsupportedCapability", "memory needs the native module, which is unavailable");
    const args = { ...(typeof p["args"] === "object" && p["args"] !== null ? (p["args"] as Record<string, unknown>) : {}), _actor: "user" };
    try {
      return JSON.parse(handle.call(method, JSON.stringify(args), "editor-user")) as Record<string, unknown>;
    } catch (e) {
      try {
        const parsed = JSON.parse(e instanceof Error ? e.message : "") as { code?: string; message?: string };
        if (typeof parsed.code === "string" && typeof parsed.message === "string") throw new ProtocolError(parsed.code as ProtocolError["code"], parsed.message);
      } catch (inner) {
        if (inner instanceof ProtocolError) throw inner;
      }
      throw new ProtocolError("Internal", "memory operation failed");
    }
  }

  /**
   * Editor-UI management of work plans (edit, approve, reject, lock decisions, purge). User-initiated calls from the bound UI
   * window act as `user`; the store refuses the user-only methods to every other actor, and MCP callers never reach this path.
   */
  private plansCall(p: Record<string, unknown>): Record<string, unknown> {
    const identity = p["identity"];
    const method = p["method"];
    if (typeof identity !== "string" || typeof method !== "string" || !/^[a-z_]{1,40}$/.test(method)) throw new ProtocolError("InvalidRequest", "invalid plans request");
    const handle = requirePlans((id) => this.deps.plans?.(id), identity);
    const args = typeof p["args"] === "object" && p["args"] !== null ? (p["args"] as Record<string, unknown>) : {};
    return callPlan(handle, method, args, "editor-user", "user");
  }

  /**
   * The editor user's view of every task (all controllers) and the user-only operations on them: cancel, revive as a new
   * conversation, read what has to be sent, hand back the reply, report where the person is. None of these is an MCP path.
   */
  private agentsMonitor(p: Record<string, unknown>): Record<string, unknown> {
    const identity = p["identity"];
    if (typeof identity !== "string") throw new ProtocolError("InvalidRequest", "invalid agents request");
    const h = this.deps.agents.open(identity);
    if (!h) throw new ProtocolError("UnsupportedCapability", "agents need the native module, which is unavailable");
    const user = "editor-user";
    const str = (k: string): string | undefined => (typeof p[k] === "string" ? p[k] : undefined);
    try {
      if (typeof p["generation"] === "number") h.bind(p["generation"]);
      const cancel = str("cancel");
      if (cancel) h.call("monitor_cancel", JSON.stringify({ agentId: cancel }), user);
      const revive = str("revive");
      if (revive) h.call("monitor_revive", JSON.stringify({ agentId: revive, message: p["message"] }), user);
      const report = str("report");
      if (report) h.call("monitor_report", JSON.stringify({ agentId: report, kind: p["kind"], chatMode: p["chatMode"] }), user);
      const deliver = str("deliver");
      if (deliver) h.call("monitor_deliver", JSON.stringify({ agentId: deliver, text: p["text"], chatMode: p["chatMode"] }), user);
      const out = JSON.parse(h.call("monitor", "{}", user)) as Record<string, unknown>;
      const prompt = str("prompt");
      if (prompt) out["prompt"] = JSON.parse(h.call("monitor_prompt", JSON.stringify({ agentId: prompt }), user));
      return out;
    } catch (e) {
      try {
        const parsed = JSON.parse(e instanceof Error ? e.message : "") as { code?: string; message?: string };
        if (typeof parsed.code === "string" && typeof parsed.message === "string") throw new ProtocolError(parsed.code as ProtocolError["code"], parsed.message);
      } catch (inner) {
        if (inner instanceof ProtocolError) throw inner;
      }
      throw new ProtocolError("Internal", "agent operation failed");
    }
  }

  /**
   * What an approval is about, for the user's prompt: the full diffs of an edit proposal or the groups of a commit plan,
   * each checked again against the files and repository as they are now (a stale one says so). User-facing only.
   */
  private async inspectSubject(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requireTrusted();
    const kind = p["kind"];
    const id = p["id"];
    if ((kind !== "proposal" && kind !== "plan") || typeof id !== "string" || id.length === 0 || id.length > 128) throw new ProtocolError("InvalidRequest", "invalid inspection request");
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10_000);
    try {
      const c = this.toolCtx(ac.signal);
      if ((kind === "proposal" ? c.proposals.peek(id) : c.commitPlans.peek(id)) === undefined) throw new ProtocolError("InvalidRequest", `no such ${kind} (it may have expired or the workspace changed)`);
      const d = kind === "proposal" ? await proposalDetail(c, id) : await planDetail(c, id);
      // The approval needs the complete text; only a subject beyond the display limit is cut, and then it says so.
      if (Buffer.byteLength(d.text, "utf8") <= MAX_SUBJECT_BYTES) return { kind, id, text: d.text, stale: d.stale, truncated: false };
      return { kind, id, text: Buffer.from(d.text, "utf8").subarray(0, MAX_SUBJECT_BYTES).toString("utf8").replace(/\ufffd+$/, ""), stale: d.stale, truncated: true };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The shell and proposal documents an approval preview needs; see approval-preview.ts. */
  private async inspectApprovalPreview(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requireTrusted();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10_000);
    try {
      return await approvalPreview(this.toolCtx(ac.signal), p);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The user's overview of reviews and experiments of this workspace (no content, counts and states only). */
  /**
   * The editor user's execution logs (metadata only: no output). A user path of the bound window: no MCP caller can reach it.
   * Logs are not tied to the active workspace lease; they are the record of what ran in this window.
   */
  private inspectLogs(): Record<string, unknown> {
    this.requireTrusted();
    return { enabled: this.deps.logSettings?.().enabled ?? true, autoCleanup: this.deps.logSettings?.().autoCleanup ?? true, retentionMs: this.deps.logSettings?.().retentionMs ?? 24 * 60 * 60_000, currentWorkspace: this.lease?.workspaceIdentity ?? null, storage: this.execLog.storage(), logs: this.execLog.list().slice(0, 200) };
  }

  /**
   * One bounded page of a log's stored text for the read-only viewer (`offset` in bytes from the previous page's `next`, `epoch` from the
   * first page). A cleared log answers `Conflict`: start again from the beginning. An unknown or cleared id is an ordinary error, never a
   * hint about other logs.
   */
  private async inspectLogRead(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requireTrusted();
    const id = p["id"];
    const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
    if (typeof id !== "string" || id.length === 0 || id.length > 64) throw new ProtocolError("InvalidRequest", "invalid log request");
    for (const k of ["offset", "epoch", "maxBytes"]) if (p[k] !== undefined && num(p[k]) === undefined) throw new ProtocolError("InvalidRequest", "invalid log request");
    const offset = num(p["offset"]);
    const epoch = num(p["epoch"]);
    const maxBytes = num(p["maxBytes"]);
    let r: LogPage | undefined;
    try {
      r = await this.execLog.readPage(id, { ...(offset !== undefined ? { offset } : {}), ...(epoch !== undefined ? { epoch } : {}), ...(maxBytes !== undefined ? { maxBytes } : {}) });
    } catch (e) {
      if (e instanceof LogStaleError) throw new ProtocolError("Conflict", "the log changed while it was being read; read it again from the start");
      if (e instanceof LogOffsetError) throw new ProtocolError("InvalidRequest", "invalid log offset");
      throw e;
    }
    if (!r) throw new ProtocolError("InvalidRequest", "no such log (it may have been cleared or expired)");
    return { id, info: r.info, epoch: r.epoch, offset: r.offset, next: r.next, size: r.size, eof: r.eof, text: r.text };
  }

  /**
   * The cleaning actions: `scope: "workspace"` cleans the logs of the workspace that is active now (the host decides which; the
   * request never names one), `"all"` the logs of every workspace. Ended logs are removed, a log of a run that is still going is
   * emptied. No run is touched.
   */
  private async logsClear(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requireTrusted();
    if (p["scope"] === "all") return { scope: "all", ...(await this.execLog.clear("all")) };
    if (p["scope"] !== "workspace") throw new ProtocolError("InvalidRequest", "scope must be workspace or all");
    const current = this.lease?.workspaceIdentity;
    if (current === undefined) return { scope: "workspace", removed: 0, restarted: 0 };
    return { scope: "workspace", ...(await this.execLog.clear({ workspace: current })) };
  }

  private inspectWork(): Record<string, unknown> {
    this.requireTrusted();
    return { reviews: this.reviews.list().slice(-20).map(reviewOverview), experiments: this.experiments.list().map(experimentOverview) };
  }

  /**
   * The editor user's view of recorded changes and drafts of every caller (paths, counts, evidence; never source text). A user
   * path of the bound window: no MCP caller can reach it, and nothing here can stage, commit or edit.
   */
  private inspectChanges(): Record<string, unknown> {
    this.requireTrusted();
    const open = this.deps.facts.workspaceRoots();
    const records = this.changes.all().slice(-50).reverse().map((r) => {
      // Files of a folder that is no longer open are not listed: there is nothing their comparison could open.
      const files = r.files.flatMap((f) => {
        const root = rootIndexOf(open, f.rootUri);
        return root === undefined ? [] : [{ root, rootUri: f.rootUri, path: f.path, kind: f.kind, added: f.added, removed: f.removed, dirty: f.dirty, saved: f.saved, verified: f.verified, tracked: f.tracked }];
      });
      return {
        id: r.id, tool: r.tool, at: r.at, evidence: r.evidence, state: r.state, caller: r.owner.caller,
        ...(r.owner.agentId !== undefined ? { agentId: r.owner.agentId } : {}),
        files: files.slice(0, 30),
        ...(files.length > 30 ? { filesOmitted: files.length - 30 } : {}),
      };
    });
    return { ...this.changes.overview(), recent: records, drafts: this.drafts.overview(open), roots: open.map((r) => ({ index: r.index, name: r.name })) };
  }

  /** Facts for the Runtimes & Assets page (see runtimes.ts). */
  private runtimesCache: Runtimes | undefined;

  /** The Runtimes & Assets view, or undefined while this host runs without an Asset Manager (never the case in the product). */
  private runtimesView(): Runtimes | undefined {
    const { assets, eval: ev, runtimeSettings } = this.deps;
    if (!assets || !ev || !runtimeSettings) return undefined;
    this.runtimesCache ??= new Runtimes({
      assets, eval: ev, settings: runtimeSettings, platform: this.deps.facts.platform, arch: this.deps.facts.arch, remoteName: this.deps.facts.remoteName,
      isTrusted: () => this.deps.facts.isTrusted(), generation: () => this.lease?.generation,
      grammars: () => {
        try {
          const report = astOf(this.deps.native.api, this.parseCache())?.grammarStatus();
          if (!report) return undefined;
          const count = (s: string): number => report.grammars.filter((g) => g.state === s).length;
          return { release: report.release, total: report.grammars.length, linked: count("linked"), installed: count("installed"), notInstalled: count("notInstalled"), invalid: count("invalid"), downloadsAllowed: this.deps.grammarFetch?.() !== undefined };
        } catch {
          return undefined;
        }
      },
    });
    return this.runtimesCache;
  }

  private async inspectRuntimes(): Promise<Record<string, unknown>> {
    const v = this.runtimesView();
    if (!v) throw new ProtocolError("UnsupportedCapability", "runtime management is not available on this host");
    return { ...(await v.facts(AbortSignal.timeout(15_000))) };
  }

  private async runtimesAct(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    const v = this.runtimesView();
    if (!v) throw new ProtocolError("UnsupportedCapability", "runtime management is not available on this host");
    return { ...(await v.act(p)) };
  }

  /** What this host can do and why not (read-only; the gateway's tool registry stays the only authority over tools). */
  private inspectCapabilities(): Record<string, unknown> {
    return { rows: hostCapabilities({ native: this.deps.native, trusted: this.deps.facts.isTrusted(), remoteName: this.deps.facts.remoteName, artifactsEnabled: this.deps.scratch !== undefined }), parseCache: this.astCache ? (JSON.parse(this.astCache.stats()) as unknown) : null };
  }

  private requireTrusted(): void {
    if (!this.deps.facts.isTrusted()) throw new ProtocolError("UntrustedWorkspace", "this workspace is not trusted");
  }

  private async skillsList(): Promise<Record<string, unknown>> {
    this.requireTrusted();
    const folders = this.deps.facts.workspaceRoots();
    const roots = folders.map((r) => ({ index: r.index, path: r.scheme === "file" ? fileURLToPath(r.uri) : undefined }));
    const { skills, problems } = await discoverSkills(roots, this.deps.home, this.deps.capabilitiesEnabled?.());
    return { skills: skills.map((s) => ({ name: s.name, description: s.description, scope: s.scope, root: s.root, location: s.location, userInvocable: s.userInvocable, disableModelInvocation: s.disableModelInvocation, shadows: s.shadows, ...(s.root !== undefined && folders.length > 1 ? { rootName: folders.find((r) => r.index === s.root)?.name } : {}) })), problems };
  }

  private applyCapabilities(p: Record<string, unknown>): Record<string, unknown> {
    const parsed = parseEffective(p);
    if (!parsed) throw new ProtocolError("InvalidRequest", "invalid capability context");
    const next = parsed.rules.length === 0 && parsed.skills === null ? undefined : parsed;
    if (JSON.stringify(next) !== JSON.stringify(this.capabilities)) {
      this.capabilities = next;
      this.cache.clear(); // instructions and skills are cached
    }
    return { rules: parsed.rules.length };
  }

  private async contextBuild(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requireTrusted();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 20_000);
    try {
      const r = await buildContext(
        { files: this.deps.files, editor: this.deps.editor, roots: this.deps.facts.workspaceRoots(), cache: this.cache, home: this.deps.home, signal: ac.signal, capabilities: this.capabilities, capabilitiesEnabled: this.deps.capabilitiesEnabled?.() },
        { include: Array.isArray(p["include"]) ? (p["include"] as SourceId[]) : undefined, maxBytes: typeof p["maxBytes"] === "number" ? Math.min(200_000, p["maxBytes"]) : 32_768 },
      );
      return { text: r.text, sources: r.sources, totalBytes: r.totalBytes, maxBytes: r.maxBytes, droppedSources: r.droppedSources };
    } finally {
      clearTimeout(timer);
    }
  }

  private async setLease(req: Envelope): Promise<BridgeReply> {
    const g = req.payload["generation"];
    const w = req.payload["workspaceIdentity"];
    if (typeof g !== "number" || !Number.isSafeInteger(g) || g < 0 || typeof w !== "string" || w.length === 0 || w.length > 128) {
      return this.fail(req, new ProtocolError("InvalidRequest", "invalid lease"));
    }
    // A different activation (or one whose predecessor could not be fully stopped) is entered only after the previous one has
    // demonstrably drained. Until then nothing is admitted, and a lease that cannot be granted safely is refused, never swapped.
    if (this.lease === undefined || this.lease.generation !== g || this.lease.workspaceIdentity !== w || this.undrained.length > 0) {
      this.lease = undefined;
      const d = await this.drain();
      if (!d.drained) return this.fail(req, new ProtocolError("Conflict", `the previous activation has not finished stopping (${describeBlockers(d.blockers)}); the lease was not changed`));
    }
    this.lease = { generation: g, workspaceIdentity: w };
    return this.reply(okResponse(req, this.id(), { drained: true, blockers: [] }));
  }

  /**
   * Final-execution fence: the call must carry exactly the window, workspace identity and generation this host was
   * told are active. A mismatch fails; it is never executed against whatever is active now.
   */
  private async exec(req: Envelope): Promise<BridgeReply> {
    const env = parseExecution(req.payload);
    if (this.deps.now() > env.deadlineUnixMs) throw new ProtocolError("DeadlineExceeded", "deadline passed before execution");
    if (this.lease === undefined) throw new ProtocolError("NotActive", "this workspace is not active");
    if (env.windowInstanceId !== this.boundWindow || env.activationGeneration !== this.lease.generation || env.workspaceIdentity !== this.lease.workspaceIdentity) {
      throw new ProtocolError("WorkspaceChanged", "the active workspace changed since this call was created");
    }
    const entry = env.tool === "workspace_info" ? undefined : CATALOG[env.tool];
    if (env.tool !== "workspace_info" && !entry) throw new ProtocolError("UnsupportedCapability", "tool is not available");
    const category: Category = env.tool === "workspace_info" ? "read" : entry!.category;
    if (category !== env.category) throw new ProtocolError("InvalidRequest", "category does not match the tool");
    assertRootBinding(env, this.deps.facts.workspaceRoots());
    // A path policy confines only tools that declare it; everything else (and any tool without a class) is refused before it runs.
    assertPathClass(env.tool, entry === undefined ? "pure" : entry.pathClass, env);
    // Declared capability: only workspace_info works in an untrusted workspace.
    if (env.tool !== "workspace_info" && !this.deps.facts.isTrusted()) throw new ProtocolError("UntrustedWorkspace", "this workspace is not trusted; file, search, Git and command tools are disabled");
    // A call made by the code of an eval cell: its parent must be an eval call that runs here for the same window, workspace,
    // activation and principal (and managed agent). It ends when its parent ends.
    let parentSignal: AbortSignal | undefined;
    if (env.parentOperationId !== undefined) {
      const parent = this.runningEnvs.get(env.parentOperationId);
      const same = parent !== undefined && parent.tool === "execute" && parent.callerId === env.callerId && parent.windowInstanceId === env.windowInstanceId && parent.workspaceIdentity === env.workspaceIdentity && parent.activationGeneration === env.activationGeneration && parent.agentId === env.agentId && parent.attemptGeneration === env.attemptGeneration;
      parentSignal = same ? this.running.get(env.parentOperationId)?.signal : undefined;
      if (parentSignal === undefined || parentSignal.aborted) throw new ProtocolError("Cancelled", "the eval call that made this request is not running on this host");
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(1, env.deadlineUnixMs - this.deps.now()));
    const endWithParent = (): void => ac.abort();
    parentSignal?.addEventListener("abort", endWithParent, { once: true });
    this.running.set(env.operationId, ac);
    this.runningEnvs.set(env.operationId, env);
    let result: ToolResult;
    try {
      result = entry === undefined
        ? this.workspaceInfo(env)
        : await entry.run(env.args as Record<string, unknown>, this.toolCtx(ac.signal, env), env);
    } finally {
      if (category === "execute" && this.leaseIs(env)) this.changes.observeProcess(env);
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", endWithParent);
      if (this.running.get(env.operationId) === ac) {
        this.running.delete(env.operationId);
        this.runningEnvs.delete(env.operationId);
      }
    }
    // A reference read can span several awaits (Git, processes, artifacts); what it read belongs to the activation it started in.
    if (env.tool === "resource_read" && !this.leaseIs(env)) throw new ProtocolError("WorkspaceChanged", "the active workspace changed while the resource was being read");
    return this.reply(okResponse(req, this.id(), { content: result.content, structuredContent: result.structuredContent }));
  }

  /** The context every tool runs with (also used by the user-facing inspection calls). */
  private toolCtx(signal: AbortSignal, env?: ExecutionEnvelope): ToolCtx {
    const roots = this.deps.facts.workspaceRoots();
    const editor = env === undefined ? this.deps.editor : journalled(this.deps.editor, this.deps.files, roots, this.changes, env, () => this.leaseIs(env));
    const ctx: ToolCtx = { artifacts: this.artifacts, execLog: this.execLog, problems: this.problems, changes: this.changes, drafts: this.drafts, files: this.deps.files, editor, roots, signal, memory: (id) => this.deps.memory(id), plans: (id) => this.deps.plans?.(id), agents: (id) => this.deps.agents.open(id), context: env?.contextFilter ? new ContextCache() : this.cache, home: this.deps.home, capabilities: narrowed(this.capabilities, env?.contextFilter), capabilitiesEnabled: this.deps.capabilitiesEnabled?.(), regex: this.deps.native.api ? (p, ci) => new this.deps.native.api!.RegexSearch(p, ci) : undefined, ast: astOf(this.deps.native.api, this.parseCache()), edit: editOf(this.deps.native.api), minimize: minimizeOf(this.deps.native.api), proposals: this.proposals, processes: this.processes, shellWorker: this.deps.shellWorker, shellSessions: this.shellSessions, commitPlans: this.commitPlans, reviews: this.reviews, experiments: this.experiments, isolation: isolationOf(this.deps.native.api), scratch: this.deps.scratch, vcs: vcsOf(this.deps.native.api), grammarFetch: this.deps.grammarFetch, debug: this.debug, eval: this.deps.eval, assets: this.deps.assets, leaseIs: (e) => this.leaseIs(e), workspaceInfo: (e) => this.workspaceInfo(e), hostStatus: () => ({ trusted: this.deps.facts.isTrusted(), remoteName: this.deps.facts.remoteName, rows: hostCapabilities({ native: this.deps.native, trusted: this.deps.facts.isTrusted(), remoteName: this.deps.facts.remoteName, artifactsEnabled: this.deps.scratch !== undefined }) }) };
    return env === undefined ? ctx : confineToolCtx(ctx, env, this.deps.native.api?.PathPolicy, this.deps.facts.platform);
  }

  /** The window's folders changed: anything cached about the old list is dropped (parsed files are keyed by root index). */
  foldersChanged(): void {
    this.problems.clear(); // stored problems name files of the folders that were open when they were captured
    this.cache.clear();
    this.astCache = undefined;
  }

  /** The activation's parse cache (created on first use; dropped with the activation). Never shared across activations. */
  private parseCache(): AstCacheHandle | undefined {
    const api = this.deps.native.api;
    if (this.astCache === undefined && api?.AstCache !== undefined) this.astCache = new api.AstCache(64, 64 * 1024 * 1024);
    return this.astCache;
  }

  /** Whether `env` still belongs to the active workspace activation. */
  private leaseIs(env: ExecutionEnvelope): boolean {
    return this.lease !== undefined && this.lease.generation === env.activationGeneration && this.lease.workspaceIdentity === env.workspaceIdentity && this.boundWindow === env.windowInstanceId;
  }

  workspaceInfo(env: ExecutionEnvelope): ToolResult {
    const memory = this.deps.memory(env.workspaceIdentity);
    const found = memory === undefined ? undefined : scanMemoryRules(memory, env.callerId);
    const info: WorkspaceInfoResult = {
      tool: "workspace_info",
      version: this.deps.identity.componentVersion,
      protocolVersion: this.deps.identity.protocolVersion,
      remoteName: this.deps.facts.remoteName,
      platform: this.deps.facts.platform,
      arch: this.deps.facts.arch,
      trusted: this.deps.facts.isTrusted(),
      native: this.deps.native.state,
      workspaceIdentity: env.workspaceIdentity,
      generation: env.activationGeneration,
      roots: this.deps.facts.workspaceRoots().map((r) => {
        const id = env.roots?.ids[r.index];
        return id === undefined ? r : { ...r, id };
      }),
      ...(env.roots !== undefined ? { rootTopology: env.roots.topology } : {}),
      projectContext: { call: "project_context {\"mode\":\"manifest\"}, then include instructions and memory for the project rules", memoryRules: found?.verified.length ?? 0, memoryNotes: found?.pendingTotal ?? 0 },
    };
    return { content: [{ type: "text", text: JSON.stringify(info, null, 2) }], structuredContent: info as unknown as Record<string, unknown> };
  }

  /**
   * The bridge commands are callable by every extension in the extension host, so possession of the pairing proof is
   * what makes a caller THE UI companion. The first hello claims the host; every later frame must carry the same proof.
   * (This cannot stop an extension that registers the command before this one: that is the same trust level as any
   * extension in the host, see docs/security.md.)
   */
  private checkPairing(req: Envelope): ProtocolError | undefined {
    const proof = req.proof;
    const wellFormed = typeof proof === "string" && proof.length >= 32 && proof.length <= 256;
    if (this.pairing === undefined) {
      if (req.method === "hello" && wellFormed) {
        this.pairing = createHash("sha256").update(proof).digest();
        return undefined;
      }
      return new ProtocolError("InvalidRequest", "the bridge is not paired: hello with a proof is required first");
    }
    if (wellFormed && timingSafeEqual(createHash("sha256").update(proof).digest(), this.pairing)) return undefined;
    return new ProtocolError("InvalidRequest", "the bridge is claimed by another caller; reload the window if the editor restarted its extensions");
  }

  private hello(req: Envelope): BridgeReply {
    const w = req.windowInstanceId;
    if (w === undefined) return this.fail(req, new ProtocolError("InvalidRequest", "hello requires a windowInstanceId"));
    if (this.boundWindow !== w && this.capabilities !== undefined) {
      this.capabilities = undefined; // another window has other definitions
      this.cache.clear();
    }
    this.boundWindow = w;
    return this.reply(okResponse(req, this.id(), {
      ...this.deps.identity,
      remoteName: this.deps.facts.remoteName,
      platform: this.deps.facts.platform,
      arch: this.deps.facts.arch,
      native: this.deps.native.state,
    }));
  }

  /**
   * Gives the eval cells of this host their way to the gateway: this window's own authenticated connection. The capability bridge
   * built on it can only ask the gateway to run a call as a child of a running eval call; it can run nothing itself.
   */
  attachGateway(link: GatewayLink): { dispose(): void } {
    let live: GatewayLink | undefined = link;
    this.deps.eval?.setToolBridge(createToolBridge({ link: () => live }));
    return {
      dispose: () => {
        live = undefined;
        this.deps.eval?.setToolBridge(undefined);
      },
    };
  }

  /** Drops the binding and the lease (deactivation): later requests are refused until a new hello. */
  unbind(): Promise<DrainResult> {
    this.boundWindow = undefined;
    this.lease = undefined;
    return this.drain();
  }

  /**
   * Aborts one running call (gateway-initiated cancellation). Unknown ids, finished calls and a stale generation all answer
   * `false` the same way, so the answer never reveals whether another principal's call exists.
   */
  private cancelCall(p: Record<string, unknown>): Record<string, unknown> {
    const id = p["operationId"];
    const g = p["generation"];
    if (typeof id !== "string" || typeof g !== "number") throw new ProtocolError("InvalidRequest", "invalid cancel request");
    const ac = this.running.get(id);
    if (ac === undefined || this.lease?.generation !== g || ac.signal.aborted) return { cancelRequested: false };
    ac.abort();
    return { cancelRequested: true };
  }

  /**
   * The activation ended: aborts every running call, drops everything that belongs to it and stops what it started (processes,
   * shell sessions, debug sessions, kernels, agents), then waits, within one bound, until all of it is demonstrably gone.
   * Never rejects: what is still there after the bound is reported as blockers and stays on record in its own store, so the
   * next drain looks at it again. One drain at a time; concurrent callers share it.
   */
  private drain(): Promise<DrainResult> {
    this.draining ??= this.runDrain().then((r) => {
      this.undrained = r.blockers;
      return r;
    }).finally(() => {
      this.draining = undefined;
    });
    return this.draining;
  }

  private async runDrain(): Promise<DrainResult> {
    try {
      return await this.drainStores();
    } catch {
      // A store that failed while stopping its resources says nothing about them: fail closed, never as drained.
      return { drained: false, blockers: [{ kind: "drain_error", count: 1 }] };
    }
  }

  private async drainStores(): Promise<DrainResult> {
    const deadline = Date.now() + (this.deps.drainMs ?? DRAIN_MS);
    const left = (): number => Math.max(0, deadline - Date.now());
    const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref());
    const bounded = (p: Promise<unknown>): Promise<unknown> => Promise.race([p.catch(() => undefined), pause(left())]);
    // Calls that can change things are waited for first (briefly), so nothing they start lands after the stores below are cleared.
    // A read-only call only needs the abort: its result is fenced by the lease check.
    const effectful = (): number => [...this.runningEnvs.values()].filter((e) => e.category !== "read").length;
    for (const ac of this.running.values()) ac.abort();
    const callsEnd = Date.now() + Math.min(left(), CALLS_SETTLE_MS);
    while (effectful() > 0 && Date.now() < callsEnd) await pause(10);
    this.cache.clear(); // cached context belongs to the workspace that was active
    this.proposals.clear();
    this.commitPlans.clear();
    this.drafts.clear();
    // `problems` is deliberately kept: the user may copy a prompt first and activate afterwards. A folder change clears it.
    this.artifacts.clear(); // outputs belong to the activation that produced them
    this.changes.clear();
    this.astCache?.reset(); // parses of the previous workspace are never reachable from the next one
    this.reviews.clear();
    this.experiments.clear();
    this.deps.agents.fenceAll(); // agents belong to the generation that created them
    const [processes, debug] = await Promise.all([
      this.processes.clear(left()), // processes belong to the activation that started them
      this.debug.clear(left()), // debug sessions CodeMCP started end with the activation; the user's own are left alone
      bounded(this.shellSessions.closeAll()), // shell sessions too: their state never crosses an activation
      bounded(this.deps.eval?.fence() ?? Promise.resolve()), // kernels and their processes belong to the activation that started them
    ]);
    while (effectful() > 0 && left() > 0) await pause(10);
    const found: DrainBlocker[] = [
      { kind: "call", count: effectful() },
      { kind: "process", count: processes.length },
      { kind: "shell_session", count: this.shellSessions.size },
      { kind: "debug_session", count: debug.length },
      { kind: "eval_kernel", count: this.deps.eval === undefined ? 0 : this.deps.eval.stats().kernels + this.deps.eval.stats().unproven },
    ];
    const blockers = found.filter((b) => b.count > 0);
    return { drained: blockers.length === 0, blockers };
  }

  dispose(): void {
    this.cache.dispose();
    this.astCache?.reset();
    this.artifacts.dispose();
    void this.execLog.dispose();
    void this.deps.eval?.dispose();
  }
}

function fromNativeError(e: unknown): ProtocolError {
  const reason = e instanceof Error ? e.message : "";
  try {
    const parsed = JSON.parse(reason) as { code?: string; message?: string };
    if (typeof parsed.code === "string" && typeof parsed.message === "string") {
      // Re-parse through the TypeScript codec's code list by constructing via a minimal frame check.
      return new ProtocolError(parsed.code as ProtocolError["code"], parsed.message);
    }
  } catch { /* not a structured native error */ }
  return new ProtocolError("Internal", "native validation failed");
}
