import { sanitizeDiagnostic } from "@codemcp/protocol";

export type CfState = "starting" | "running" | "restarting" | "stopped";

export interface CfSlotView {
  configured: boolean;
  state?: CfState | undefined;
  restarts?: number | undefined;
  /** Quick Tunnel public URL (never carries the token). */
  url?: string | undefined;
  hostname?: string | undefined;
}

export interface CloudflareView {
  namedEnabled: boolean;
  hasNamedToken: boolean;
  named: CfSlotView;
  quick: CfSlotView;
  /** Why the Named Tunnel is not running although enabled. */
  blocker?: string | undefined;
}

export interface NamedSettings {
  enabled: boolean;
  hostname: string;
  teamDomain: string;
  audience: string;
  allowedCallers: string[];
  scopes: string[];
  originPort: number;
  cloudflaredPath: string;
  cloudflaredSha256: string;
  allowedOrigins: string[];
}

export interface CloudflareDeps {
  secrets: { get(): Promise<string | undefined>; store(v: string): Promise<void>; delete(): Promise<void> };
  settings: () => NamedSettings;
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  log(line: string): void;
}

/** What is missing before a Named Tunnel can start, in the order the user should fix it. */
export function namedBlocker(s: NamedSettings, hasToken: boolean): string | undefined {
  if (s.cloudflaredPath.trim() === "") return "set codemcp.cloudflare.cloudflaredPath to your installed cloudflared";
  if (!hasToken) return "store the tunnel token (CodeMCP: Cloudflare: Set Named Tunnel Token)";
  if (s.hostname.trim() === "") return "set codemcp.cloudflare.named.hostname";
  if (s.teamDomain.trim() === "") return "set codemcp.cloudflare.named.teamDomain";
  if (s.audience.trim() === "") return "set codemcp.cloudflare.named.audience";
  if (s.allowedCallers.length === 0) return "list at least one allowed caller (Access alone is not authorization)";
  return undefined;
}

type Obj = Record<string, unknown>;
const asSlot = (v: unknown): Obj => (typeof v === "object" && v !== null ? (v as Obj) : {});

function slot(v: unknown): CfSlotView {
  const o = asSlot(v);
  if (o["configured"] !== true) return { configured: false };
  const st = o["state"];
  const detail = asSlot(o["detail"]);
  return {
    configured: true,
    state: st === "starting" || st === "running" || st === "restarting" || st === "stopped" ? st : undefined,
    restarts: typeof o["restarts"] === "number" ? o["restarts"] : undefined,
    url: typeof o["url"] === "string" ? o["url"] : undefined,
    hostname: typeof detail["hostname"] === "string" ? detail["hostname"] : undefined,
  };
}

/** Pushes Cloudflare tunnel settings to the gateway, which owns the processes. Secrets are read on demand. */
export class CloudflareTunnels {
  private current: CloudflareView = { namedEnabled: false, hasNamedToken: false, named: { configured: false }, quick: { configured: false } };
  private listeners = new Set<() => void>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: CloudflareDeps) {}

  view(): CloudflareView {
    return this.current;
  }

  onDidChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private set(v: CloudflareView): void {
    this.current = v;
    for (const l of this.listeners) l();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  sync(force = false): Promise<void> {
    return this.serial(() => this.doSync(force));
  }

  private async doSync(force: boolean): Promise<void> {
    const s = this.d.settings();
    const token = await this.d.secrets.get();
    const hasNamedToken = (token ?? "").length > 0;
    let status: Obj;
    try {
      status = await this.d.request("tunnel.cloudflare.status", {});
    } catch (e) {
      this.set({ ...this.current, namedEnabled: s.enabled, hasNamedToken, blocker: "not attached to the gateway" });
      this.d.log(`cloudflare status unavailable: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
      return;
    }
    const named = asSlot(status["named"]);
    const blocker = s.enabled ? namedBlocker(s, hasNamedToken) : undefined;
    if (!s.enabled || blocker) {
      if (named["configured"] === true) status = await this.d.request("tunnel.cloudflare.stop", { mode: "named" });
      this.set({ namedEnabled: s.enabled, hasNamedToken, named: slot(status["named"]), quick: slot(status["quick"]), blocker });
      return;
    }
    const detail = asSlot(named["detail"]);
    const same = named["configured"] === true && detail["hostname"] === s.hostname.trim().toLowerCase() && detail["originPort"] === s.originPort && JSON.stringify(detail["scopes"]) === JSON.stringify(s.scopes.length ? s.scopes : ["read"]) && detail["allowedCallers"] === s.allowedCallers.length;
    if (force || !same) {
      status = await this.d.request("tunnel.cloudflare.configure", {
        token,
        hostname: s.hostname.trim(),
        teamDomain: s.teamDomain.trim(),
        audience: s.audience.trim(),
        allowed: s.allowedCallers,
        scopes: s.scopes,
        originPort: s.originPort,
        binary: s.cloudflaredPath.trim(),
        sha256: s.cloudflaredSha256.trim(),
        allowedOrigins: s.allowedOrigins,
      });
    }
    this.set({ namedEnabled: true, hasNamedToken, named: slot(status["named"]), quick: slot(status["quick"]) });
  }

  refresh(): Promise<void> {
    return this.serial(async () => {
      try {
        const st = await this.d.request("tunnel.cloudflare.status", {});
        this.set({ ...this.current, named: slot(st["named"]), quick: slot(st["quick"]) });
      } catch {
        /* keep the last known view */
      }
    });
  }

  async setNamedToken(token: string): Promise<void> {
    await this.d.secrets.store(token.trim());
    await this.sync(true);
  }

  async removeNamedToken(): Promise<void> {
    await this.d.secrets.delete();
    await this.sync(true);
  }

  /** Starts a Quick Tunnel. The caller must have shown the "anyone with the URL" warning; the token is returned once. */
  async startQuick(binary: string, sha256: string): Promise<{ url: string | undefined; token: string }> {
    const r = await this.d.request("tunnel.cloudflare.quick.start", { binary: binary.trim(), sha256: sha256.trim(), acknowledge: true });
    const q = asSlot(r["quick"]);
    const token = typeof q["token"] === "string" ? q["token"] : "";
    this.set({ ...this.current, named: slot(r["named"]), quick: slot(q) });
    return { url: typeof q["url"] === "string" ? q["url"] : undefined, token };
  }

  async stopQuick(): Promise<void> {
    const r = await this.d.request("tunnel.cloudflare.stop", { mode: "quick" });
    this.set({ ...this.current, named: slot(r["named"]), quick: slot(r["quick"]) });
  }
}
