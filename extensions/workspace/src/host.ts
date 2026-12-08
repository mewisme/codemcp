import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  BRIDGE_COMMANDS, ProtocolError, encodeEnvelope, errorResponse, okResponse, parseEnvelope, parseExecution,
  type BuildIdentity, type Category, type Envelope, type ExecutionEnvelope, type NativeState, type WorkspaceInfoResult,
  type WorkspaceRoot,
} from "@codemcp/protocol";
import { CATALOG, type MemoryHandle, type ToolCtx } from "./catalog.js";
import type { AgentEngineHandle } from "./native.js";
import { ContextCache, buildContext, type SourceId } from "./context.js";
import { discoverSkills } from "./skills.js";
import { fileURLToPath } from "node:url";
import { readFile as readFileBytes } from "node:fs/promises";
import { resolve as resolvePath, sep } from "node:path";
import { runGitRaw } from "./git.js";
import { astOf } from "./ast.js";
import type { GrammarFetch } from "./grammars.js";
import { editOf, ProposalStore, proposalDetail } from "./edit.js";
import { CommitPlanStore, planDetail, vcsOf } from "./gitops.js";
import { ExperimentStore, experimentOverview, isolationOf } from "./experiment.js";
import { ReviewStore, reviewOverview } from "./review.js";
import { DebugRegistry } from "./debug.js";
import { ProcessSupervisor } from "./processes.js";
import type { EditorApi } from "./editor-api.js";
import type { FileAccess, ToolResult } from "./files.js";
import type { NativeApi } from "./native.js";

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
  /** Agent engines per workspace identity. `fenceAll` stops every running agent (lease change or deactivation). */
  agents: { open(identity: string): AgentEngineHandle | undefined; fenceAll(): void };
  /** Private directory for isolated copies (experiments); undefined disables them. */
  scratch?: string | undefined;
  /** Home directory of this host (personal skills). */
  home: string | undefined;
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
  private seq = 0;
  /**
   * Calls currently executing. A lease change or unbind aborts them: an operation started for the previous
   * workspace must not keep running (or finish writing) after the active workspace changed.
   */
  private readonly running = new Set<AbortController>();
  private readonly cache = new ContextCache();
  private readonly proposals = new ProposalStore();
  private readonly processes = new ProcessSupervisor();
  private readonly commitPlans = new CommitPlanStore();
  private readonly reviews = new ReviewStore();
  private readonly experiments = new ExperimentStore(Date.now, () => isolationOf(this.deps.native.api));
  private readonly debug: DebugRegistry;

  constructor(readonly deps: HostDeps) {
    this.cache.attach(deps.editor);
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
          return this.setLease(req);
        case "lease.clear":
          this.lease = undefined;
          this.abortRunning();
          return this.reply(okResponse(req, this.id(), {}));
        case "exec":
          return await this.exec(req);
        case "memory.call":
          return this.reply(okResponse(req, this.id(), this.memoryCall(req.payload)));
        case "agents.monitor":
          return this.reply(okResponse(req, this.id(), this.agentsMonitor(req.payload)));
        case "inspect.subject":
          return this.reply(okResponse(req, this.id(), await this.inspectSubject(req.payload)));
        case "inspect.work":
          return this.reply(okResponse(req, this.id(), this.inspectWork()));
        case "agents.worktree":
          return this.reply(okResponse(req, this.id(), await this.agentsWorktree(req.payload)));
        case "skills.list":
          return this.reply(okResponse(req, this.id(), await this.skillsList()));
        case "context.build":
          return this.reply(okResponse(req, this.id(), await this.contextBuild(req.payload)));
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

  /** The editor user's view of every agent (all controllers) and the right to cancel any of them. */
  private agentsMonitor(p: Record<string, unknown>): Record<string, unknown> {
    const identity = p["identity"];
    if (typeof identity !== "string") throw new ProtocolError("InvalidRequest", "invalid agents request");
    const h = this.deps.agents.open(identity);
    if (!h) throw new ProtocolError("UnsupportedCapability", "agents need the native module, which is unavailable");
    const cancel = p["cancel"];
    try {
      if (typeof cancel === "string") h.call("monitor_cancel", JSON.stringify({ agentId: cancel }), "editor-user");
      if (typeof p["revive"] === "string") h.call("monitor_revive", JSON.stringify({ agentId: p["revive"], message: p["message"] }), "editor-user");
      if (typeof p["discard"] === "string") h.call("monitor_discard", JSON.stringify({ agentId: p["discard"], force: p["force"] === true }), "editor-user");
      return JSON.parse(h.call("monitor", "{}", "editor-user")) as Record<string, unknown>;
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
   * The files an isolated agent changed and, for one of them, the text before (baseline) and after, for the editor's
   * diff view. Text files up to 1 MiB only; this is the user's own view and never an MCP path.
   */
  private async agentsWorktree(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    const identity = p["identity"];
    const agentId = p["agentId"];
    if (typeof identity !== "string" || typeof agentId !== "string") throw new ProtocolError("InvalidRequest", "invalid agents request");
    const h = this.deps.agents.open(identity);
    if (!h) throw new ProtocolError("UnsupportedCapability", "agents need the native module, which is unavailable");
    let info: { path: string; baselineTree: string; changes: { files: { path: string; status: string; binary: boolean }[] }; state: string };
    try {
      info = JSON.parse(h.call("monitor_worktree", JSON.stringify({ agentId }), "editor-user")) as typeof info;
    } catch (e) {
      try {
        const parsed = JSON.parse(e instanceof Error ? e.message : "") as { code?: string; message?: string };
        if (typeof parsed.code === "string" && typeof parsed.message === "string") throw new ProtocolError(parsed.code as ProtocolError["code"], parsed.message);
      } catch (inner) {
        if (inner instanceof ProtocolError) throw inner;
      }
      throw new ProtocolError("Internal", "agent operation failed");
    }
    const path = p["path"];
    if (path === undefined) return { state: info.state, files: info.changes.files };
    const file = info.changes.files.find((f) => f.path === path);
    if (typeof path !== "string" || !file) throw new ProtocolError("InvalidRequest", "that file is not among the agent's changes");
    if (file.binary) throw new ProtocolError("UnsupportedCapability", "binary files cannot be shown as text");
    const ac = new AbortController();
    const before = file.status === "A" ? { code: 0, stdout: Buffer.alloc(0) } : await runGitRaw(["show", `${info.baselineTree}:${path}`], info.path, ac.signal, { maxBytes: 1_048_576 });
    if (before.code !== 0) throw new ProtocolError("Internal", "the baseline of the file could not be read");
    let after: Buffer = Buffer.alloc(0);
    if (file.status !== "D") {
      const abs = resolvePath(info.path, ...path.split("/"));
      if (!abs.startsWith(resolvePath(info.path) + sep)) throw new ProtocolError("InvalidRequest", "that file is not among the agent's changes");
      after = await readFileBytes(abs).catch(() => Buffer.alloc(0));
    }
    if (after.length > 1_048_576 || before.stdout.length > 1_048_576) throw new ProtocolError("InvalidRequest", "the file is larger than 1 MiB");
    if (before.stdout.includes(0) || after.includes(0)) throw new ProtocolError("UnsupportedCapability", "binary files cannot be shown as text");
    return { path, status: file.status, before: before.stdout.toString("utf8"), after: after.toString("utf8") };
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
      const d = kind === "proposal" ? await proposalDetail(c, id) : await planDetail(c, id);
      return { kind, id, text: d.text, stale: d.stale };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The user's overview of reviews and experiments of this workspace (no content, counts and states only). */
  private inspectWork(): Record<string, unknown> {
    this.requireTrusted();
    return { reviews: this.reviews.list().slice(-20).map(reviewOverview), experiments: this.experiments.list().map(experimentOverview) };
  }

  private requireTrusted(): void {
    if (!this.deps.facts.isTrusted()) throw new ProtocolError("UntrustedWorkspace", "this workspace is not trusted");
  }

  private async skillsList(): Promise<Record<string, unknown>> {
    this.requireTrusted();
    const roots = this.deps.facts.workspaceRoots().map((r) => ({ index: r.index, path: r.scheme === "file" ? fileURLToPath(r.uri) : undefined }));
    const { skills, problems } = await discoverSkills(roots, this.deps.home);
    return { skills: skills.map((s) => ({ name: s.name, description: s.description, scope: s.scope, root: s.root, location: s.location, userInvocable: s.userInvocable, disableModelInvocation: s.disableModelInvocation, shadows: s.shadows })), problems };
  }

  private async contextBuild(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requireTrusted();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 20_000);
    try {
      const r = await buildContext(
        { files: this.deps.files, editor: this.deps.editor, roots: this.deps.facts.workspaceRoots(), cache: this.cache, home: this.deps.home, signal: ac.signal },
        { include: Array.isArray(p["include"]) ? (p["include"] as SourceId[]) : undefined, maxBytes: typeof p["maxBytes"] === "number" ? Math.min(200_000, p["maxBytes"]) : 32_768 },
      );
      return { text: r.text, sources: r.sources, totalBytes: r.totalBytes, maxBytes: r.maxBytes, droppedSources: r.droppedSources };
    } finally {
      clearTimeout(timer);
    }
  }

  private setLease(req: Envelope): BridgeReply {
    const g = req.payload["generation"];
    const w = req.payload["workspaceIdentity"];
    if (typeof g !== "number" || !Number.isSafeInteger(g) || g < 0 || typeof w !== "string" || w.length === 0 || w.length > 128) {
      return this.fail(req, new ProtocolError("InvalidRequest", "invalid lease"));
    }
    if (this.lease === undefined || this.lease.generation !== g || this.lease.workspaceIdentity !== w) this.abortRunning();
    this.lease = { generation: g, workspaceIdentity: w };
    return this.reply(okResponse(req, this.id(), {}));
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
    // Declared capability: only workspace_info works in an untrusted workspace.
    if (env.tool !== "workspace_info" && !this.deps.facts.isTrusted()) throw new ProtocolError("UntrustedWorkspace", "this workspace is not trusted; file, search, Git and command tools are disabled");
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(1, env.deadlineUnixMs - this.deps.now()));
    this.running.add(ac);
    let result: ToolResult;
    try {
      result = entry === undefined
        ? this.workspaceInfo(env)
        : await entry.run(env.args as Record<string, unknown>, this.toolCtx(ac.signal), env);
    } finally {
      clearTimeout(timer);
      this.running.delete(ac);
    }
    return this.reply(okResponse(req, this.id(), { content: result.content, structuredContent: result.structuredContent }));
  }

  /** The context every tool runs with (also used by the user-facing inspection calls). */
  private toolCtx(signal: AbortSignal): ToolCtx {
    return { files: this.deps.files, editor: this.deps.editor, roots: this.deps.facts.workspaceRoots(), signal, memory: (id) => this.deps.memory(id), agents: (id) => this.deps.agents.open(id), context: this.cache, home: this.deps.home, regex: this.deps.native.api ? (p, ci) => new this.deps.native.api!.RegexSearch(p, ci) : undefined, ast: astOf(this.deps.native.api), edit: editOf(this.deps.native.api), proposals: this.proposals, processes: this.processes, commitPlans: this.commitPlans, reviews: this.reviews, experiments: this.experiments, isolation: isolationOf(this.deps.native.api), scratch: this.deps.scratch, vcs: vcsOf(this.deps.native.api), grammarFetch: this.deps.grammarFetch, debug: this.debug };
  }

  workspaceInfo(env: ExecutionEnvelope): ToolResult {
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
      roots: this.deps.facts.workspaceRoots(),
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
    this.boundWindow = w;
    return this.reply(okResponse(req, this.id(), {
      ...this.deps.identity,
      remoteName: this.deps.facts.remoteName,
      platform: this.deps.facts.platform,
      arch: this.deps.facts.arch,
      native: this.deps.native.state,
    }));
  }

  /** Drops the binding and the lease (deactivation): later requests are refused until a new hello. */
  unbind(): void {
    this.boundWindow = undefined;
    this.lease = undefined;
    this.abortRunning();
  }

  private abortRunning(): void {
    for (const ac of this.running) ac.abort();
    this.cache.clear(); // cached context belongs to the workspace that was active
    this.proposals.clear();
    this.commitPlans.clear();
    this.reviews.clear();
    this.experiments.clear();
    void this.processes.clear(); // processes belong to the activation that started them
    void this.debug.clear(); // debug sessions CodeMCP started end with the activation; the user's own are left alone
    this.deps.agents.fenceAll(); // agents belong to the generation that created them
  }

  dispose(): void {
    this.cache.dispose();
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
