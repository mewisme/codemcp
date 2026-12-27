import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";

/** What the UI shows about the OpenAI tunnel. Never contains the key. */
export interface TunnelView {
  enabled: boolean;
  tunnelId: string;
  hasCredential: boolean;
  /** Gateway-reported connection state, when the gateway holds a tunnel. */
  state?: "connecting" | "connected" | "reconnecting" | "authFailed" | "stopped" | undefined;
  failures?: number | undefined;
  inFlight?: number | undefined;
  completed?: number | undefined;
  lastError?: string | undefined;
  rejectedStatus?: number | undefined;
  nextRetryMs?: number | undefined;
  /** Problem that prevents the tunnel from starting (missing id or key, gateway not attached). */
  blocker?: string | undefined;
}

export interface TunnelDeps {
  secrets: { get(): Promise<string | undefined>; store(value: string): Promise<void>; delete(): Promise<void> };
  settings: { tunnelId(): string; enabled(): boolean };
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function validateTunnelId(id: string): string | undefined {
  return ID_RE.test(id) ? undefined : t("ui.tunnel.tunnel_id_must_be_1_128");
}

export function validateKey(key: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (key.length < 8 || key.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(key)) return t("ui.tunnel.that_does_not_look_like_an");
  return undefined;
}

export interface OpenAiSetup {
  tunnelId(): string;
  /** A masked question for the key, a plain one for the tunnel id; `undefined` when cancelled. */
  ask(field: "tunnelId" | "apiKey", validate: (v: string) => string | undefined): PromiseLike<string | undefined>;
  saveTunnelId(id: string): PromiseLike<void>;
  hasKey(): PromiseLike<boolean>;
  /** Stores the key; `enable` also turns the tunnel on. */
  saveKey(key: string, enable: boolean): Promise<void>;
}

/**
 * Sets or replaces the API key. A missing (or unusable) tunnel id is asked first; nothing is written until every answer is
 * in, so cancelling the second dialog leaves no half setup behind. Only a first setup (no key stored yet) turns the tunnel
 * on: replacing a key leaves a switched-off tunnel off.
 */
export async function setupOpenAi(d: OpenAiSetup): Promise<void> {
  let id: string | undefined;
  if (validateTunnelId(d.tunnelId()) !== undefined) {
    id = (await d.ask("tunnelId", (v) => validateTunnelId(v.trim())))?.trim();
    if (!id) return;
  }
  const key = (await d.ask("apiKey", (v) => validateKey(v.trim())))?.trim();
  if (!key) return;
  if (id !== undefined) await d.saveTunnelId(id);
  await d.saveKey(key, !(await d.hasKey()));
}

/**
 * Pushes the user's tunnel settings to the gateway, which owns the connection. The key is read from SecretStorage on
 * demand and sent over the authenticated local IPC only; it is never cached here, logged or put in a setting.
 */
export class OpenAiTunnel {
  private current: TunnelView = { enabled: false, tunnelId: "", hasCredential: false };
  private listeners = new Set<() => void>();
  private chain: Promise<unknown> = Promise.resolve();
  /** Why the gateway refused the last configuration; kept in the view until the next attempt. */
  private refused: string | undefined;

  constructor(private readonly d: TunnelDeps) {}

  view(): TunnelView {
    return this.current;
  }

  onDidChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private set(v: TunnelView): void {
    this.current = v;
    for (const l of this.listeners) l();
  }

  /** Operations never interleave, so a settings change cannot race an attach. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private base(): Pick<TunnelView, "enabled" | "tunnelId"> {
    return { enabled: this.d.settings.enabled(), tunnelId: this.d.settings.tunnelId().trim() };
  }

  /** Brings the gateway in line with the settings; resolves with whether the gateway answered. `force` replaces a running or failed tunnel. */
  sync(force = false): Promise<boolean> {
    return this.serial(() => this.doSync(force));
  }

  private async doSync(force: boolean): Promise<boolean> {
    this.refused = undefined;
    const b = this.base();
    const key = await this.d.secrets.get();
    const hasCredential = key !== undefined && key.length > 0;
    let status: Record<string, unknown>;
    try {
      status = await this.d.request("tunnel.openai.status", {});
    } catch (e) {
      this.set({ ...b, hasCredential, blocker: t("common.not_attached_to_the_gateway") });
      this.d.log(`tunnel status unavailable: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
      return false;
    }
    const configured = status["configured"] === true;
    const want = b.enabled && hasCredential && validateTunnelId(b.tunnelId) === undefined;
    if (!want) {
      if (configured) status = await this.d.request("tunnel.openai.clear", {});
      const blocker = !b.enabled ? undefined : b.tunnelId === "" ? t("ui.tunnel.set_the_tunnel_id") : validateTunnelId(b.tunnelId) ?? (!hasCredential ? t("ui.tunnel.store_the_tunnel_api_key") : undefined);
      this.set({ ...b, hasCredential, ...fromStatus(status), blocker });
      return true;
    }
    const same = configured && status["tunnelId"] === b.tunnelId;
    // The same tunnel is left alone also when its credentials were rejected: that needs user action, not a retry on every attach.
    if (force || !same) {
      try {
        // Other windows push the same settings at the same moment: the gateway keeps a tunnel that already runs them.
        status = await this.d.request("tunnel.openai.configure", { tunnelId: b.tunnelId, apiKey: key, ...(force ? {} : { onlyIfChanged: true }) });
      } catch (e) {
        const why = sanitizeDiagnostic((e instanceof Error ? e.message : "error").replaceAll(key, "[redacted]"));
        this.refused = t("ui.cloudflare.the_gateway_refused_the_configuration", { why });
        this.set({ ...b, hasCredential, ...fromStatus(status), blocker: this.refused });
        throw e;
      }
    }
    this.set({ ...b, hasCredential, ...fromStatus(status) });
    return true;
  }

  /** Refreshes the cached status without changing anything. */
  refresh(): Promise<void> {
    return this.serial(async () => {
      const b = this.base();
      const hasCredential = ((await this.d.secrets.get()) ?? "").length > 0;
      try {
        this.set({ ...b, hasCredential, ...fromStatus(await this.d.request("tunnel.openai.status", {})), blocker: this.refused });
      } catch {
        this.set({ ...b, hasCredential, blocker: t("common.not_attached_to_the_gateway") });
      }
    });
  }

  async setCredential(key: string): Promise<void> {
    const problem = validateKey(key.trim());
    if (problem) throw new ProtocolError("InvalidRequest", problem);
    await this.d.secrets.store(key.trim());
    await this.sync(true);
  }

  async removeCredential(): Promise<void> {
    await this.d.secrets.delete();
    await this.sync(true);
  }

  /** Reconnects with the stored credential and waits for a definite outcome. */
  async test(timeoutMs = 15_000): Promise<TunnelView> {
    await this.sync(true);
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await this.refresh();
      const s = this.current.state;
      if (s === "connected" || s === "authFailed" || this.current.blocker) break;
      await this.d.sleep(250);
    }
    return this.current;
  }
}

function fromStatus(s: Record<string, unknown>): Partial<TunnelView> {
  if (s["configured"] !== true) return {};
  const num = (k: string): number | undefined => (typeof s[k] === "number" ? (s[k] as number) : undefined);
  const state = s["state"];
  return {
    state: state === "connecting" || state === "connected" || state === "reconnecting" || state === "authFailed" || state === "stopped" ? state : undefined,
    failures: num("failures"),
    inFlight: num("inFlight"),
    completed: num("completed"),
    lastError: typeof s["lastError"] === "string" ? s["lastError"] : undefined,
    rejectedStatus: num("rejectedStatus"),
    nextRetryMs: num("nextRetryMs"),
  };
}
