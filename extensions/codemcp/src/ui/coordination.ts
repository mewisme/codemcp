import type { PlanProject } from "./project-stores.js";
import {
  ProtocolError, parseExecution, sanitizeDiagnostic,
  type CoordinationSnapshot, type FolderUri, type LeaseState, type WireWindow,
} from "@codemcp/protocol";
import type { IpcClient } from "./ipc-client.js";

export interface CoordinationDeps {
  windowInstanceId: string;
  editor: string;
  environment(): string;
  label(): string;
  folders(): FolderUri[];
  /** Calls the workspace companion (lease fence, tool execution). */
  bridgeCall(method: string, payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>>;
  /** Answers a gateway approval prompt (`ui.approve`). */
  approve(payload: unknown): Promise<Record<string, unknown>>;
  /** Takes a prompt down that the gateway no longer waits for (`ui.approve.withdraw`). */
  withdraw?(approvalId: string): boolean;
  /** The same for a request to move an OAuth grant (`ui.oauth.rebind.withdraw`). */
  withdrawRebind?(requestId: string): boolean;
  /** Answers a gateway OAuth consent request (`ui.oauth.consent`); absent in a window that cannot show one (the request then fails, which is a denial). */
  oauthConsent?(payload: unknown): Promise<Record<string, unknown>>;
  /** Answers a gateway request to move an OAuth grant to the active workspace (`ui.oauth.rebind`); absent in a window that cannot show one (a denial). */
  oauthRebind?(payload: unknown): Promise<Record<string, unknown>>;
  log(line: string): void;
  /** How long work outlives a lost gateway connection; tests shorten it. */
  detachedHoldMs?: number;
}

/** What the UI shows. Derived only from the gateway's authoritative snapshot. */
export interface CoordinationView {
  /** `unknown` while detached from the gateway. */
  state: LeaseState | "unknown";
  role: "holder" | "other" | "nobody" | "unknown";
  holderLabel: string | null;
  generation: number;
  blockedReason: string | null;
  windows: WireWindow[];
  youId: string;
}

/** How often, and how soon, a lease the host refused as "still stopping" is asked for again. */
const SYNC_RETRIES = 5;
const SYNC_RETRY_MS = 2000;

/**
 * How long the workspace host keeps its lease, and so the work running under it, while this window has no gateway. A little
 * longer than a new gateway waits for the holder to come back (15 s), after which the workspace is not this window's any more.
 */
const DETACHED_HOLD_MS = 20_000;

/**
 * This window's side of the single-active-workspace protocol: announces its folders, mirrors the gateway's
 * authoritative lease, keeps the workspace host's lease fence in sync (fail-closed), and executes `host.exec`.
 */
export class Coordination {
  private client: IpcClient | undefined;
  private snapshot: CoordinationSnapshot | undefined;
  private hostLease: { generation: number; workspaceIdentity: string } | undefined;
  private hostConnected = false;
  private chain: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(method: string, payload: Record<string, unknown>) => void>();
  private readonly linkListeners = new Set<(up: boolean) => void>();
  private disposed = false;
  private syncRetry: ReturnType<typeof setTimeout> | undefined;
  private detachedHold: ReturnType<typeof setTimeout> | undefined;
  private syncAttempts = 0;
  /** The folder list last announced and the root ids the gateway gave it, in order. */
  private announced: { folders: string; ids: string[]; names: string[] } | undefined;

  constructor(private readonly d: CoordinationDeps) {}

  onDidChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private emit(): void {
    if (!this.disposed) for (const l of this.listeners) l();
  }

  /** Every event the gateway pushes (live trace batches use this); never carries a request. */
  onGatewayEvent(fn: (method: string, payload: Record<string, unknown>) => void): { dispose(): void } {
    this.eventListeners.add(fn);
    return { dispose: () => this.eventListeners.delete(fn) };
  }

  /** The gateway connection came up (true) or went away (false). */
  onLink(fn: (up: boolean) => void): { dispose(): void } {
    this.linkListeners.add(fn);
    return { dispose: () => this.linkListeners.delete(fn) };
  }

  view(): CoordinationView {
    const s = this.snapshot;
    const youId = this.d.windowInstanceId;
    if (!s) return { state: "unknown", role: "unknown", holderLabel: null, generation: 0, blockedReason: null, windows: [], youId };
    const holder = s.windows.find((w) => w.isHolder);
    const held = s.lease.state === "active" || s.lease.state === "transferring";
    return {
      state: s.lease.state,
      role: !held ? "nobody" : s.lease.windowId === youId ? "holder" : "other",
      holderLabel: holder?.label ?? null,
      generation: s.lease.generation,
      blockedReason: s.lease.blockedReason,
      windows: s.windows,
      youId,
    };
  }

  /** The lease new work of this window may start under right now, or undefined (also while a handoff waits). */
  heldLease(): { generation: number; workspaceIdentity: string } | undefined {
    const s = this.snapshot;
    if (!s || !this.holds()) return undefined;
    const me = s.windows.find((w) => w.windowId === this.d.windowInstanceId);
    return me?.workspaceIdentity ? { generation: s.lease.generation, workspaceIdentity: me.workspaceIdentity } : undefined;
  }

  private holds(): boolean {
    return this.snapshot?.lease.state === "active" && this.keptLease() !== undefined;
  }

  /**
   * The lease whose work this window keeps alive. A handoff that waits (`transferring`) waits for exactly that work, and one
   * that reached its deadline (`blocked`, `unknownInflight`) stopped waiting without stopping it, so the lease ends here only
   * when it leaves the window or the person reconciles. The gateway admits nothing new meanwhile.
   */
  private keptLease(): { generation: number; workspaceIdentity: string } | undefined {
    const l = this.snapshot?.lease;
    if (!l?.workspaceIdentity || l.windowId !== this.d.windowInstanceId) return undefined;
    // A blocked lease is only kept, never given to a host that does not have it: whatever that host ran is gone.
    const overdue = l.state === "blocked" && l.blockedReason === "unknownInflight" && this.hostLease?.generation === l.generation;
    if (l.state !== "active" && l.state !== "transferring" && !overdue) return undefined;
    return { generation: l.generation, workspaceIdentity: l.workspaceIdentity };
  }

  /** Called after every (re)attach to the gateway. */
  async attach(client: IpcClient, initial: unknown): Promise<void> {
    this.client = client;
    clearTimeout(this.detachedHold);
    client.handle("host.exec", (p) => this.execute(p));
    client.handle("host.cancel", (p) => this.d.bridgeCall("cancel", { operationId: p["operationId"], generation: p["generation"] }, 5000));
    client.handle("ui.approve", (p) => this.d.approve(p));
    const withdraw = this.d.withdraw;
    if (withdraw) client.handle("ui.approve.withdraw", (p) => Promise.resolve({ withdrawn: typeof p["approvalId"] === "string" && withdraw(p["approvalId"]) }));
    const consent = this.d.oauthConsent;
    if (consent) client.handle("ui.oauth.consent", (p) => consent(p));
    const rebind = this.d.oauthRebind;
    if (rebind) client.handle("ui.oauth.rebind", (p) => rebind(p));
    const withdrawRebind = this.d.withdrawRebind;
    if (withdrawRebind) client.handle("ui.oauth.rebind.withdraw", (p) => Promise.resolve({ withdrawn: typeof p["requestId"] === "string" && withdrawRebind(p["requestId"]) }));
    client.onEvent((method, payload) => {
      if (method === "state.changed") this.setSnapshot(payload["snapshot"]);
      for (const l of [...this.eventListeners]) l(method, payload);
    });
    client.onClose(() => {
      if (this.client !== client) return;
      this.client = undefined;
      this.snapshot = undefined;
      // Nothing new can start while detached: calls come over the connection that is gone, and `execute` needs a snapshot. What
      // runs goes on, because the lease outlives its gateway. It ends when the next snapshot has no lease for this window, or here.
      clearTimeout(this.detachedHold);
      this.detachedHold = setTimeout(() => {
        if (this.client === undefined) this.enqueue(() => this.syncHost());
      }, this.d.detachedHoldMs ?? DETACHED_HOLD_MS);
      this.detachedHold.unref();
      for (const l of [...this.linkListeners]) l(false);
      this.emit();
    });
    this.setSnapshot(initial);
    await this.update();
    await client.request("workspace.hostState", { connected: this.hostConnected }).catch(() => undefined);
    for (const l of [...this.linkListeners]) l(true);
  }

  private setSnapshot(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    this.snapshot = raw as CoordinationSnapshot;
    this.enqueue(() => this.syncHost());
    this.emit();
  }

  private enqueue(fn: () => Promise<void>): void {
    // A queued step that fails (the link closed while it ran) must not poison the queue or surface as an unhandled rejection.
    this.chain = this.chain.then(fn, fn).catch((e: unknown) => {
      this.d.log(`coordination step failed: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
    });
  }

  /** (Re)announces this window's folders; the gateway computes the workspace identity. */
  async update(): Promise<void> {
    const c = this.client;
    if (!c) return;
    const folders = this.d.folders();
    const r = await c.request("workspace.update", {
      label: this.d.label(), environment: this.d.environment(), editor: this.d.editor, folders: folders as unknown as Record<string, unknown>[],
    });
    const roots = r["roots"] as { ids?: unknown; names?: unknown } | null | undefined;
    const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    this.announced = { folders: JSON.stringify(folders), ids: strings(roots?.ids), names: strings(roots?.names) };
    this.emit();
  }

  /**
   * The open folders that have a store of their own beside the workspace's: each one of a multi-root window. Empty while
   * the folders differ from the announced ones, so a folder that was just removed is never offered.
   */
  projects(): PlanProject[] {
    const a = this.announced;
    if (!a || a.ids.length < 2 || a.folders !== JSON.stringify(this.d.folders())) return [];
    return a.ids.flatMap((id, i) => (/^r1:[0-9a-f]{32}$/.test(id) ? [{ id, identity: `ws1:${id.slice(3)}`, name: a.names[i] ?? id }] : []));
  }

  /** The workspace host became reachable / unreachable. */
  async setHostConnected(connected: boolean): Promise<void> {
    this.hostConnected = connected;
    await this.client?.request("workspace.hostState", { connected }).catch((e: unknown) => {
      this.d.log(`hostState not delivered: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
    });
  }

  /** Sends an arbitrary gateway request over the current link (used by non-coordination features such as tunnels). */
  request(method: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    return this.req(method, payload, timeoutMs);
  }

  private async req(method: string, payload: Record<string, unknown> = {}, timeoutMs?: number): Promise<Record<string, unknown>> {
    if (!this.client) throw new ProtocolError("TransportUnavailable", "not attached to the gateway");
    return this.client.request(method, payload, timeoutMs);
  }

  /** Makes this window the active one (starts a handoff when another window holds the lease). */
  activate(): Promise<Record<string, unknown>> {
    return this.req("coordinator.activate");
  }

  /** `stopEligible` asks the gateway to stop what CodeMCP can stop first; the gateway answers Busy-style when work remains. */
  deactivate(opts: { stopEligible?: boolean } = {}): Promise<Record<string, unknown>> {
    const l = this.snapshot?.lease;
    if (!this.holds() || !l) return Promise.reject(new ProtocolError("NotActive", "this window is not the active workspace"));
    return this.req("coordinator.deactivate", opts.stopEligible === true ? { generation: l.generation, stopEligible: true } : { generation: l.generation });
  }

  /**
   * Clears a blocked lease, or the unknown outcomes of the active workspace. `acknowledged` is the person's statement that they checked, outside CodeMCP, that nothing the
   * unknown operations did is still going on; it is never defaulted, and a caller passes true only after asking them.
   */
  reconcile(acknowledged: boolean): Promise<Record<string, unknown>> {
    if (!acknowledged) return Promise.reject(new ProtocolError("InvalidRequest", "reconciling needs the person's confirmation"));
    return this.req("coordinator.reconcile", { acknowledged: true });
  }

  /** Asks the gateway to route `workspace_info` to the active window (the same path MCP tools will use). */
  workspaceInfo(): Promise<Record<string, unknown>> {
    return this.req("internal.workspaceInfo");
  }

  private async syncHost(): Promise<void> {
    const desired = this.keptLease();
    const same = desired === this.hostLease || (desired && this.hostLease && desired.generation === this.hostLease.generation && desired.workspaceIdentity === this.hostLease.workspaceIdentity);
    if (same) return;
    try {
      if (desired) await this.d.bridgeCall("lease.set", { ...desired }, 5000);
      else await this.d.bridgeCall("lease.clear", {}, 5000);
      this.hostLease = desired;
      this.syncAttempts = 0;
    } catch (e) {
      this.hostLease = undefined; // unknown: retried on the next snapshot, execution fails closed meanwhile
      this.d.log(`host lease sync failed: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
      // The host refuses a new lease while what the previous activation started is still being stopped. It stays without
      // a lease (nothing runs) and asks again a few times; each ask re-checks what is left.
      if (e instanceof ProtocolError && e.code === "Conflict" && !this.disposed && this.syncAttempts < SYNC_RETRIES && this.syncRetry === undefined) {
        this.syncAttempts += 1;
        this.syncRetry = setTimeout(() => {
          this.syncRetry = undefined;
          this.enqueue(() => this.syncHost());
        }, SYNC_RETRY_MS);
        this.syncRetry.unref();
      }
    }
  }

  /** Executes a gateway-dispatched call: re-validated here, then fenced again on the workspace host. */
  private async execute(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const env = parseExecution(payload);
    await this.chain; // let a just-received activation reach the workspace host first
    // A call the gateway admitted just before another window asked for the workspace is one the handoff waits for.
    const l = this.keptLease();
    if (!l || l.generation !== env.activationGeneration || l.workspaceIdentity !== env.workspaceIdentity || env.windowInstanceId !== this.d.windowInstanceId) {
      throw new ProtocolError("WorkspaceChanged", "this window no longer holds the workspace the call was created for");
    }
    const remaining = Math.max(1, env.deadlineUnixMs - Date.now());
    return this.d.bridgeCall("exec", env as unknown as Record<string, unknown>, remaining);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.syncRetry);
    clearTimeout(this.detachedHold);
    this.listeners.clear();
    this.eventListeners.clear();
    this.linkListeners.clear();
    this.client = undefined;
  }
}
