import { describe, expect, it } from "vitest";
import { IntegratedBrowser, proxyUrl, type BrowserDebugApi, type BrowserDebugSession } from "../src/ui/integrated-browser.js";

/** A fake editor debug API: starting the browser debug type creates a root session and a child that answers the proxy request. */
function fakeEditor(opts: { debugType?: boolean; reply?: unknown; hang?: boolean; startOk?: boolean } = {}) {
  const startListeners = new Set<(s: BrowserDebugSession) => void>();
  const endListeners = new Set<(s: BrowserDebugSession) => void>();
  const log = { started: 0, stopped: [] as string[], requests: 0, urls: [] as unknown[] };
  let n = 0;
  const reply = opts.reply ?? { host: "127.0.0.1", port: 4242, path: "/abc" };
  const api: BrowserDebugApi = {
    hasDebugType: () => opts.debugType !== false,
    startDebugging: async (config) => {
      log.urls.push(config["url"]);
      if (opts.startOk === false) return false;
      log.started += 1;
      const root: BrowserDebugSession = { id: `root${++n}`, type: "pwa-editor-browser", name: "CodeMCP browser", parentId: undefined, customRequest: async () => ({}) };
      const child: BrowserDebugSession = {
        id: `child${n}`, type: "pwa-editor-browser", name: "about:blank", parentId: root.id,
        customRequest: (command) => {
          log.requests += 1;
          if (command !== "requestCDPProxy") throw new Error("unexpected request");
          return opts.hang ? new Promise<never>(() => undefined) : Promise.resolve(reply);
        },
      };
      for (const l of startListeners) l(root);
      for (const l of startListeners) l(child);
      return true;
    },
    stopDebugging: async (s) => {
      log.stopped.push(s.id);
      for (const l of endListeners) l(s);
    },
    onDidStart: (fn) => { startListeners.add(fn); return { dispose: () => startListeners.delete(fn) }; },
    onDidTerminate: (fn) => { endListeners.add(fn); return { dispose: () => endListeners.delete(fn) }; },
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  };
  return { api, log };
}

describe("IntegratedBrowser", () => {
  it("reports an editor without the debug type as unsupported and opens nothing", async () => {
    const { api, log } = fakeEditor({ debugType: false });
    const b = new IntegratedBrowser(api, () => undefined);
    expect(b.probe()).toMatchObject({ supported: false, verified: false });
    expect(b.probe().reason).toMatch(/no "editor-browser" debug type/);
    await expect(b.acquire()).rejects.toThrow(/no "editor-browser" debug type/);
    expect(log.started).toBe(0);
  });

  it("is supported but unverified until a real handshake worked, then verified", async () => {
    const { api } = fakeEditor();
    const b = new IntegratedBrowser(api, () => undefined);
    expect(b.probe()).toMatchObject({ supported: true, verified: false });
    expect(await b.acquire()).toBe("ws://127.0.0.1:4242/abc");
    expect(b.probe()).toMatchObject({ supported: true, verified: true });
  });

  it("starts one debug session for concurrent and repeated acquires and asks for a fresh proxy each time", async () => {
    const { api, log } = fakeEditor();
    const b = new IntegratedBrowser(api, () => undefined);
    await Promise.all([b.acquire(), b.acquire(), b.acquire()]);
    await b.acquire();
    expect(log.started).toBe(1);
    expect(log.requests).toBe(4);
  });

  it("stops only the session it started on release and starts a new one afterwards", async () => {
    const { api, log } = fakeEditor();
    const b = new IntegratedBrowser(api, () => undefined);
    await b.acquire();
    await b.release();
    expect(log.stopped).toEqual(["root1"]);
    await b.release(); // nothing to stop: not an error
    expect(log.stopped).toEqual(["root1"]);
    await b.acquire();
    expect(log.started).toBe(2);
  });

  it("starts the editor's browser on the sign-in address so no empty page is left beside it, and only then says to adopt", async () => {
    const { api, log } = fakeEditor();
    const b = new IntegratedBrowser(api, () => undefined);
    expect(await b.acquireWithPage("https://chatgpt.com/auth/login")).toEqual({ url: "ws://127.0.0.1:4242/abc", adopt: true });
    expect(log.urls).toEqual(["https://chatgpt.com/auth/login"]);
    // the browser is already running: the next caller gets a tab of its own
    expect((await b.acquireWithPage("https://claude.ai/login")).adopt).toBe(false);
    expect(log.started).toBe(1);
  });

  it("never starts the browser on an address that is not http(s)", async () => {
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "not a url", `https://x.test/${"a".repeat(3000)}`]) {
      const { api, log } = fakeEditor();
      const got = await new IntegratedBrowser(api, () => undefined).acquireWithPage(bad);
      expect(got.adopt).toBe(false);
      expect(log.urls).toEqual(["about:blank"]);
    }
  });

  it("refuses a proxy that is not on this machine or is malformed", () => {
    expect(proxyUrl({ host: "127.0.0.1", port: 9, path: "/x" })).toBe("ws://127.0.0.1:9/x");
    expect(proxyUrl({ host: "::1", port: 9, path: "x" })).toBe("ws://[::1]:9/x");
    for (const bad of [
      undefined, null, "x", {},
      { host: "10.0.0.5", port: 9, path: "/x" },
      { host: "example.com", port: 9, path: "/x" },
      { host: "127.0.0.1", port: 0, path: "/x" },
      { host: "127.0.0.1", port: 70000, path: "/x" },
      { host: "127.0.0.1", port: "9", path: "/x" },
      { host: "127.0.0.1", port: 9, path: "/a b" },
      { host: "127.0.0.1", port: 9, path: 5 },
    ]) expect(() => proxyUrl(bad), JSON.stringify(bad)).toThrow();
  });

  it("fails clearly when the editor does not answer the proxy request, and stays unverified", async () => {
    const { api } = fakeEditor({ hang: true });
    const b = new IntegratedBrowser({ ...api, sleep: () => Promise.resolve() }, () => undefined);
    await expect(b.acquire()).rejects.toThrow(/does not provide a browser endpoint/);
    expect(b.probe().verified).toBe(false);
  });

  it("fails when the editor refuses to start its browser session", async () => {
    const { api } = fakeEditor({ startOk: false });
    await expect(new IntegratedBrowser(api, () => undefined).acquire()).rejects.toThrow(/refused to start/);
  });
});
