import { ProtocolError, sanitizeDiagnostic, type BuildIdentity } from "@codemcp/protocol";
import { GatewayProcess, GatewayStartError, type StartFailureCode } from "./gateway.js";
import { readEndpoint, type EndpointInfo } from "./endpoint.js";
import { IpcClient } from "./ipc-client.js";
import { t } from "../i18n.js";

export type Link =
  | { state: "connecting" }
  | { state: "attached"; owner: boolean; gatewayVersion: string; pid: number }
  | { state: "reconnecting"; attempt: number; reason: string }
  /** `code` is what the gateway said when it could not start, if that is the cause. */
  | { state: "failed"; reason: string; code?: StartFailureCode }
  | { state: "stopped" };

export interface SupervisorOptions {
  /** Resolves the coordination directory (asked of the gateway binary so it is defined in one place). Asked at every attempt, so it is to keep its answer. */
  stateDir: () => Promise<string>;
  gatewayBinary: string;
  identity: BuildIdentity;
  windowInstanceId: string;
  editor: string;
  /** Tells this editor installation and profile from the others that share the gateway. */
  editorId?: string;
  /** Environment of the gateway child; a function is evaluated at each start so settings changes apply to the next gateway. */
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  maxAttempts?: number;
}

/** How often a window whose version differs from the running gateway's looks whether that gateway is gone. */
const MISMATCH_RETRY_MS = 15_000;
/** How many attempts in a row may fail to connect to this window's own ready gateway before it is replaced. */
const REFUSED_LIMIT = 5;
/** How long a gateway may take to end its tunnels, browsers and servers before a restart counts as failed. */
const RESTART_WAIT_MS = 20_000;

/**
 * Keeps this window attached to the machine's single gateway.
 *
 * Election: attach to a running gateway if there is one; otherwise spawn one as a child. The gateway holds an OS
 * lock, so concurrent spawns by several windows yield exactly one owner; the losers exit with code 3 and attach.
 * If the connection drops (the owning window closed, crash), the loop runs the election again with bounded,
 * jittered backoff. Closing the owner window ends the gateway; the surviving windows start a new one.
 *
 * `failed` is not the end: after a version mismatch the window keeps looking, slowly, for a gateway it can use, and when
 * the attempts are used up it waits for {@link restart}. A database of a newer version cannot be opened by trying again, so that
 * failure waits for {@link restart} at once.
 */
export class GatewaySupervisor {
  link: Link = { state: "connecting" };
  private client: IpcClient | undefined;
  private child: GatewayProcess | undefined;
  private stopped = false;
  private linkListeners = new Set<(l: Link) => void>();
  private attachListeners = new Set<(c: IpcClient) => void>();
  /** Attempts in a row that this window's own ready gateway did not take. */
  private refused = 0;
  private firstSettled: (() => void) | undefined;
  /** Ends the pause the loop is in. */
  private wake: (() => void) | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(private readonly o: SupervisorOptions) {
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = o.random ?? Math.random;
  }

  get current(): IpcClient | undefined {
    return this.client && !this.client.isClosed ? this.client : undefined;
  }

  onLink(fn: (l: Link) => void): { dispose(): void } {
    this.linkListeners.add(fn);
    return { dispose: () => this.linkListeners.delete(fn) };
  }

  /** Called after every successful (re)attach, before the link is announced as attached. */
  onAttached(fn: (c: IpcClient) => void): { dispose(): void } {
    this.attachListeners.add(fn);
    return { dispose: () => this.attachListeners.delete(fn) };
  }

  private setLink(l: Link): void {
    this.link = l;
    for (const f of this.linkListeners) f(l);
  }

  /** Starts the election loop; resolves once the first attempt ended in `attached` or `failed`. */
  start(): Promise<void> {
    const first = new Promise<void>((resolve) => { this.firstSettled = resolve; });
    void this.loop();
    return first;
  }

  private settleFirst(): void {
    this.firstSettled?.();
    this.firstSettled = undefined;
  }

  /** Waits `ms`, or without a limit, until {@link wake}. Resolves with whether it was woken. */
  private async pause(ms?: number): Promise<boolean> {
    const woken = new Promise<boolean>((resolve) => { this.wake = () => resolve(true); });
    const result = await (ms === undefined ? woken : Promise.race([woken, this.sleep(ms).then(() => false)]));
    this.wake = undefined;
    return result;
  }

  private async loop(): Promise<void> {
    let attempt = 0;
    let reason = "";
    const max = this.o.maxAttempts ?? 40;
    let mismatched = false;
    while (!this.stopped) {
      // While another version's gateway runs, looking again is not worth announcing: the window stays `failed`.
      if (!mismatched) this.setLink(attempt === 0 ? { state: "connecting" } : { state: "reconnecting", attempt, reason });
      try {
        const client = await this.attachOnce();
        if (this.stopped) { client.close(); break; }
        attempt = 0;
        this.refused = 0;
        mismatched = false;
        this.client = client;
        for (const f of this.attachListeners) f(client);
        const owner = this.child?.state.state === "ready";
        const info = client.helloInfo;
        this.setLink({ state: "attached", owner, gatewayVersion: info.gatewayVersion, pid: info.pid });
        this.settleFirst();
        await new Promise<void>((resolve) => client.onClose(resolve));
        this.client = undefined;
        reason = t("ui.supervisor.gateway_connection_lost");
        this.o.log?.("gateway connection lost");
      } catch (e) {
        reason = sanitizeDiagnostic(e instanceof Error ? e.message : t("ui.supervisor.attach_failed"));
        if (e instanceof ProtocolError && e.code === "ProtocolMismatch") {
          if (!mismatched) this.setLink({ state: "failed", reason: t("ui.supervisor.another_version_is_running", { reason }) });
          this.settleFirst();
          attempt = 0;
          mismatched = !(await this.pause(MISMATCH_RETRY_MS));
          continue;
        }
        mismatched = false;
        const code = e instanceof GatewayStartError ? e.startCode : undefined;
        const outdated = code === "schema_newer";
        attempt += 1;
        if (outdated || attempt > max) {
          this.setLink({ state: "failed", reason: outdated ? reason : t("ui.supervisor.gave_up_after_attempts", { max, reason }), ...(code ? { code } : {}) });
          this.settleFirst();
          await this.pause();
          attempt = 0;
          continue;
        }
      }
      if (!this.stopped) {
        attempt = Math.max(attempt, 1);
        if (await this.pause(Math.min(150 * 2 ** (attempt - 1), 2000) + Math.floor(this.random() * 250))) attempt = 0;
      }
    }
  }

  private async connectTo(ep: EndpointInfo): Promise<IpcClient> {
    const { client, hello } = await IpcClient.connect(ep, this.o.identity, this.o.windowInstanceId, this.o.editor, this.o.editorId);
    client.helloInfo = {
      gatewayVersion: typeof hello["gatewayVersion"] === "string" ? hello["gatewayVersion"] : "unknown",
      pid: typeof hello["pid"] === "number" ? hello["pid"] : -1,
      snapshot: hello["snapshot"],
    };
    return client;
  }

  /** Connects to this window's own ready gateway. One that keeps refusing hangs: no window can use it, so it is ended and the next attempt starts another. */
  private async connectToOwn(child: GatewayProcess, dir: string): Promise<IpcClient> {
    try {
      const ep = readEndpoint(dir);
      if (!ep) throw new ProtocolError("TransportUnavailable", t("ui.supervisor.gateway_started_without_an_endpoint"));
      return await this.connectTo(ep);
    } catch (e) {
      if (!(e instanceof ProtocolError && e.code === "ProtocolMismatch")) {
        this.refused += 1;
        if (this.refused >= REFUSED_LIMIT) {
          this.refused = 0;
          this.o.log?.("the gateway does not take connections; replacing it");
          await child.stop();
        }
      }
      throw e;
    }
  }

  private async attachOnce(): Promise<IpcClient> {
    const dir = await this.o.stateDir();
    const existing = readEndpoint(dir);
    if (existing) {
      try {
        return await this.connectTo(existing);
      } catch (e) {
        if (e instanceof ProtocolError && e.code === "ProtocolMismatch") throw e;
        // stale endpoint file or dead gateway: fall through and try to become the owner
      }
    }
    if (!this.child || this.child.state.state === "failed" || this.child.state.state === "stopped" || this.child.state.state === "busy") {
      this.child = new GatewayProcess(this.o.gatewayBinary, this.o.log, (typeof this.o.env === "function" ? this.o.env() : (this.o.env ?? process.env)));
      this.refused = 0;
    }
    const st = await this.child.start();
    if (st.state === "ready") return this.connectToOwn(this.child, dir);
    if (st.state === "busy") {
      // Another window won the election: wait for its endpoint to appear and attach to it.
      this.child = undefined;
      for (let i = 0; i < 50 && !this.stopped; i++) {
        const ep = readEndpoint(dir);
        if (ep) {
          try { return await this.connectTo(ep); } catch (e) { if (e instanceof ProtocolError && e.code === "ProtocolMismatch") throw e; }
        }
        await this.sleep(100);
      }
      throw new ProtocolError("TransportUnavailable", t("ui.supervisor.the_gateway_owner_did_not_publish"));
    }
    if (st.state === "failed" && st.code) throw new GatewayStartError(st.code, st.reason);
    throw new ProtocolError("TransportUnavailable", st.state === "failed" ? st.reason : t("ui.supervisor.gateway_did_not_start"));
  }

  /** Resolves once the link is `attached` again; rejects when it ends up `failed` or `stopped`. */
  private nextLink(): { done: Promise<void>; dispose(): void } {
    let dispose = (): void => undefined;
    const done = new Promise<void>((resolve, reject) => {
      const sub = this.onLink((l) => {
        if (l.state === "connecting" || l.state === "reconnecting") return;
        sub.dispose();
        if (l.state === "attached") resolve();
        else reject(new ProtocolError("TransportUnavailable", l.state === "failed" ? l.reason : t("ui.supervisor.gateway_did_not_start")));
      });
      dispose = () => { sub.dispose(); resolve(); };
    });
    done.catch(() => undefined); // it may fail before the caller gets to wait for it
    return { done, dispose };
  }

  /**
   * Restarts the gateway, whichever window started it, and attaches to the new one. A gateway of another window is asked to
   * end: until it does, this window keeps its connection, and with it the workspace it holds. Without a gateway (after a
   * failure) this starts the election again.
   */
  async restart(): Promise<void> {
    if (this.stopped) return;
    const client = this.current;
    const link = this.nextLink();
    try {
      if (client && this.child?.state.state !== "ready") {
        const ended = new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), RESTART_WAIT_MS);
          timer.unref();
          client.onClose(() => { clearTimeout(timer); resolve(true); });
        });
        await client.request("gateway.restart").catch((e: unknown) => {
          if (!client.isClosed) throw e; // it may end before its answer is through
        });
        if (!(await ended)) throw new ProtocolError("DeadlineExceeded", t("ui.supervisor.the_gateway_did_not_end"));
      } else {
        await this.child?.stop();
        client?.close();
        this.wake?.();
      }
    } catch (e) {
      link.dispose();
      throw e;
    }
    await link.done;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.client?.close();
    this.wake?.();
    await this.child?.stop();
    this.child = undefined;
    this.setLink({ state: "stopped" });
    this.settleFirst();
  }
}
