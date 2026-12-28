import { sanitizeDiagnostic } from "@codemcp/protocol";
import { onAttach, type Push } from "./own-settings.js";

export type McpModeName = "code" | "direct";

/** What the gateway says about the MCP tool mode it serves. */
export interface McpModeActual {
  mode: McpModeName;
  /** Canonical native tools. */
  toolCount: number;
  /** Tools advertised to a full-access client in this mode. */
  publicToolCount: number;
  /** Legacy MCP sessions still pinned to another mode; they apply the change after reconnecting. */
  staleSessions: number;
  /** Clients that have not fetched the current tool list. */
  clients: StaleClient[];
  /** What each client asked for since the gateway started, newest first. */
  contacts: ClientContact[];
}

/** When a client last asked for what it caches (`undefined`: not since the gateway started), and the last refusal. */
export interface ClientContact {
  principal: string;
  label: string;
  discoverMs?: number;
  initializeMs?: number;
  listMs?: number;
  refused?: { method: string; code: number; atMs: number };
}

export interface StaleClient {
  principal: string;
  label: string;
  /** The tool list this client has not fetched. */
  fingerprint: string;
}

export interface McpModeView {
  /** What this window's `codemcp.mcp.mode` setting says. */
  requested: McpModeName;
  /** What the gateway last reported; absent until it has answered. */
  actual?: McpModeActual | undefined;
  /** The setting changed in this window: connected clients have to reconnect. */
  changed?: boolean | undefined;
  /** The gateway could not be asked: `actual` is the last known answer. */
  stale?: boolean | undefined;
}

export interface McpModeDeps {
  /** The effective value of the machine-scoped `codemcp.mcp.mode` setting. */
  requested: () => McpModeName;
  /** Whether the user set it; only then is it pushed on attach, so a window with defaults flips nothing. */
  explicit: () => boolean;
  /** Identifies the gateway this window is attached to (its pid), or undefined while not attached. */
  attachment: () => string | undefined;
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  log(line: string): void;
}

let effective: McpModeName | undefined;

/** The mode of the attached gateway; undefined while not attached or before it answered. */
export function effectiveMcpMode(): McpModeName | undefined {
  return effective;
}

function parseContact(c: unknown): ClientContact[] {
  const r = (typeof c === "object" && c !== null ? c : {}) as Record<string, unknown>;
  const { principal, label } = r;
  if (typeof principal !== "string" || typeof label !== "string") return [];
  const out: ClientContact = { principal, label };
  for (const k of ["discoverMs", "initializeMs", "listMs"] as const) { const v = r[k]; if (typeof v === "number") out[k] = v; }
  const { method, code, atMs } = (typeof r["refused"] === "object" && r["refused"] !== null ? r["refused"] : {}) as Record<string, unknown>;
  if (typeof method === "string" && typeof code === "number" && typeof atMs === "number") out.refused = { method, code, atMs };
  return [out];
}

function parseActual(v: unknown): McpModeActual {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const mode = o["mode"];
  if (mode !== "code" && mode !== "direct") throw new Error("the gateway did not report an MCP mode");
  const count = (k: string): number => (typeof o[k] === "number" ? o[k] : 0);
  const clients = (Array.isArray(o["clients"]) ? o["clients"] : []).flatMap((c: unknown): StaleClient[] => {
    const r = (typeof c === "object" && c !== null ? c : {}) as Record<string, unknown>;
    const { principal, label, fingerprint } = r;
    return typeof principal === "string" && typeof label === "string" && typeof fingerprint === "string" ? [{ principal, label, fingerprint }] : [];
  });
  return { mode, toolCount: count("toolCount"), publicToolCount: count("publicToolCount"), staleSessions: count("staleSessions"), clients, contacts: (Array.isArray(o["contacts"]) ? o["contacts"] : []).flatMap(parseContact) };
}

/**
 * Applies the MCP tool mode setting to the gateway and keeps its answer. An explicitly set value is pushed every time this window
 * attaches; a change of the setting is always pushed.
 */
export class McpMode {
  private current: McpModeView;
  private listeners = new Set<() => void>();
  private chain: Promise<unknown> = Promise.resolve();
  /** The attachment the gateway was last asked about (and, when explicit, pushed to). */
  private attached: string | undefined;

  constructor(private readonly d: McpModeDeps) {
    this.current = { requested: d.requested() };
  }

  view(): McpModeView {
    return this.current;
  }

  onDidChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private set(v: McpModeView): void {
    effective = v.stale === true ? undefined : v.actual?.mode;
    if (JSON.stringify(v) === JSON.stringify(this.current)) return;
    this.current = v;
    for (const l of this.listeners) l();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Follows the attachment: on a new gateway the explicit setting is pushed, otherwise the gateway is only asked. */
  sync(): Promise<void> {
    return this.serial(async () => {
      const attachment = this.d.attachment();
      if (attachment === undefined) return this.detach();
      if (attachment === this.attached) return;
      await this.ask(attachment, this.d.explicit() ? "attach" : undefined);
    });
  }

  /** The setting changed: push it, whatever its value. */
  apply(): Promise<void> {
    return this.serial(async () => {
      this.set({ ...this.current, requested: this.d.requested(), changed: true });
      const attachment = this.d.attachment();
      if (attachment === undefined) return this.detach();
      await this.ask(attachment, "change");
    });
  }

  /** Reads the gateway's answer without changing anything. */
  refresh(): Promise<void> {
    return this.serial(async () => {
      const attachment = this.d.attachment();
      if (attachment === undefined) return this.detach();
      // A push that failed on attach is retried here.
      await this.ask(attachment, attachment !== this.attached && this.d.explicit() ? "attach" : undefined);
    });
  }

  /** The user says this client was refreshed: acknowledge the tool list it was warned about. */
  dismissClient(principal: string): Promise<void> {
    return this.serial(async () => {
      const client = this.current.actual?.clients.find((c) => c.principal === principal);
      const attachment = this.d.attachment();
      if (!client || attachment === undefined) return;
      const actual = parseActual(await this.d.request("mcp.client.dismiss", { principal, fingerprint: client.fingerprint }));
      this.set({ ...this.current, actual });
    });
  }

  private detach(): void {
    this.attached = undefined;
    this.set({ ...this.current, requested: this.d.requested(), stale: true });
  }

  private async ask(attachment: string, push: Push | undefined): Promise<void> {
    const requested = this.d.requested();
    try {
      const actual = parseActual(push ? await this.d.request("mcp.configure", { mode: requested, ...onAttach(push) }) : (await this.d.request("gateway.info", {}))["mcp"]);
      this.attached = attachment;
      this.set({ requested, actual, ...(this.current.changed ? { changed: true } : {}) });
    } catch (e) {
      if (push) {
        this.attached = undefined;
        this.d.log(`MCP tool mode was not applied: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
      }
      this.set({ ...this.current, requested, stale: true });
    }
  }
}
