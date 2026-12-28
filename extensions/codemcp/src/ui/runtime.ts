import { ProtocolError, sanitizeDiagnostic, type BuildIdentity } from "@codemcp/protocol";
import type { BridgeClient } from "./bridge.js";
import type { Coordination } from "./coordination.js";
import type { GatewaySupervisor } from "./supervisor.js";
import type { CompanionState, Snapshot } from "./status.js";
import { t } from "../i18n.js";

export interface RuntimeDeps {
  bridge: BridgeClient;
  supervisor: GatewaySupervisor;
  coordination: Coordination;
  identity: BuildIdentity;
  /** This window's workspace folder names, in root index order. */
  folders?(): string[];
  /** The name the editor gives this window's workspace; undefined without one. */
  workspaceName?(): string | undefined;
  companionTimeoutMs(): number;
  healthIntervalMs: number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  log(line: string): void;
}

/**
 * Applies settings the gateway keeps only in memory: `push` runs once for every gateway process this window attaches to, whether or not a
 * request failed in between and whoever owned the previous process. A push that did not reach the gateway (it resolves with false) is
 * due again at the next look; one the gateway refused is not.
 */
export class GatewayFollower {
  private pushedTo: string | undefined;

  constructor(
    /** Identifies the attached gateway (its pid), or undefined while not attached. */
    private readonly attachment: () => string | undefined,
    private readonly push: (why: "attach" | "change") => Promise<boolean>,
  ) {}

  /** Pushes now, for a changed setting. */
  async sync(why: "attach" | "change" = "change"): Promise<void> {
    const to = this.attachment();
    this.pushedTo = to;
    if (!(await this.push(why)) && this.pushedTo === to) this.pushedTo = undefined;
  }

  /** Pushes when the attached gateway has not been given the settings by this window. */
  async follow(): Promise<void> {
    const to = this.attachment();
    if (to === undefined) this.pushedTo = undefined;
    else if (to !== this.pushedTo) await this.sync("attach");
  }
}

/**
 * Aggregates the bridge, the gateway link and the coordination state into one observable snapshot, keeps the
 * bridge healthy (detects a dropped workspace host, tells the gateway, reconnects when it returns) and owns teardown.
 */
export class Runtime {
  private companion: CompanionState = { state: "connecting" };
  private listeners = new Set<() => void>();
  private timer: unknown;
  private disposed = false;
  private checking = false;
  private subs: { dispose(): void }[] = [];

  constructor(private readonly deps: RuntimeDeps) {}

  snapshot(): Snapshot {
    return {
      componentVersion: this.deps.identity.componentVersion,
      protocolVersion: this.deps.identity.protocolVersion,
      windowInstanceId: this.deps.bridge.windowInstanceId,
      companion: this.companion,
      link: this.deps.supervisor.link,
      coordination: this.deps.coordination.view(),
      folders: this.deps.folders?.(),
      workspaceName: this.deps.workspaceName?.(),
    };
  }

  onDidChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private emit(): void {
    if (this.disposed) return;
    for (const l of this.listeners) l();
  }

  async start(): Promise<void> {
    const { supervisor, coordination } = this.deps;
    this.subs.push(
      supervisor.onAttached((client) => {
        void coordination.attach(client, client.helloInfo.snapshot).catch((e: unknown) => {
          this.deps.log(`coordination attach failed: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
        });
      }),
      supervisor.onLink(() => this.emit()),
      coordination.onDidChange(() => this.emit()),
    );
    this.timer = this.deps.setInterval(() => void this.health(), this.deps.healthIntervalMs);
    await Promise.all([this.connectBridge(this.deps.companionTimeoutMs()), supervisor.start()]);
    this.emit();
  }

  private async connectBridge(timeoutMs: number): Promise<void> {
    try {
      const hello = await this.deps.bridge.connect(timeoutMs);
      this.set({ state: "connected", hello });
      void this.deps.coordination.setHostConnected(true);
    } catch (e) {
      if (this.disposed) return;
      const code = e instanceof ProtocolError ? e.code : "Internal";
      const reason = sanitizeDiagnostic(e instanceof Error ? e.message : t("ui.runtime.connection_failed"));
      this.set(code === "ProtocolMismatch" ? { state: "incompatible", reason } : { state: "missing", reason });
    }
  }

  private set(c: CompanionState): void {
    this.companion = c;
    this.emit();
  }

  /** One health probe: ping when connected; try to reconnect when not. Never overlaps itself. */
  async health(): Promise<void> {
    if (this.disposed || this.checking) return;
    this.checking = true;
    try {
      if (this.companion.state === "connected") {
        try {
          await this.deps.bridge.call("ping", {}, 3000);
        } catch (e: unknown) {
          if (this.disposed) return;
          const reason = sanitizeDiagnostic(e instanceof Error ? e.message : t("ui.runtime.ping_failed"));
          this.deps.log(`workspace host unreachable: ${reason}`);
          this.set({ state: "disconnected", reason });
          void this.deps.coordination.setHostConnected(false);
        }
      } else if (this.companion.state === "disconnected" || this.companion.state === "missing") {
        await this.connectBridge(1000);
      }
    } finally {
      this.checking = false;
    }
  }

  async restartGateway(): Promise<void> {
    await this.deps.supervisor.restart();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== undefined) this.deps.clearInterval(this.timer);
    for (const s of this.subs) s.dispose();
    this.deps.bridge.dispose();
    this.deps.coordination.dispose();
    this.listeners.clear();
    await this.deps.supervisor.stop();
  }
}
