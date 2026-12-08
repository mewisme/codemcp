import { randomUUID } from "node:crypto";
import {
  BRIDGE_COMMANDS, ProtocolError, encodeEnvelope, errorResponse, okResponse, parseEnvelope,
  type BuildIdentity, type Envelope, type NativeState,
} from "@codemcp/protocol";
import type { NativeApi } from "./native.js";

export { BRIDGE_COMMANDS };

export interface HostFacts {
  remoteName: string | null;
  platform: string;
  arch: string;
  isTrusted(): boolean;
  workspaceFolderCount(): number;
}

export interface HostDeps {
  identity: BuildIdentity;
  native: { state: NativeState; api?: NativeApi | undefined };
  facts: HostFacts;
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
  private seq = 0;

  constructor(private readonly deps: HostDeps) {}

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

  handle(frame: unknown): BridgeReply {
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

  /** Drops the binding (deactivation): later requests are refused until a new hello. */
  unbind(): void {
    this.boundWindow = undefined;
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
