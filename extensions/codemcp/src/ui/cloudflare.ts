import { createHash } from "node:crypto";
import { ProtocolError, sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { heldElsewhere, onAttach, type Push } from "./own-settings.js";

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
  /** Why the Quick Tunnel could not be started again after its gateway was replaced. */
  quickBlocker?: string | undefined;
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
  /** True only when the owner turned the Named Tunnel off here, not when the setting merely has its default. */
  namedOff: () => boolean;
  /** Identifies the gateway this window is attached to (its pid), or undefined while not attached. */
  attachment: () => string | undefined;
  request(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  log(line: string): void;
  /** Waits between two looks at a replacement token's connector; one second unless a test says otherwise. */
  pause?(): Promise<void>;
}

const unique = (values: string[]): string[] => [...new Set(values)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

/**
 * The digest the gateway reports as `configDigest` when it runs exactly these settings (`config_digest` in the gateway's
 * cloudflare.rs; both sides test the same vector). Lists are sets there, callers compare without ASCII case, and OAuth mode uses the
 * host name alone.
 */
export function namedDigest(s: Omit<NamedSettings, "enabled">): string {
  const oauth = s.authMode === "oauth";
  const access = (values: string[]): string[] => (oauth ? [] : unique(values));
  return createHash("sha256").update(JSON.stringify([
    "codemcp.cloudflare.named.v1",
    s.authMode,
    s.hostname.trim().toLowerCase(),
    oauth ? "" : s.teamDomain.trim(),
    oauth ? "" : s.audience.trim(),
    access(s.allowedCallers.map((c) => c.replace(/[A-Z]/g, (l) => l.toLowerCase()))),
    access(s.scopes.length ? s.scopes : ["read"]),
    access(s.allowedOrigins),
  ])).digest("hex");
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

/** The gateway did not answer in time, so what it did with the request is not known: that is not a refusal. */
const unanswered = (e: unknown): boolean => e instanceof ProtocolError && e.code === "DeadlineExceeded";

/** How one look at the gateway ended: whether it answered, and why it refused the Named Tunnel configuration if it did. */
interface SyncResult {
  reached: boolean;
  refused?: string;
}

/** Pushes Cloudflare tunnel settings to the gateway, which owns the processes. Secrets are read on demand. */
export class CloudflareTunnels {
  private current: CloudflareView = { namedEnabled: false, hasNamedToken: false, named: { configured: false }, quick: { configured: false } };
  private listeners = new Set<() => void>();
  private chain: Promise<unknown> = Promise.resolve();
  /** `<attachment>:<digest>` of the last accepted configuration: what counts as running in a gateway that reports no digest. */
  private pushed: string | undefined;
  /** The digest of the configuration `blocker` is about; that blocker ends once the gateway runs it after all. */
  private blocked: string | undefined;
  /** The gateway in which this window last saw the Quick Tunnel on; cleared when the owner stops it. */
  private quickOn: string | undefined;
  private quickBlocker: string | undefined;
  /** This window's settings asked for the Named Tunnel at the last look, so it ends when they no longer do. */
  private wanted = false;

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

  /** Brings the gateway in line with the settings; resolves with whether the gateway answered. `force` configures anyway. */
  sync(push: Push = "change"): Promise<boolean> {
    return this.serial(async () => (await this.doSync(push)).reached);
  }

  /** Connects the Named Tunnel again although nothing changed: it is waiting to retry, was refused or has no route yet. */
  reconnect(): Promise<void> {
    return this.serial(async () => {
      const { reached, refused } = await this.doSync("force");
      if (!reached) throw new Error(this.current.blocker ?? t("common.not_attached_to_the_gateway"));
      if (refused !== undefined) throw new Error(refused);
    });
  }

  /** Sends one tunnel request. Every answer is a status, so each also tells whether the Quick Tunnel is on in this gateway. */
  private async ask(method: string, payload: Obj): Promise<Obj> {
    const here = this.d.attachment();
    const status = await this.d.request(`tunnel.cloudflare.${method}`, payload);
    if (here === undefined || here !== this.d.attachment()) return status;
    if (asSlot(status["quick"])["configured"] === true) {
      this.quickOn = here;
      this.quickBlocker = undefined;
    } else if (this.quickOn === here) {
      this.quickOn = undefined;
    }
    return status;
  }

  private slots(status: Obj): Pick<CloudflareView, "named" | "quick" | "oauthQuick" | "quickBlocker"> {
    return { named: slot(status["named"]), quick: slot(status["quick"]), oauthQuick: slot(status["oauthQuick"]), quickBlocker: this.quickBlocker };
  }

  /** The gateway did not answer `configure` in time: its status says whether the tunnel is there. */
  private async unansweredConfigure(wanted: string, pushing: string, last: Obj): Promise<SyncResult> {
    let status = last;
    try {
      status = await this.ask("status", {});
    } catch {
      // Nothing newer is known than what was read before.
    }
    const named = asSlot(status["named"]);
    const runs = named["configured"] === true && asSlot(named["detail"])["configDigest"] === wanted;
    if (runs) this.pushed = pushing;
    this.blocked = runs ? undefined : wanted;
    this.set({ namedEnabled: true, hasNamedToken: true, ...this.slots(status), ...(runs ? {} : { blocker: t("ui.cloudflare.the_gateway_has_not_answered_yet") }) });
    // Not reached: whoever follows the gateway asks again.
    return { reached: runs };
  }

  private async doSync(push: Push): Promise<SyncResult> {
    const s = this.d.settings();
    this.blocked = undefined;
    const token = await this.d.secrets.get();
    const hasNamedToken = (token ?? "").length > 0;
    let status: Obj;
    try {
      status = await this.ask("status", {});
    } catch (e) {
      this.set({ ...this.current, namedEnabled: s.enabled, hasNamedToken, blocker: t("common.not_attached_to_the_gateway"), stale: true });
      this.d.log(`cloudflare status unavailable: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
      return { reached: false };
    }
    const named = asSlot(status["named"]);
    const blocker = s.enabled ? namedBlocker(s, hasNamedToken) : undefined;
    const before = this.wanted;
    this.wanted = s.enabled && blocker === undefined;
    if (!this.wanted) {
      // Another editor may have set the tunnel up: settings that were never made here do not end it.
      // Sent whatever the status says: a configure still under way in the gateway is dropped by it, and shows nothing yet.
      if (push === "stop" || before || this.d.namedOff()) status = await this.ask("stop", { mode: "named", ...onAttach(push) });
      this.set({ namedEnabled: s.enabled, hasNamedToken, ...this.slots(status), ...(blocker !== undefined ? { blocker } : {}) });
      return { reached: true };
    }
    const running = asSlot(named["detail"])["configDigest"];
    const oauth = s.authMode === "oauth";
    const wanted = namedDigest(s);
    const pushing = `${this.d.attachment() ?? ""}:${wanted}`;
    const same = named["configured"] === true && (typeof running === "string" ? running === wanted : this.pushed === pushing);
    if (push === "force" || !same) {
      try {
        status = await this.ask("configure", {
          token,
          hostname: s.hostname.trim(),
          authMode: s.authMode,
          teamDomain: oauth ? "" : s.teamDomain.trim(),
          audience: oauth ? "" : s.audience.trim(),
          allowed: oauth ? [] : s.allowedCallers,
          scopes: oauth ? [] : s.scopes,
          allowedOrigins: s.allowedOrigins,
          // Other windows push the same settings at the same moment: the gateway keeps a connector that already runs them.
          ...(push === "force" ? {} : { onlyIfChanged: true }),
          ...onAttach(push),
        });
        if (heldElsewhere(status)) {
          this.set({ namedEnabled: true, hasNamedToken, ...this.slots(status), blocker: t("ui.tunnel.another_editor_chose_otherwise") });
          return { reached: true };
        }
        this.pushed = pushing;
      } catch (e) {
        if (unanswered(e)) {
          this.d.log("cloudflare configure was not answered in time");
          return this.unansweredConfigure(wanted, pushing, status);
        }
        const message = e instanceof Error ? e.message : "error";
        const why = sanitizeDiagnostic(token ? message.replaceAll(token, "[redacted]") : message);
        this.d.log(`cloudflare configure refused: ${why}`);
        this.set({ namedEnabled: true, hasNamedToken, ...this.slots(status), blocker: t("ui.cloudflare.the_gateway_refused_the_configuration", { why }) });
        return { reached: true, refused: why };
      }
    }
    this.set({ namedEnabled: true, hasNamedToken, ...this.slots(status) });
    return { reached: true };
  }

  refresh(): Promise<void> {
    return this.serial(async () => {
      try {
        const st = await this.ask("status", {});
        const runs = this.blocked !== undefined && asSlot(asSlot(st["named"])["detail"])["configDigest"] === this.blocked;
        if (runs) this.blocked = undefined;
        this.set({ ...this.current, ...this.slots(st), stale: false, ...(runs ? { blocker: undefined } : {}) });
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
        named = slot((await this.ask("status", {}))["named"]);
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
      const { refused } = await this.doSync("force");
      if (refused !== undefined) {
        if (previous) await this.d.secrets.store(previous);
        else await this.d.secrets.delete();
        await this.doSync("change");
        throw new Error(t("ui.cloudflare.the_token_was_not_accepted_nothing", { why: refused }));
      }
      // The gateway has already retired the old connector for a slow one, so going back means configuring again.
      if (!previous || previous === token.trim()) return;
      const why = await this.neverReady();
      if (why === undefined) return;
      await this.d.secrets.store(previous);
      await this.doSync("force");
      throw new Error(t("ui.cloudflare.the_new_token_never_connected_restored", { why }));
    });
  }

  async removeNamedToken(): Promise<void> {
    await this.d.secrets.delete();
    await this.sync("stop");
  }

  /** Starts a Quick Tunnel. The caller must have shown the "anyone with the URL" warning; the token is returned once. */
  async startQuick(): Promise<{ url: string | undefined; token: string }> {
    try {
      return this.quickStarted(await this.ask("quick.start", { acknowledge: true }));
    } catch (e) {
      if (!unanswered(e)) throw e;
      this.abandonQuick();
      throw new Error(t("ui.cloudflare.the_quick_tunnel_took_too_long"), { cause: e });
    }
  }

  /** The token of a start that was not answered reached nobody, so the tunnel it may still bring up is stopped. The gateway does that after the start. */
  private abandonQuick(): void {
    void this.stopQuick().catch((e: unknown) => {
      this.d.log(`cloudflare quick tunnel could not be stopped: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
    });
  }

  private quickStarted(r: Obj): { url: string | undefined; token: string } {
    const q = asSlot(r["quick"]);
    const token = typeof q["token"] === "string" ? q["token"] : "";
    this.set({ ...this.current, ...this.slots(r) });
    return { url: typeof q["url"] === "string" ? q["url"] : undefined, token };
  }

  /**
   * Starts the Quick Tunnel again when this window last saw it on in a gateway that is gone; the address and token are new. The gateway
   * does it for one window only, and not once the owner started or stopped a Quick Tunnel there. Resolves with nothing when this window
   * did not start it. A refusal is thrown and kept in the view; starting it is then up to the owner.
   */
  resumeQuick(): Promise<{ url: string | undefined; token: string } | undefined> {
    return this.serial(async () => {
      const here = this.d.attachment();
      if (here === undefined || this.quickOn === undefined || this.quickOn === here) return undefined;
      try {
        const r = await this.ask("quick.start", { acknowledge: true, resume: true });
        this.quickOn = asSlot(r["quick"])["configured"] === true ? here : undefined;
        const started = this.quickStarted(r);
        return r["resumed"] === false ? undefined : started;
      } catch (e) {
        // That gateway went away as well: the next one is asked again.
        if (this.d.attachment() !== here) return undefined;
        if (unanswered(e)) this.abandonQuick();
        const why = sanitizeDiagnostic(e instanceof Error ? e.message : "error");
        this.quickOn = undefined;
        this.quickBlocker = t("ui.cloudflare.the_gateway_refused_the_configuration", { why });
        this.d.log(`cloudflare quick tunnel was not started again: ${why}`);
        this.set({ ...this.current, quickBlocker: this.quickBlocker });
        throw new Error(why, { cause: e });
      }
    });
  }

  async stopQuick(): Promise<void> {
    this.quickOn = undefined;
    this.quickBlocker = undefined;
    const r = await this.ask("stop", { mode: "quick" });
    this.set({ ...this.current, ...this.slots(r) });
  }
}
