import { ProtocolError, sanitizeDiagnostic, type BuildIdentity } from "@codemcp/protocol";
import type { BridgeClient } from "./bridge.js";
import type { GatewayProcess } from "./gateway.js";
import type { CompanionState, Snapshot } from "./status.js";

export interface RuntimeDeps {
  bridge: BridgeClient;
  gateway: GatewayProcess;
  identity: BuildIdentity;
  companionTimeoutMs(): number;
  healthIntervalMs: number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  log(line: string): void;
}

/**
 * Aggregates the bridge and the gateway into one observable snapshot, keeps the bridge healthy
 * (detects a dropped workspace host, reconnects when it returns) and owns teardown.
 */
export class Runtime {
  private companion: CompanionState = { state: "connecting" };
  private listeners = new Set<() => void>();
  private timer: unknown;
  private disposed = false;
  private checking = false;
  private gatewaySub: { dispose(): void } | undefined;

  constructor(private readonly deps: RuntimeDeps) {}

  snapshot(): Snapshot {
    return {
      componentVersion: this.deps.identity.componentVersion,
      protocolVersion: this.deps.identity.protocolVersion,
      windowInstanceId: this.deps.bridge.windowInstanceId,
      companion: this.companion,
      gateway: this.deps.gateway.state,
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
    this.gatewaySub = this.deps.gateway.onDidChange(() => this.emit());
    this.timer = this.deps.setInterval(() => void this.health(), this.deps.healthIntervalMs);
    await Promise.all([this.connectBridge(this.deps.companionTimeoutMs()), this.deps.gateway.start()]);
    this.emit();
  }

  private async connectBridge(timeoutMs: number): Promise<void> {
    try {
      const hello = await this.deps.bridge.connect(timeoutMs);
      this.set({ state: "connected", hello });
    } catch (e) {
      if (this.disposed) return;
      const code = e instanceof ProtocolError ? e.code : "Internal";
      const reason = sanitizeDiagnostic(e instanceof Error ? e.message : "connection failed");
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
          const reason = sanitizeDiagnostic(e instanceof Error ? e.message : "ping failed");
          this.deps.log(`workspace host unreachable: ${reason}`);
          this.set({ state: "disconnected", reason });
        }
      } else if (this.companion.state === "disconnected" || this.companion.state === "missing") {
        await this.connectBridge(1000);
      }
    } finally {
      this.checking = false;
    }
  }

  async restartGateway(): Promise<void> {
    await this.deps.gateway.stop();
    await this.deps.gateway.start();
    this.emit();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== undefined) this.deps.clearInterval(this.timer);
    this.gatewaySub?.dispose();
    this.deps.bridge.dispose();
    this.listeners.clear();
    await this.deps.gateway.stop();
  }
}
