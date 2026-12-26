import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";

/** States of an embedded Cloudflare tunnel as the gateway reports them. Only `ready` means requests can arrive. */
export type CfState = "connecting" | "waiting_for_remote_config" | "ready" | "retrying" | "auth_failed" | "failed" | "stopping" | "stopped";
const CF_STATES: readonly string[] = ["connecting", "waiting_for_remote_config", "ready", "retrying", "auth_failed", "failed", "stopping", "stopped"];

export type NamedAuthMode = "access" | "oauth";

export interface CfSlotView {
  configured: boolean;
  state?: CfState | undefined;
  /** Cloudflare data center the connector is registered with. */
  edgeLocation?: string | undefined;
  /** The Edge has sent a valid route configuration: until then a registered tunnel is not usable. */
  routesReady?: boolean | undefined;
  /** Sanitized last failure (never carries a token). */
  lastError?: string | undefined;
  /** Quick Tunnel public URL (never carries the token). */
  url?: string | undefined;
  hostname?: string | undefined;
  authMode?: string | undefined;
}

export interface CloudflareView {
  namedEnabled: boolean;
  hasNamedToken: boolean;
  named: CfSlotView;
  quick: CfSlotView;
  /** The Quick Tunnel that publishes the OAuth origin: its own session with its own address. */
  oauthQuick?: CfSlotView | undefined;
  /** Why the Named Tunnel is not running although enabled. */
  blocker?: string | undefined;
  /** The gateway could not be asked: `named` and `quick` are the last known answer. */
  stale?: boolean | undefined;
}

export interface NamedSettings {
  enabled: boolean;
  hostname: string;
  authMode: NamedAuthMode;
  teamDomain: string;
  audience: string;
  allowedCallers: string[];
  scopes: string[];
  allowedOrigins: string[];
}

export interface CloudflareDeps {
  secrets: { get(): Promise<string | undefined>; store(v: string): Promise<void>; delete(): Promise<void> };
  settings: () => NamedSettings;
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  log(line: string): void;
  /** Waits between two looks at a replacement token's connector; one second unless a test says otherwise. */
  pause?(): Promise<void>;
}

/** What is missing before a Named Tunnel can start, in the order the user should fix it. */
export function namedBlocker(s: NamedSettings, hasToken: boolean): string | undefined {
  if (!hasToken) return t("ui.cloudflare.store_the_tunnel_token_codemcp_cloudflare");
  if (s.hostname.trim() === "") return t("ui.cloudflare.set_codemcp_cloudflare_named_hostname");
  if (s.authMode === "oauth") return undefined;
  if (s.teamDomain.trim() === "") return t("ui.cloudflare.set_codemcp_cloudflare_named_teamdomain");
  if (s.audience.trim() === "") return t("ui.cloudflare.set_codemcp_cloudflare_named_audience");
  if (s.allowedCallers.length === 0) return t("ui.cloudflare.list_at_least_one_allowed_caller");
  return undefined;
}

/** Asks for a new run token and saves it; cancelling the question changes nothing. */
export async function setTokenFromDialog(ask: () => PromiseLike<string | undefined>, save: (token: string) => Promise<void>): Promise<void> {
  const token = await ask();
  if (token) await save(token);
}

/** Deleting stops the Named Tunnel, so it happens only after an explicit yes. */
export async function deleteTokenWithConfirm(confirm: () => PromiseLike<boolean>, remove: () => Promise<void>): Promise<void> {
  if (await confirm()) await remove();
}

type Obj = Record<string, unknown>;
const asSlot = (v: unknown): Obj => (typeof v === "object" && v !== null ? (v as Obj) : {});

function slot(v: unknown): CfSlotView {
  const o = asSlot(v);
  if (o["configured"] !== true) return { configured: false };
  const st = o["state"];
  const detail = asSlot(o["detail"]);
  const err = o["lastError"];
  return {
    configured: true,
    state: typeof st === "string" && CF_STATES.includes(st) ? (st as CfState) : undefined,
    edgeLocation: typeof o["edgeLocation"] === "string" ? o["edgeLocation"] : undefined,
    routesReady: typeof o["routesReady"] === "boolean" ? o["routesReady"] : undefined,
    lastError: typeof err === "string" && err !== "" ? sanitizeDiagnostic(err) : undefined,
    url: typeof o["url"] === "string" ? o["url"] : undefined,
    hostname: typeof detail["hostname"] === "string" ? detail["hostname"] : undefined,
    authMode: typeof detail["authMode"] === "string" ? detail["authMode"] : undefined,
  };
}

/** How many one-second looks a replacement token gets (on top of the gateway's own wait) before the old one comes back. */
const READY_POLLS = 20;
/** Connector failures from before registration: the Edge never saw the token, so they say nothing about it. */
const EDGE_NOT_REACHED = /^(no Edge address|cannot open a UDP socket|cannot start edge connection|edge )/;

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
    return this.serial(async () => { await this.doSync(force); });
  }

  private slots(status: Obj): Pick<CloudflareView, "named" | "quick" | "oauthQuick"> {
    return { named: slot(status["named"]), quick: slot(status["quick"]), oauthQuick: slot(status["oauthQuick"]) };
  }

  /** Resolves with why the gateway refused a Named Tunnel configuration, or nothing when it did not. */
  private async doSync(force: boolean): Promise<string | undefined> {
    const s = this.d.settings();
    const token = await this.d.secrets.get();
    const hasNamedToken = (token ?? "").length > 0;
    let status: Obj;
    try {
      status = await this.d.request("tunnel.cloudflare.status", {});
    } catch (e) {
      this.set({ ...this.current, namedEnabled: s.enabled, hasNamedToken, blocker: t("common.not_attached_to_the_gateway"), stale: true });
      this.d.log(`cloudflare status unavailable: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
      return;
    }
    const named = asSlot(status["named"]);
    const blocker = s.enabled ? namedBlocker(s, hasNamedToken) : undefined;
    if (!s.enabled || blocker) {
      if (named["configured"] === true) status = await this.d.request("tunnel.cloudflare.stop", { mode: "named" });
      this.set({ namedEnabled: s.enabled, hasNamedToken, ...this.slots(status), ...(blocker !== undefined ? { blocker } : {}) });
      return;
    }
    const detail = asSlot(named["detail"]);
    const oauth = s.authMode === "oauth";
    const same =
      named["configured"] === true &&
      detail["hostname"] === s.hostname.trim().toLowerCase() &&
      detail["authMode"] === s.authMode &&
      (oauth || (JSON.stringify(detail["scopes"]) === JSON.stringify(s.scopes.length ? s.scopes : ["read"]) && detail["allowedCallers"] === s.allowedCallers.length));
    if (force || !same) {
      try {
        status = await this.d.request("tunnel.cloudflare.configure", {
          token,
          hostname: s.hostname.trim(),
          authMode: s.authMode,
          teamDomain: oauth ? "" : s.teamDomain.trim(),
          audience: oauth ? "" : s.audience.trim(),
          allowed: oauth ? [] : s.allowedCallers,
          scopes: oauth ? [] : s.scopes,
          allowedOrigins: s.allowedOrigins,
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : "error";
        const why = sanitizeDiagnostic(token ? message.replaceAll(token, "[redacted]") : message);
        this.d.log(`cloudflare configure refused: ${why}`);
        this.set({ namedEnabled: true, hasNamedToken, ...this.slots(status), blocker: t("ui.cloudflare.the_gateway_refused_the_configuration", { why }) });
        return why;
      }
    }
    this.set({ namedEnabled: true, hasNamedToken, ...this.slots(status) });
    return;
  }

  refresh(): Promise<void> {
    return this.serial(async () => {
      try {
        const st = await this.d.request("tunnel.cloudflare.status", {});
        this.set({ ...this.current, ...this.slots(st), stale: false });
      } catch {
        // Keep the last known view, and say that it is last known.
        if (this.current.stale !== true) this.set({ ...this.current, stale: true });
      }
    });
  }

  /** Watches a freshly configured Named Tunnel: why its token did not connect, or nothing when it did or the failure is not the token's. */
  private async neverReady(): Promise<string | undefined> {
    const pause = this.d.pause ?? (() => new Promise<void>((done) => setTimeout(done, 1000)));
    for (let poll = 0; ; poll++) {
      let named: CfSlotView;
      try {
        named = slot((await this.d.request("tunnel.cloudflare.status", {}))["named"]);
      } catch {
        return undefined;
      }
      this.set({ ...this.current, named });
      const { state, lastError } = named;
      if (!named.configured || state === "ready" || state === "waiting_for_remote_config") return undefined;
      const gaveUp = state === "auth_failed" || state === "failed";
      if (!gaveUp && poll < READY_POLLS) {
        await pause();
        continue;
      }
      if (!gaveUp && EDGE_NOT_REACHED.test(lastError ?? "")) return undefined;
      return lastError ?? t("ui.cloudflare.no_connection_in_time");
    }
  }

  /**
   * Replaces the run token. A token the gateway refuses, or one that never connects, is not kept: the previous one
   * comes back. A token that could not be tried (Edge or gateway unreachable) stays.
   */
  setNamedToken(token: string): Promise<void> {
    return this.serial(async () => {
      const previous = await this.d.secrets.get();
      await this.d.secrets.store(token.trim());
      const refused = await this.doSync(true);
      if (refused !== undefined) {
        if (previous) await this.d.secrets.store(previous);
        else await this.d.secrets.delete();
        await this.doSync(false);
        throw new Error(t("ui.cloudflare.the_token_was_not_accepted_nothing", { why: refused }));
      }
      // The gateway has already retired the old connector for a slow one, so going back means configuring again.
      if (!previous || previous === token.trim()) return;
      const why = await this.neverReady();
      if (why === undefined) return;
      await this.d.secrets.store(previous);
      await this.doSync(true);
      throw new Error(t("ui.cloudflare.the_new_token_never_connected_restored", { why }));
    });
  }

  async removeNamedToken(): Promise<void> {
    await this.d.secrets.delete();
    await this.sync(true);
  }

  /** Starts a Quick Tunnel. The caller must have shown the "anyone with the URL" warning; the token is returned once. */
  async startQuick(): Promise<{ url: string | undefined; token: string }> {
    const r = await this.d.request("tunnel.cloudflare.quick.start", { acknowledge: true });
    const q = asSlot(r["quick"]);
    const token = typeof q["token"] === "string" ? q["token"] : "";
    this.set({ ...this.current, ...this.slots(r), quick: slot(q) });
    return { url: typeof q["url"] === "string" ? q["url"] : undefined, token };
  }

  async stopQuick(): Promise<void> {
    const r = await this.d.request("tunnel.cloudflare.stop", { mode: "quick" });
    this.set({ ...this.current, ...this.slots(r) });
  }
}
