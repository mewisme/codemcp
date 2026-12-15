import {
  BRIDGE_COMMANDS, ProtocolError, checkCompatibility, encodeEnvelope, makeRequest, parseEnvelope, unwrapResponse,
  type BuildIdentity, type HelloResult,
} from "@codemcp/protocol";
import { t } from "../i18n.js";

export interface BridgeDeps {
  executeCommand(command: string, ...args: unknown[]): PromiseLike<unknown>;
  getCommands(): PromiseLike<string[]>;
  now(): number;
  newId(): string;
  /** 256 bits of fresh randomness, hex encoded: the pairing secret of this bridge instance. */
  newSecret(): string;
  sleep(ms: number): Promise<void>;
}

interface Reply {
  instanceNonce: string;
  frame: string;
}

function isReply(v: unknown): v is Reply {
  return typeof v === "object" && v !== null && typeof (v as Reply).instanceNonce === "string" && typeof (v as Reply).frame === "string";
}

/**
 * UI → workspace companion client. Guarantees on every call:
 *  - the request carries this window's `windowInstanceId` and an absolute deadline;
 *  - the reply must echo the callee nonce learned at `hello` (detects a command impostor / wrong host);
 *  - the reply must correlate with the request and carry the same window id;
 *  - the call is bounded by a timeout and fails with a typed error.
 */
export class BridgeClient {
  private nonce: string | undefined;
  private disposed = false;
  /** Pairing secret: the first caller to say hello with it owns the workspace host's bridge; nobody else can use it. */
  private readonly proof: string;

  constructor(
    private readonly deps: BridgeDeps,
    private readonly identity: BuildIdentity,
    readonly windowInstanceId: string,
  ) {
    this.proof = deps.newSecret();
  }

  /** Waits for the companion's command, performs `hello`, enforces version compatibility. */
  async connect(companionTimeoutMs: number): Promise<HelloResult> {
    const end = this.deps.now() + companionTimeoutMs;
    for (;;) {
      this.assertLive();
      if ((await this.deps.getCommands()).includes(BRIDGE_COMMANDS.hello)) break;
      if (this.deps.now() >= end) {
        throw new ProtocolError("TransportUnavailable", t("ui.bridge.workspace_companion_is_not_installed_or"));
      }
      await this.deps.sleep(250);
    }
    const hello = await this.roundTrip(BRIDGE_COMMANDS.hello, "hello", { ...this.identity }, Math.min(5000, companionTimeoutMs), true);
    const result = hello as unknown as HelloResult;
    const bad = checkCompatibility(this.identity, result);
    if (bad) {
      this.nonce = undefined;
      throw bad;
    }
    return result;
  }

  async call(method: string, payload: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    if (this.nonce === undefined) throw new ProtocolError("TransportUnavailable", t("ui.bridge.bridge_is_not_connected"));
    return this.roundTrip(BRIDGE_COMMANDS.call, method, payload, timeoutMs, false);
  }

  private async roundTrip(command: string, method: string, payload: Record<string, unknown>, timeoutMs: number, adoptNonce: boolean): Promise<Record<string, unknown>> {
    this.assertLive();
    const id = `u-${this.deps.newId()}`;
    const deadline = this.deps.now() + timeoutMs;
    const frame = encodeEnvelope(makeRequest(id, method, payload, { windowInstanceId: this.windowInstanceId, deadlineUnixMs: deadline, proof: this.proof }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ProtocolError("DeadlineExceeded", t("ui.bridge.workspace_host_did_not_answer_in"))), timeoutMs);
    });
    let raw: unknown;
    try {
      raw = await Promise.race([Promise.resolve(this.deps.executeCommand(command, frame)), timeout]);
    } catch (e) {
      if (e instanceof ProtocolError) throw e;
      throw new ProtocolError("TransportUnavailable", t("ui.bridge.workspace_command_failed"));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    this.assertLive();
    if (!isReply(raw)) throw new ProtocolError("InvalidRequest", t("ui.bridge.workspace_reply_has_an_unexpected_shape"));
    if (adoptNonce) this.nonce = raw.instanceNonce;
    else if (raw.instanceNonce !== this.nonce) {
      throw new ProtocolError("WorkspaceChanged", t("ui.bridge.reply_came_from_a_different_workspace"));
    }
    const response = parseEnvelope(raw.frame);
    if (response.windowInstanceId !== undefined && response.windowInstanceId !== this.windowInstanceId) {
      throw new ProtocolError("WorkspaceChanged", t("ui.bridge.reply_is_bound_to_another_window"));
    }
    return unwrapResponse(response, id);
  }

  private assertLive(): void {
    if (this.disposed) throw new ProtocolError("Cancelled", "bridge client disposed");
  }

  dispose(): void {
    this.disposed = true;
    this.nonce = undefined;
  }
}
