import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIONS, ACTION_IDS, ROUTES } from "../src/ui/presentation/actions.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { CADENCE, PresentationStore, type StoreDeps } from "../src/ui/presentation/store.js";
import type { Snapshot } from "../src/ui/status.js";
import { NOW, provider, snap, task } from "./support/ui-state.js";

describe("webview messages are decoded strictly", () => {
  it("accepts exactly the four message kinds in their exact shape", () => {
    expect(decodeWebviewMessage({ type: "ready" })).toEqual({ type: "ready" });
    for (const route of ROUTES) expect(decodeWebviewMessage({ type: "navigate", route })).toEqual({ type: "navigate", route });
    expect(decodeWebviewMessage({ type: "filter", value: "alice" })).toEqual({ type: "filter", value: "alice" });
    expect(decodeWebviewMessage({ type: "action", action: "provider.login", target: "chatgpt-web" })).toEqual({ type: "action", action: "provider.login", target: "chatgpt-web" });
    expect(decodeWebviewMessage({ type: "action", action: "workspace.activate" })).toEqual({ type: "action", action: "workspace.activate" });
  });
  it("rejects arbitrary commands, methods, unknown types, extra fields and wrong shapes", () => {
    const bad: unknown[] = [
      undefined, null, "ready", 7, [], {}, { type: "x" },
      { type: "command", command: "workbench.action.reloadWindow" },
      { type: "action", action: "workbench.action.reloadWindow" },
      { type: "action", action: "codemcp.restartGateway" },
      { type: "action", command: "codemcp.restartGateway" },
      { type: "action", action: "gateway.restart", extra: 1 },
      { type: "action", action: "__proto__" },
      { type: "action", action: "toString" },
      { type: "action", action: "provider.login" },
      { type: "action", action: "agent.cancel" },
      { type: "action", action: "provider.login", target: "../../etc/passwd" },
      { type: "action", action: "provider.login", target: "a b" },
      { type: "action", action: "provider.login", target: "x".repeat(81) },
      { type: "action", action: "provider.login", target: 5 },
      { type: "navigate", route: "https://evil.example" },
      { type: "navigate", route: "tools" },
      { type: "navigate", route: "overview", extra: true },
      { type: "navigate" },
      { type: "filter", value: "x".repeat(65) },
      { type: "filter", value: 3 },
      { type: "filter", value: "a", extra: 1 },
      { type: "ready", extra: 1 },
    ];
    for (const m of bad) expect(decodeWebviewMessage(m), JSON.stringify(m)).toBeUndefined();
  });
  it("every allowlisted action maps to one of this extension's commands, and none is a restart reachable without its confirmation", () => {
    for (const id of ACTION_IDS) {
      const spec = ACTIONS[id];
      if (spec.kind === "command") expect(spec.command, id).toMatch(/^codemcp\./);
    }
    expect(ACTIONS["gateway.restart"]).toEqual({ kind: "command", command: "codemcp.restartGateway" });
  });
});

function fixture(over: { snapshot?: () => Snapshot; gateway?: StoreDeps["gateway"]; host?: StoreDeps["host"] } = {}) {
  let now = NOW;
  let link: Snapshot = snap();
  const gateway = vi.fn(over.gateway ?? (async (m: string) => (m === "providers.list" ? { providers: [provider()] } : m === "browser.status" ? { backend: "integrated", externalEnabled: false, adapters: [], sessions: [] } : m === "gateway.info" ? { version: "0.1.0" } : { events: [] })));
  const host = vi.fn(over.host ?? (async (m: string) => (m === "agents.monitor" ? { agents: [task()] } : {})));
  const timers: { fn: () => void; at: number; id: number }[] = [];
  let nextId = 1;
  const d: StoreDeps = {
    snapshot: over.snapshot ?? (() => link), gateway, host, identity: () => "w1", approvals: () => ({ pending: [], history: [] }),
    features: () => ({ remoteName: undefined, appName: "x", uiKind: "desktop", trusted: true, api: {} }),
    now: () => now,
    setTimeout: (fn, ms) => { const id = nextId++; timers.push({ fn, at: now + ms, id }); return id; },
    clearTimeout: (h) => { const i = timers.findIndex((t) => t.id === h); if (i >= 0) timers.splice(i, 1); },
    log: () => undefined,
  };
  const store = new PresentationStore(d);
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > end) break;
      timers.shift();
      now = t.at;
      t.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    now = end;
  };
  return { store, gateway, host, timers, advance, setLink: (s: Snapshot) => { link = s; }, tick: (ms: number) => { now += ms; } };
}
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe("the presentation store", () => {
  beforeEach(() => { vi.useRealTimers(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("fetches nothing and keeps no timer while nothing is visible", async () => {
    const f = fixture();
    f.store.noteSnapshot();
    await f.advance(120_000);
    expect(f.gateway).not.toHaveBeenCalled();
    expect(f.host).not.toHaveBeenCalled();
    expect(f.timers).toHaveLength(0);
    expect(f.store.stats.fetches).toBe(0);
  });
  it("polls only what is watched, at each topic's own cadence, and stops when the watcher goes away", async () => {
    const f = fixture();
    f.store.noteSnapshot();
    const w = f.store.watch(["agents"]);
    await settle();
    expect(f.host).toHaveBeenCalledTimes(1);
    await f.advance(CADENCE.agents * 3 + 500);
    expect(f.host.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(f.gateway).not.toHaveBeenCalled();
    const before = f.host.mock.calls.length;
    w.dispose();
    expect(f.timers).toHaveLength(0);
    await f.advance(60_000);
    expect(f.host.mock.calls.length).toBe(before);
  });
  it("tells listeners only when a topic's content really changed: 60 idle seconds cause no redraw", async () => {
    const f = fixture();
    f.store.noteSnapshot();
    const heard: string[][] = [];
    f.store.onDidChange((c) => heard.push([...c]));
    f.store.watch(["agents", "providers"]);
    await settle();
    const first = heard.length;
    expect(first).toBeGreaterThan(0);
    await f.advance(60_000);
    expect(f.store.stats.fetches).toBeGreaterThan(10);
    expect(heard.length, "identical answers are not changes").toBe(first);
  });
  it("a slow older answer cannot overwrite a newer one", async () => {
    let release: (v: Record<string, unknown>) => void = () => undefined;
    let calls = 0;
    const f = fixture({ host: async () => { calls++; return calls === 1 ? new Promise((r) => { release = r; }) : { agents: [task({ state: "completed" })] }; } });
    f.store.noteSnapshot();
    const slow = f.store.fetch(["agents"]);
    await f.store.fetch(["agents"]);
    expect(f.store.state().agents?.[0]?.state).toBe("completed");
    release({ agents: [task({ state: "needs_user_action" })] });
    await slow;
    expect(f.store.state().agents?.[0]?.state, "the stale answer was dropped").toBe("completed");
  });
  it("detaching the gateway drops everything fetched from it at once, and an answer that arrives later is discarded", async () => {
    let release: (v: Record<string, unknown>) => void = () => undefined;
    let first = true;
    const f = fixture({ gateway: async (m) => { if (m === "providers.list" && first) { first = false; return new Promise((r) => { release = r; }); } return m === "providers.list" ? { providers: [provider({ status: "connected_verified", lastVerifiedAt: NOW })] } : { backend: "integrated", externalEnabled: false, adapters: [], sessions: [] }; } });
    f.store.noteSnapshot();
    await f.store.fetch(["agents"]);
    expect(f.store.state().agents).toBeDefined();
    const pending = f.store.fetch(["providers"]);
    await settle();
    f.setLink(snap({ link: { state: "failed", reason: "gone" } }));
    f.store.noteSnapshot();
    expect(f.store.state().agents, "remote facts are gone with the gateway").toBeUndefined();
    release({ providers: [provider({ status: "connected_verified", lastVerifiedAt: NOW })] });
    await pending;
    expect(f.store.state().providers, "a late answer from the old gateway is not shown").toBeUndefined();
  });
  it("a new gateway process invalidates the old facts too", async () => {
    const f = fixture();
    f.store.noteSnapshot();
    await f.store.fetch(["providers"]);
    expect(f.store.state().providers).toBeDefined();
    f.setLink(snap({ link: { state: "attached", owner: true, gatewayVersion: "0.1.0", pid: 99 } }));
    f.store.noteSnapshot();
    expect(f.store.state().providers).toBeUndefined();
  });
  it("a failing request is reported as unavailable with a sanitized reason, never as stale data", async () => {
    const f = fixture({ host: async () => { throw new Error("cannot reach C:\\Users\\mew\\secret\\host token=abcdefghijklmnopqrstuvwxyz0123456789"); } });
    f.store.noteSnapshot();
    await f.store.fetch(["agents"]);
    const st = f.store.state();
    expect(st.agents).toBeUndefined();
    expect(st.agentsError).toBeDefined();
    expect(st.agentsError).not.toMatch(/mew|abcdefghijklmnopqrstuvwxyz/);
  });
  it("a visual fixture replaces what it names, null clears a fact, and undefined restores the real state", async () => {
    const f = fixture();
    f.store.noteSnapshot();
    await f.store.fetch(["agents", "providers"]);
    const heard = vi.fn();
    f.store.onDidChange(heard);
    f.store.force({ agents: [task({ state: "completed" })], providers: null as never, snapshot: { link: { state: "failed", reason: "x" } } });
    expect(heard).toHaveBeenCalled();
    const st = f.store.state();
    expect(st.agents?.[0]?.state).toBe("completed");
    expect(st.providers).toBeUndefined();
    expect(st.snapshot.link.state).toBe("failed");
    expect(st.snapshot.companion.state, "unnamed parts of the snapshot stay real").toBe("connected");
    f.store.force(undefined);
    expect(f.store.state().agents?.[0]?.state).toBe("needs_user_action");
    expect(f.store.state().providers).toBeDefined();
  });
  it("disposing releases the timer and the listeners", async () => {
    const f = fixture();
    f.store.noteSnapshot();
    const heard = vi.fn();
    f.store.onDidChange(heard);
    f.store.watch(["agents"]);
    await settle();
    heard.mockClear();
    f.store.dispose();
    expect(f.timers).toHaveLength(0);
    f.setLink(snap({ link: { state: "failed", reason: "x" } }));
    f.store.noteSnapshot();
    expect(heard).not.toHaveBeenCalled();
  });
});
