import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";

/** What the gateway says about the loopback MCP endpoint (never carries the token). */
export interface LocalHttpActual {
  enabled: boolean;
  url: string | null;
  error: string | null;
}

export interface LocalHttpView {
  /** What the machine-scoped setting asks for. */
  enabled: boolean;
  /** What the gateway last reported; absent until it has answered. */
  actual?: LocalHttpActual | undefined;
  /** The private descriptor file the gateway publishes while the endpoint is on exists. */
  descriptorPresent?: boolean | undefined;
  /** The gateway could not be asked: `actual` is the last known answer. */
  stale?: boolean | undefined;
}

export interface LocalDescriptor {
  url: string;
  /** The rotating system token; absent once it is disabled on the Bearer tokens tab. */
  token?: string;
}

export interface LocalHttpDeps {
  /** The machine-scoped `codemcp.localHttp.enabled` setting. */
  setting: () => boolean;
  /** Writes the setting at the Global target. */
  update: (enabled: boolean) => Promise<void>;
  /** Identifies the gateway this window is attached to (its pid), or undefined while not attached. */
  attachment: () => string | undefined;
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Reads `mcp-endpoint.json`; undefined when absent or malformed. */
  descriptor: () => Promise<LocalDescriptor | undefined>;
  log(line: string): void;
}

function parseActual(v: Record<string, unknown>): LocalHttpActual {
  return {
    enabled: v["enabled"] === true,
    url: typeof v["url"] === "string" ? v["url"] : null,
    error: typeof v["error"] === "string" && v["error"] !== "" ? sanitizeDiagnostic(v["error"]) : null,
  };
}

/**
 * Applies the Local MCP HTTP setting to the gateway that owns the socket. The gateway starts with it off, so the setting is pushed
 * every time this window attaches to a gateway and whenever it changes; the pushes are idempotent, so several windows agree.
 * It never touches OpenAI, Cloudflare or OAuth state.
 */
export class LocalHttp {
  private current: LocalHttpView = { enabled: false };
  private listeners = new Set<() => void>();
  private chain: Promise<unknown> = Promise.resolve();
  /** `<attachment>:<enabled>` of the last push the gateway accepted. */
  private pushed: string | undefined;

  constructor(private readonly d: LocalHttpDeps) {}

  view(): LocalHttpView {
    return this.current;
  }

  onDidChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private set(v: LocalHttpView): void {
    this.current = v;
    for (const l of this.listeners) l();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Pushes the setting unless the attached gateway already has it. `force` pushes anyway. */
  sync(force = false): Promise<void> {
    return this.serial(() => this.doSync(force));
  }

  private async doSync(force: boolean): Promise<void> {
    const enabled = this.d.setting();
    const attachment = this.d.attachment();
    if (attachment === undefined) {
      this.pushed = undefined;
      this.set({ ...this.current, enabled, stale: true });
      return;
    }
    const key = `${attachment}:${enabled}`;
    if (!force && key === this.pushed && this.current.stale !== true) {
      if (this.current.enabled !== enabled) this.set({ ...this.current, enabled });
      return;
    }
    try {
      const actual = parseActual(await this.d.request("localhttp.configure", { enabled }));
      this.pushed = key;
      this.set({ enabled, actual, descriptorPresent: actual.enabled ? (await this.d.descriptor()) !== undefined : false });
    } catch (e) {
      this.pushed = undefined;
      this.d.log(`local MCP HTTP was not applied: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
      this.set({ ...this.current, enabled, stale: true });
    }
  }

  /** Reads the gateway's answer without changing anything. A failure keeps the last known view and marks it stale. */
  refresh(): Promise<void> {
    return this.serial(async () => {
      if (this.d.attachment() === undefined) return;
      try {
        const actual = parseActual(await this.d.request("localhttp.status", {}));
        this.set({ enabled: this.d.setting(), actual, descriptorPresent: actual.enabled ? (await this.d.descriptor()) !== undefined : false });
      } catch {
        if (this.current.stale !== true) this.set({ ...this.current, stale: true });
      }
    });
  }

  /** Flips the machine setting; the push happens here and again (as a no-op) when the setting change event arrives. */
  async setEnabled(enabled: boolean): Promise<void> {
    await this.d.update(enabled);
    await this.sync();
  }

  /**
   * Hands the connection (URL and bearer token) to `write`, but only while the endpoint is on, only after `confirm` says yes, and only
   * if the gateway published its descriptor. Returns whether anything was written.
   */
  async copyConnection(confirm: () => Promise<boolean>, write: (text: string) => Promise<void>): Promise<boolean> {
    if (!this.d.setting() || this.current.actual?.enabled !== true) throw new Error(t("ui.local_http.turn_on_local_mcp_http_first"));
    if (!(await confirm())) return false;
    const ep = await this.d.descriptor();
    if (!ep) throw new Error(t("ui.local_http.the_gateway_has_not_published_its"));
    if (ep.token === undefined) throw new Error(t("ui.local_http.the_system_token_is_disabled", { url: ep.url }));
    await write(JSON.stringify({ type: "http", url: ep.url, headers: { Authorization: `Bearer ${ep.token}` } }, null, 2));
    return true;
  }
}
