/**
 * The VS Code side of the Integrated Browser backend.
 *
 * Only the extension can start VS Code's own browser debug session (`editor-browser`, a public debug type contributed
 * by VS Code's built-in JavaScript debugger) and ask its child session for a loopback DevTools proxy. The gateway then talks
 * DevTools to that proxy itself and owns authorization; this module only returns the endpoint.
 *
 * `requestCDPProxy` is an internal request of the editor's debug adapter, not a public API contract: every use is
 * feature-detected, bounded in time, validated, and a failure is reported as "unavailable", never worked around by
 * starting another browser. No proposed API is used.
 */
export const DEBUG_TYPE = "editor-browser";
const REQUEST = "requestCDPProxy";

/** The slice of a VS Code debug session this module needs. */
export interface BrowserDebugSession {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly parentId: string | undefined;
  customRequest(command: string, args?: unknown): PromiseLike<unknown>;
}

/** The slice of the VS Code debug API this module needs (injected so the logic is testable). */
export interface BrowserDebugApi {
  /** Whether any installed extension contributes the browser debug type. */
  hasDebugType(type: string): boolean;
  startDebugging(config: Record<string, unknown>): PromiseLike<boolean>;
  stopDebugging(session: BrowserDebugSession): PromiseLike<void>;
  onDidStart(fn: (s: BrowserDebugSession) => void): { dispose(): void };
  onDidTerminate(fn: (s: BrowserDebugSession) => void): { dispose(): void };
  sleep(ms: number): Promise<void>;
}

export interface IntegratedProbeResult {
  supported: boolean;
  /** A real proxy handshake succeeded in this window since it started. */
  verified: boolean;
  reason?: string;
}

function withTimeout<T>(p: PromiseLike<T>, ms: number, what: string, sleep: (ms: number) => Promise<void>): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    sleep(ms).then((): never => {
      throw new Error(`${what} did not answer in time`);
    }),
  ]);
}

/** The proxy reply is untrusted input from an internal request: accept only a loopback host, a port and a path. */
export function proxyUrl(reply: unknown): string {
  if (typeof reply !== "object" || reply === null) throw new Error("the editor returned no browser endpoint");
  const host: unknown = Reflect.get(reply, "host");
  const port: unknown = Reflect.get(reply, "port");
  const path: unknown = Reflect.get(reply, "path");
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") throw new Error("the editor offered a browser endpoint that is not on this machine");
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("the editor returned an invalid browser port");
  if (typeof path !== "string" || path.length > 512 || [...path].some((ch) => ch.charCodeAt(0) <= 0x20)) throw new Error("the editor returned an invalid browser path");
  return `ws://${host === "::1" ? "[::1]" : host}:${port}${path.startsWith("/") ? path : `/${path}`}`;
}

const ROOT_NAME = "CodeMCP browser";

function isWebUrl(s: string): boolean {
  if (s.length > 2048) return false;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

export class IntegratedBrowser {
  private root: BrowserDebugSession | undefined;
  private verified = false;
  private chain: Promise<unknown> = Promise.resolve();
  /** Debug sessions seen since activation (events can precede the promise that started them). */
  private readonly sessions = new Map<string, BrowserDebugSession>();
  private readonly subs: { dispose(): void }[];

  constructor(private readonly api: BrowserDebugApi, private readonly log: (line: string) => void) {
    this.subs = [
      api.onDidStart((s) => {
        if (s.type.endsWith(DEBUG_TYPE)) this.sessions.set(s.id, s);
      }),
      api.onDidTerminate((s) => {
        this.sessions.delete(s.id);
        if (this.root?.id === s.id) this.root = undefined;
      }),
    ];
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.sessions.clear();
  }

  /** Cheap, side-effect free: no tab is opened. `verified` stays false until a real handshake succeeded. */
  probe(): IntegratedProbeResult {
    if (!this.api.hasDebugType(DEBUG_TYPE)) {
      return { supported: false, verified: false, reason: `this VS Code has no "${DEBUG_TYPE}" debug type (the built-in browser's debug route); it needs VS Code 1.147 or newer with the built-in browser enabled` };
    }
    return {
      supported: true,
      verified: this.verified,
      ...(this.verified ? {} : { reason: "the debug type exists but opening a tab has not been verified in this window yet; use Test in Settings" }),
    };
  }

  /** A fresh loopback DevTools endpoint to the editor's browser. Calls are serialized. */
  async acquire(): Promise<string> {
    return (await this.acquireWithPage()).url;
  }

  /**
   * Like `acquire`. When the editor's browser is not running yet and `startUrl` is an http(s) address, the browser starts
   * on that address instead of on an empty page, and `adopt` tells the gateway that its single page is the one to use
   * (otherwise the empty start page would stay open next to the page it opens).
   */
  acquireWithPage(startUrl?: string): Promise<{ url: string; adopt: boolean }> {
    const run = this.chain.then(() => this.doAcquire(startUrl));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async doAcquire(startUrl: string | undefined): Promise<{ url: string; adopt: boolean }> {
    if (!this.api.hasDebugType(DEBUG_TYPE)) throw new Error(`this VS Code has no "${DEBUG_TYPE}" debug type`);
    const adopt = this.root === undefined && startUrl !== undefined && isWebUrl(startUrl);
    const root = await this.ensureRoot(adopt ? startUrl : undefined);
    const child = await this.waitFor(() => [...this.sessions.values()].find((s) => s.parentId === root.id), "the editor's browser started no page session");
    const reply = await withTimeout(child.customRequest(REQUEST), 8000, "the editor's browser", (ms) => this.api.sleep(ms)).catch((e: unknown) => {
      throw new Error(`the editor does not provide a browser endpoint (${e instanceof Error ? e.message : "request failed"})`);
    });
    const url = proxyUrl(reply);
    this.verified = true;
    return { url, adopt };
  }

  private async ensureRoot(startUrl: string | undefined): Promise<BrowserDebugSession> {
    if (this.root) return this.root;
    const ok = await this.api.startDebugging({ type: DEBUG_TYPE, request: "launch", name: ROOT_NAME, url: startUrl ?? "about:blank" });
    if (!ok) throw new Error("the editor refused to start its browser debug session");
    const root = await this.waitFor(() => [...this.sessions.values()].find((s) => s.parentId === undefined && s.name === ROOT_NAME), "the editor's browser session did not appear");
    this.root = root;
    return root;
  }

  private async waitFor<T>(find: () => T | undefined, failure: string): Promise<T> {
    for (let i = 0; i < 80; i++) {
      const v = find();
      if (v !== undefined) return v;
      await this.api.sleep(100);
    }
    throw new Error(failure);
  }

  /** The gateway no longer needs the connection: end the debug session this module started (and only that one). */
  async release(): Promise<void> {
    const root = this.root;
    this.root = undefined;
    if (!root) return;
    try {
      await this.api.stopDebugging(root);
    } catch (e) {
      this.log(`integrated browser session did not stop cleanly: ${e instanceof Error ? e.message : "error"}`);
    } finally {
      // A dead root must not be found again by the next acquire while its terminate event is still on its way.
      for (const [id, s] of this.sessions) if (id === root.id || s.parentId === root.id) this.sessions.delete(id);
    }
  }
}
