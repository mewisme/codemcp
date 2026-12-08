import { randomUUID } from "node:crypto";
import {
  BRIDGE_COMMANDS, ProtocolError, encodeEnvelope, errorResponse, okResponse, parseEnvelope, parseExecution,
  type BuildIdentity, type Category, type Envelope, type ExecutionEnvelope, type NativeState, type WorkspaceInfoResult,
  type WorkspaceRoot,
} from "@codemcp/protocol";
import { CATALOG } from "./catalog.js";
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
  native: { state: NativeState; api?: NativeApi | undefined };
  facts: HostFacts;
  files: FileAccess;
  editor: EditorApi;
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
  private boundWindow: string | undefined;
  private lease: Lease | undefined;
  private seq = 0;
  /**
   * Calls currently executing. A lease change or unbind aborts them: an operation started for the previous
   * workspace must not keep running (or finish writing) after the active workspace changed.
   */
  private readonly running = new Set<AbortController>();

  constructor(readonly deps: HostDeps) {}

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
        : await entry.run(env.args as Record<string, unknown>, { files: this.deps.files, editor: this.deps.editor, roots: this.deps.facts.workspaceRoots(), signal: ac.signal }, env);
    } finally {
      clearTimeout(timer);
      this.running.delete(ac);
    }
    return this.reply(okResponse(req, this.id(), { content: result.content, structuredContent: result.structuredContent }));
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
