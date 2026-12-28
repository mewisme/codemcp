import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIONS, ACTION_IDS, ROUTES } from "../src/ui/presentation/actions.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { CADENCE, PresentationStore, type StoreDeps } from "../src/ui/presentation/store.js";
import { endpointsBlocks } from "../src/ui/presentation/endpoints-page.js";
import type { Snapshot } from "../src/ui/status.js";
import { ENDPOINTS } from "./support/model-api.js";
import { DETAIL, RUN, STATUS as SUBAGENT } from "./support/subagent.js";
import { NOW, operation, policy, snap } from "./support/ui-state.js";

describe("webview messages are decoded strictly", () => {
  it("accepts exactly the four message kinds in their exact shape", () => {
    expect(decodeWebviewMessage({ type: "ready" })).toEqual({ type: "ready" });
    for (const route of ROUTES) expect(decodeWebviewMessage({ type: "navigate", route })).toEqual({ type: "navigate", route });
    expect(decodeWebviewMessage({ type: "filter", value: "alice" })).toEqual({ type: "filter", value: "alice" });
    expect(decodeWebviewMessage({ type: "action", action: "subagent.cancel", target: RUN.runId })).toEqual({ type: "action", action: "subagent.cancel", target: RUN.runId });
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
      { type: "action", action: "subagent.cancel" },
      { type: "action", action: "agent.cancel", target: "agent-1" },
      { type: "action", action: "subagent.cancel", target: "../../etc/passwd" },
      { type: "action", action: "subagent.cancel", target: "a b" },
      { type: "action", action: "subagent.cancel", target: "x".repeat(81) },
      { type: "action", action: "subagent.cancel", target: 5 },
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

function fixture(over: { snapshot?: () => Snapshot; gateway?: StoreDeps["gateway"]; host?: StoreDeps["host"]; identity?: StoreDeps["identity"] } = {}) {
  let now = NOW;
  let link: Snapshot = snap();
  const gateway = vi.fn(over.gateway ?? (async (m: string) => (m === "subagent.runs" ? { runs: [RUN] } : m === "subagent.status" ? SUBAGENT : m === "gateway.info" ? { version: "0.1.0" } : { events: [] })));
  const host = vi.fn(over.host ?? (async (m: string) => (m === "skills.list" ? { skills: [{ name: "a" }] } : {})));
  const timers: { fn: () => void; at: number; id: number }[] = [];
  let nextId = 1;
  const d: StoreDeps = {
    snapshot: over.snapshot ?? (() => link), gateway, host, identity: over.identity ?? (() => "w1"), approvals: () => ({ pending: [], history: [] }),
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
    const w = f.store.watch(["skills"]);
    await settle();
    expect(f.host).toHaveBeenCalledTimes(1);
    await f.advance(CADENCE.skills * 3 + 500);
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
    f.store.watch(["skills", "subagentRuns"]);
    await settle();
    const first = heard.length;
    expect(first).toBeGreaterThan(0);
    await f.advance(60_000);
    expect(f.store.stats.fetches).toBeGreaterThan(10);
    expect(heard.length, "identical answers are not changes").toBe(first);
  });
  it("a page that opens asks once for each topic, and a later refresh asks again", async () => {
    const f = fixture({ host: () => new Promise(() => undefined) });
    f.store.noteSnapshot();
    const w = f.store.watch([]);
    // What the Control Center does when a page opens.
    w.set(["skills", "changes"]);
    void f.store.fetch(["skills", "changes"]);
    expect(f.host.mock.calls.map(([m]) => m)).toEqual(["skills.list", "inspect.changes"]);
    await settle();
    void f.store.fetch(["skills"]);
    expect(f.host, "a command that changed something is not answered by the older question").toHaveBeenCalledTimes(3);
  });
  it("reads the browser profiles in a window without a folder, and asks the workspace host nothing there", async () => {
    const f = fixture({ identity: () => undefined, gateway: async (m) => (m === "profiles.list" ? { profiles: [] } : m === "browser.sessions" ? { sessions: [] } : {}) });
    f.store.noteSnapshot();
    f.store.watch(["browserHub", "skills"]);
    await settle();
    expect(f.store.state().browserHub).toMatchObject({ profiles: [], sessions: [] });
    expect(f.host).not.toHaveBeenCalled();
  });
  it("one failed poll says the model endpoints are unavailable, and the open profile is back with the next answer", async () => {
    let down = false;
    const f = fixture({ gateway: async () => { if (down) throw new Error("deadline"); return ENDPOINTS; } });
    f.store.noteSnapshot();
    const shown = () => JSON.stringify(endpointsBlocks(f.store.state(), { id: "openai" }));
    await f.store.fetch(["endpoints"]);
    const before = shown();
    expect(before).toContain("https://api.example.com/v1");
    down = true;
    await f.store.fetch(["endpoints"]);
    expect(shown()).toContain("deadline");
    expect(shown()).not.toContain("https://api.example.com/v1");
    down = false;
    await f.store.fetch(["endpoints"]);
    expect(shown()).toBe(before);
  });
  it("a slow older answer cannot overwrite a newer one", async () => {
    let release: (v: Record<string, unknown>) => void = () => undefined;
    let calls = 0;
    const f = fixture({ host: async () => { calls++; return calls === 1 ? new Promise((r) => { release = r; }) : { skills: [{ name: "new" }] }; } });
    f.store.noteSnapshot();
    const slow = f.store.fetch(["skills"]);
    await f.store.fetch(["skills"]);
    expect(f.store.state().skills?.list[0]?.name).toBe("new");
    release({ skills: [{ name: "old" }] });
    await slow;
    expect(f.store.state().skills?.list[0]?.name, "the stale answer was dropped").toBe("new");
  });
  it("shows an answer that takes longer than the cadence, and asks once at a time", async () => {
    let open = 0, most = 0;
    const waiting: { at: number; answer: () => void }[] = [];
    let now = 0;
    const f = fixture({ host: () => new Promise((resolve) => { most = Math.max(most, ++open); waiting.push({ at: now + CADENCE.changes + 1500, answer: () => { open--; resolve({ recent: [] }); } }); }) });
    const run = async (ms: number): Promise<void> => {
      for (const end = now + ms; now < end;) { now += 500; await f.advance(500); while (waiting[0] && waiting[0].at <= now) waiting.shift()!.answer(); await settle(); }
    };
    f.store.noteSnapshot();
    f.store.watch(["changes"]);
    await run(CADENCE.changes + 1000);
    expect(f.store.state().changes).toBeUndefined();
    await run(1000);
    expect(f.store.state().changes).toEqual({ recent: [] });
    await run(30_000);
    expect(most, "one request at a time").toBe(1);
    expect(f.host.mock.calls.length, "polling goes on").toBeGreaterThan(5);
  });
  it("a source that stops answering replaces the old fact with the error, and holds back no other topic", async () => {
    let hung = false;
    let fail: ((e: Error) => void) | undefined;
    let version = 1;
    const f = fixture({
      host: () => (hung ? new Promise((_, reject) => { fail = reject; }) : Promise.resolve({ recent: [] })),
      gateway: async () => ({ version: String(version) }),
    });
    f.store.noteSnapshot();
    const heard: string[] = [];
    f.store.onDidChange((c) => heard.push(...c));
    f.store.watch(["changes", "info"]);
    await settle();
    expect(f.store.state().changes).toEqual({ recent: [] });
    hung = true;
    version = 2;
    heard.length = 0;
    // Both are due and asked together: the answer of one is announced while the other still waits.
    f.tick(CADENCE.info);
    await f.advance(1000);
    await settle();
    expect(heard).toEqual(["info"]);
    await f.advance(9000);
    expect(f.host, "nothing more is sent to a source that has not answered").toHaveBeenCalledTimes(2);
    fail!(new Error("the workspace host did not answer in time"));
    await settle();
    expect(f.store.state()).toMatchObject({ changesError: expect.stringContaining("did not answer") });
    expect(f.store.state().changes).toBeUndefined();
  });
  it("applies answers in the order they were asked: an older one shows until the newer one arrives", async () => {
    const release: ((v: Record<string, unknown>) => void)[] = [];
    const f = fixture({ host: () => new Promise((r) => { release.push(r); }) });
    f.store.noteSnapshot();
    const both = [f.store.fetch(["skills"]), f.store.fetch(["skills"])];
    release[0]!({ skills: [{ name: "first" }] });
    await settle();
    expect(f.store.state().skills?.list[0]?.name).toBe("first");
    release[1]!({ skills: [{ name: "second" }] });
    await Promise.all(both);
    expect(f.store.state().skills?.list[0]?.name).toBe("second");
  });
  it("an answer about the run that was open before is never shown for the one open now", async () => {
    const release: ((v: Record<string, unknown>) => void)[] = [];
    const f = fixture({ gateway: () => new Promise((r) => { release.push(r); }) });
    f.store.noteSnapshot();
    f.store.setRunSelected(RUN.runId);
    const old = f.store.fetch(["subagentRun"]);
    f.store.setRunSelected("sub-" + "b".repeat(32));
    release[0]!({ ...DETAIL });
    await old;
    expect(f.store.state().subagentRun).toBeUndefined();
  });
  it("detaching the gateway drops everything fetched from it at once, and an answer that arrives later is discarded", async () => {
    let release: (v: Record<string, unknown>) => void = () => undefined;
    let first = true;
    const f = fixture({ gateway: async (m) => { if (m === "subagent.runs" && first) { first = false; return new Promise((r) => { release = r; }); } return { runs: [RUN] }; } });
    f.store.noteSnapshot();
    await f.store.fetch(["skills"]);
    expect(f.store.state().skills).toBeDefined();
    const pending = f.store.fetch(["subagentRuns"]);
    await settle();
    f.setLink(snap({ link: { state: "failed", reason: "gone" } }));
    f.store.noteSnapshot();
    expect(f.store.state().skills, "remote facts are gone with the gateway").toBeUndefined();
    release({ runs: [RUN] });
    await pending;
    expect(f.store.state().subagentRuns, "a late answer from the old gateway is not shown").toBeUndefined();
  });
  it("a new gateway process invalidates the old facts too", async () => {
    const f = fixture();
    f.store.noteSnapshot();
    await f.store.fetch(["subagentRuns"]);
    expect(f.store.state().subagentRuns).toBeDefined();
    f.setLink(snap({ link: { state: "attached", owner: true, gatewayVersion: "0.1.0", pid: 99 } }));
    f.store.noteSnapshot();
    expect(f.store.state().subagentRuns).toBeUndefined();
  });
  it("a failing request is reported as unavailable with a sanitized reason, never as stale data", async () => {
    const f = fixture({ host: async () => { throw new Error("cannot reach C:\\Users\\mew\\secret\\host token=abcdefghijklmnopqrstuvwxyz0123456789"); } });
    f.store.noteSnapshot();
    await f.store.fetch(["skills"]);
    const st = f.store.state();
    expect(st.skills).toBeUndefined();
    expect(st.skillsError).toBeDefined();
    expect(st.skillsError).not.toMatch(/mew|abcdefghijklmnopqrstuvwxyz/);
  });
  it("a visual fixture replaces what it names, null clears a fact, and undefined restores the real state", async () => {
    const f = fixture();
    f.store.noteSnapshot();
    await f.store.fetch(["skills", "subagentRuns"]);
    const heard = vi.fn();
    f.store.onDidChange(heard);
    f.store.force({ skills: { list: [], problems: [] }, subagentRuns: null as never, snapshot: { link: { state: "failed", reason: "x" } } });
    expect(heard).toHaveBeenCalled();
    const st = f.store.state();
    expect(st.skills?.list).toEqual([]);
    expect(st.subagentRuns).toBeUndefined();
    expect(st.snapshot.link.state).toBe("failed");
    expect(st.snapshot.companion.state, "unnamed parts of the snapshot stay real").toBe("connected");
    f.store.force(undefined);
    expect(f.store.state().skills?.list).toHaveLength(1);
    expect(f.store.state().subagentRuns).toBeDefined();
  });
  it("disposing releases the timer and the listeners", async () => {
    const f = fixture();
    f.store.noteSnapshot();
    const heard = vi.fn();
    f.store.onDidChange(heard);
    f.store.watch(["skills"]);
    await settle();
    heard.mockClear();
    f.store.dispose();
    expect(f.timers).toHaveLength(0);
    f.setLink(snap({ link: { state: "failed", reason: "x" } }));
    f.store.noteSnapshot();
    expect(heard).not.toHaveBeenCalled();
  });
});

describe("the operations, policy and approvals topics", () => {
  const answers = (over: Record<string, () => Record<string, unknown> | Promise<Record<string, unknown>>> = {}): StoreDeps["gateway"] => async (m) => {
    const h = over[m];
    if (h) return h();
    if (m === "operations.list") return { items: [operation()], counts: { running: 1, blocking: 1, unknown: 0, total: 1 }, quiescing: false, hostAnswered: true };
    if (m === "operations.blockers") return { blockers: [operation()], canDeactivate: false, generation: 1, quiescing: false, hostAnswered: true };
    if (m === "policy.get") return policy("ask") as unknown as Record<string, unknown>;
    if (m === "approvals.pending") return { pending: [{ approvalId: "a1", tool: "run_command", principal: "alice", ingress: "http", createdAt: NOW, expiresAt: NOW + 60_000 }] };
    return {};
  };

  it("asks nothing and polls nothing while no view that shows them is visible", async () => {
    const f = fixture({ gateway: answers() });
    f.store.noteSnapshot();
    const hidden = f.store.watch(["skills"]);
    await settle();
    await f.advance(60_000);
    expect(f.gateway.mock.calls.filter(([m]) => /^(operations|policy|approvals)\./.test(m as string))).toHaveLength(0);
    hidden.dispose();
  });

  it("polls the list and the blockers together about every 3 s, only while watched, and stops when the watcher goes", async () => {
    expect(CADENCE.operations).toBeLessThanOrEqual(3000);
    const f = fixture({ gateway: answers() });
    f.store.noteSnapshot();
    const w = f.store.watch(["operations"]);
    await settle();
    expect(f.gateway.mock.calls.map(([m]) => m).sort()).toEqual(["operations.blockers", "operations.list"]);
    expect(f.gateway.mock.calls.find(([m]) => m === "operations.list")![1]).toEqual({ limit: 200 });
    await f.advance(CADENCE.operations * 3 + 500);
    expect(f.gateway.mock.calls.filter(([m]) => m === "operations.list").length).toBeGreaterThanOrEqual(3);
    expect(f.store.state().operations?.items).toHaveLength(1);
    expect(f.gateway.mock.calls.some(([m]) => m === "policy.get" || m === "approvals.pending")).toBe(false);
    const before = f.gateway.mock.calls.length;
    w.dispose();
    expect(f.timers).toHaveLength(0);
    await f.advance(60_000);
    expect(f.gateway.mock.calls.length).toBe(before);
  });

  it("a running operation's growing duration alone is not a change, a state change is", async () => {
    let n = 0;
    let state = "running";
    const f = fixture({ gateway: answers({ "operations.list": () => ({ items: [operation({ durationMs: 1000 * ++n, updatedAt: NOW + n, state })], counts: { running: 1, blocking: 1, unknown: 0, total: 1 }, quiescing: false, hostAnswered: true }) }) });
    f.store.noteSnapshot();
    const heard: string[][] = [];
    f.store.onDidChange((c) => heard.push([...c]));
    f.store.watch(["operations"]);
    await settle();
    const first = heard.length;
    await f.advance(30_000);
    await settle();
    expect(f.store.stats.byTopic["operations"]).toBeGreaterThan(5);
    expect(heard.length, "only the duration moved").toBe(first);
    state = "cancel_requested";
    await f.advance(CADENCE.operations + 100);
    await settle();
    expect(heard.length).toBeGreaterThan(first);
    expect(f.store.state().operations?.items[0]?.state).toBe("cancel_requested");
  });

  it("follows the cursor so an operation past the first page is not dropped, and stops after a bounded number of pages", async () => {
    const seen: unknown[] = [];
    const pages = 40;
    const gateway: StoreDeps["gateway"] = async (m, payload) => {
      if (m === "operations.blockers") return { blockers: [], canDeactivate: true, quiescing: false, hostAnswered: true };
      if (m !== "operations.list") return {};
      seen.push(payload["cursor"]);
      const at = payload["cursor"] === undefined ? 0 : Number(payload["cursor"]);
      return { items: [operation({ id: `op-${at}` })], nextCursor: at + 1 < pages ? String(at + 1) : null, counts: { running: 0, blocking: 0, unknown: 0, total: pages }, quiescing: false, hostAnswered: true };
    };
    const f = fixture({ gateway });
    f.store.noteSnapshot();
    await f.store.fetch(["operations"]);
    const items = f.store.state().operations!.items;
    expect(items.map((i) => i.id).slice(0, 3)).toEqual(["op-0", "op-1", "op-2"]);
    expect(items.length).toBe(10);
    expect(f.store.state().operations!.counts.total).toBe(pages);
    expect(seen).toEqual([undefined, "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  });

  it("keeps hostAnswered=false and the counts; a failing blockers request does not hide the list", async () => {
    const f = fixture({ gateway: answers({ "operations.list": () => ({ items: [operation({ state: "unknown", blocking: false })], counts: { running: 0, blocking: 0, unknown: 1, total: 1 }, quiescing: true, hostAnswered: false }), "operations.blockers": () => { throw new Error("nope"); } }) });
    f.store.noteSnapshot();
    await f.store.fetch(["operations"]);
    const o = f.store.state().operations!;
    expect(o.hostAnswered).toBe(false);
    expect(o.quiescing).toBe(true);
    expect(o.counts.unknown).toBe(1);
    expect(o.blockers).toBeUndefined();
    expect(f.store.state().operationsError).toBeUndefined();
  });

  it("an error is kept as an error (sanitized), and the next good answer clears it", async () => {
    let fail = true;
    const f = fixture({ gateway: answers({ "policy.get": () => { if (fail) throw new Error("denied at C:\\Users\\mew\\secret\\x.json"); return policy("full_control") as unknown as Record<string, unknown>; } }) });
    f.store.noteSnapshot();
    await f.store.fetch(["policy"]);
    expect(f.store.state().policy).toBeUndefined();
    expect(f.store.state().policyError).toBeDefined();
    expect(f.store.state().policyError).not.toContain("mew");
    fail = false;
    await f.store.fetch(["policy"]);
    expect(f.store.state().policy?.mode).toBe("full_control");
    expect(f.store.state().policyError).toBeUndefined();
  });

  it("approvals.pending is kept apart from this window's own queue", async () => {
    const f = fixture({ gateway: answers() });
    f.store.noteSnapshot();
    await f.store.fetch(["approvals"]);
    expect(f.store.state().gatewayApprovals).toHaveLength(1);
    expect(f.store.state().approvals.pending).toEqual([]);
  });

  it("drops operations, policy and approvals the moment the gateway detaches", async () => {
    const f = fixture({ gateway: answers() });
    f.store.noteSnapshot();
    await f.store.fetch(["operations", "policy", "approvals"]);
    expect(f.store.state().operations && f.store.state().policy && f.store.state().gatewayApprovals).toBeTruthy();
    f.setLink(snap({ link: { state: "reconnecting", attempt: 1, reason: "gone" } }));
    f.store.noteSnapshot();
    const s = f.store.state();
    expect([s.operations, s.policy, s.gatewayApprovals]).toEqual([undefined, undefined, undefined]);
  });

  it("does not ask the gateway while it is not attached", async () => {
    const f = fixture({ gateway: answers() });
    f.setLink(snap({ link: { state: "stopped" } }));
    f.store.noteSnapshot();
    await f.store.fetch(["operations", "policy", "approvals"]);
    expect(f.gateway).not.toHaveBeenCalled();
  });
});

describe("the OAuth topics", () => {
  const STATUS_OK = { enabled: true, state: "ready", issuer: "https://mcp.example.com", mcpUrl: "https://mcp.example.com/mcp", publicHost: "mcp.example.com", localOriginUrl: "http://127.0.0.1:8790", port: 8790, devLoopback: false, scopesOffered: ["read"], pendingConsents: 0, grants: { active: 0, total: 0 }, issuerChanged: false };
  const oauthGateway = (over: Record<string, unknown> = {}): StoreDeps["gateway"] => async (m, p) => (m === "oauth.status" ? { ...STATUS_OK, ...over } : m === "oauth.grants" ? { grants: [], total: 0, ...p } : { events: [] });

  it("parses what the gateway says and reports an unreadable answer as an error, never as a state", async () => {
    const f = fixture({ gateway: oauthGateway() });
    await f.store.fetch(["oauth"]);
    expect(f.store.state().oauth).toMatchObject({ state: "ready", mcpUrl: "https://mcp.example.com/mcp" });
    const bad = fixture({ gateway: oauthGateway({ state: "wonderful" }) });
    await bad.store.fetch(["oauth"]);
    expect(bad.store.state().oauth).toBeUndefined();
    expect(bad.store.state().oauthError).toMatch(/could not read/);
  });
  it("asks for the page the person is on, and steps back when that page is gone", async () => {
    const asked: Record<string, unknown>[] = [];
    const f = fixture({ gateway: async (m, p) => { if (m !== "oauth.grants") return {}; asked.push(p); return p["offset"] === 40 ? { grants: [], total: 25 } : { grants: [{ id: "g-1", clientId: "c", clientDisplay: "A", identity: "known", scopes: ["read"], createdMs: 1, lastUsedMs: null, expiresMs: null, status: "active" }], total: 25 }; } });
    f.store.setOAuthOffset(40);
    await f.store.fetch(["oauthGrants"]);
    expect(asked.map((p) => p["offset"])).toEqual([40, 20]);
    expect(f.store.state().oauthGrants).toMatchObject({ offset: 20, total: 25 });
  });
  it("keeps the last test result with the facts and drops everything when the gateway detaches", async () => {
    const f = fixture({ gateway: oauthGateway() });
    f.store.noteSnapshot();
    await f.store.fetch(["oauth"]);
    f.store.setOAuthTest({ ok: true, checks: [] });
    expect(f.store.state().oauthTest).toEqual({ ok: true, checks: [] });
    f.setLink(snap({ link: { state: "stopped" } }));
    f.store.noteSnapshot();
    expect(f.store.state().oauth).toBeUndefined();
    expect(f.store.state().oauthTest).toBeUndefined();
  });
  it("sanitises how the gateway says the local endpoint authenticates", async () => {
    const f = fixture({ gateway: async (m) => (m === "gateway.info" ? { version: "0.1.0", localAuth: "none" } : {}) });
    await f.store.fetch(["info"]);
    expect(f.store.state().info?.localAuth).toBe("none");
    const g = fixture({ gateway: async (m) => (m === "gateway.info" ? { version: "0.1.0", localAuth: "<script>" } : {}) });
    await g.store.fetch(["info"]);
    expect(g.store.state().info?.localAuth).toBeUndefined();
  });
});
