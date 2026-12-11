import { describe, expect, it } from "vitest";
import { LogViewer, POLL_MS, logChoices, logIdOf, logUri, resolveLog, type ViewerEnv } from "../src/ui/log-viewer.js";
import type { LogInfo } from "../src/workspace/exec-log.js";

type Timer = { fn: () => void; at: number; id: number };

function rig() {
  let now = 0;
  let next = 1;
  const timers = new Map<number, Timer>();
  const logs = new Map<string, { text: string; running: boolean }>();
  const visible = new Set<string>();
  const calls = { reads: 0, shown: [] as string[], changed: [] as string[], info: [] as string[] };
  let hostDown = false;
  const env: ViewerEnv = {
    host: (method, payload) => {
      calls.reads++;
      if (hostDown) return Promise.reject(new Error("host is gone"));
      const l = logs.get(String(payload["id"]));
      if (method !== "inspect.logRead" || !l) return Promise.reject(Object.assign(new Error("unknown log"), { code: "InvalidRequest" }));
      return Promise.resolve({ id: payload["id"], info: { state: l.running ? "running" : "ended" }, text: l.text });
    },
    show: (id) => { calls.shown.push(id); visible.add(id); return viewer.provide(id).then(() => undefined); },
    visible: (id) => visible.has(id),
    changed: (id) => { calls.changed.push(id); void viewer.provide(id); },
    info: (m) => { calls.info.push(m); },
    setTimeout: (fn, ms) => { const id = next++; timers.set(id, { fn, at: now + ms, id }); return id; },
    clearTimeout: (h) => { timers.delete(h as number); },
  };
  const viewer = new LogViewer(env);
  const advance = async (ms: number): Promise<void> => {
    now += ms;
    for (const t of [...timers.values()].filter((x) => x.at <= now)) { timers.delete(t.id); t.fn(); }
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  return { viewer, logs, visible, calls, timers, advance, down: () => { hostDown = true; } };
}

describe("the log document", () => {
  it("maps uris to ids and back, and refuses anything else", () => {
    expect(logIdOf("codemcp-log", `/${logUri("abc-1").slice("codemcp-log:/".length)}`)).toBe("abc-1");
    expect(logIdOf("file", "/abc.log")).toBeUndefined();
    expect(logIdOf("codemcp-log", "/../x.log")).toBeUndefined();
    expect(logIdOf("codemcp-log", "/a/b.log")).toBeUndefined();
  });

  it("opens beside the editor with the text read once, and refreshes only when the text changed", async () => {
    const r = rig();
    r.logs.set("l1", { text: "out | a\n", running: true });
    expect(await r.viewer.open("l1")).toBe(true);
    expect(r.calls.shown).toEqual(["l1"]);
    expect(r.calls.reads).toBe(1);
    await r.advance(POLL_MS);
    expect(r.calls.changed).toEqual([]);
    r.logs.get("l1")!.text = "out | a\nout | b\n";
    await r.advance(POLL_MS);
    expect(r.calls.changed).toEqual(["l1"]);
    expect(await r.viewer.provide("l1")).toBe("out | a\nout | b\n");
  });

  it("stops polling once the run ended, and leaves no timer behind", async () => {
    const r = rig();
    r.logs.set("l1", { text: "out | a\n", running: true });
    await r.viewer.open("l1");
    r.logs.set("l1", { text: "out | a\n# ended: exit code 0\n", running: false });
    await r.advance(POLL_MS);
    expect(r.calls.changed).toEqual(["l1"]);
    expect(r.viewer.polling).toBe(0);
    expect(r.timers.size).toBe(0);
    const reads = r.calls.reads;
    await r.advance(5 * POLL_MS);
    expect(r.calls.reads).toBe(reads);
  });

  it("stops polling when the document is no longer visible and resumes when it is shown again", async () => {
    const r = rig();
    r.logs.set("l1", { text: "out | a\n", running: true });
    await r.viewer.open("l1");
    r.visible.clear();
    await r.advance(POLL_MS);
    expect(r.viewer.polling).toBe(0);
    expect(r.timers.size).toBe(0);
    r.logs.get("l1")!.text += "out | later\n";
    r.visible.add("l1");
    r.viewer.visibleChanged(["l1"]);
    await r.advance(0);
    expect(await r.viewer.provide("l1")).toContain("later");
    expect(r.viewer.polling).toBe(1);
  });

  it("shows one note, not an error, for a cleared or expired log, and refuses to open it", async () => {
    const r = rig();
    expect(await r.viewer.open("gone")).toBe(false);
    expect(r.calls.shown).toEqual([]);
    expect(r.calls.info[0]).toContain("cleared or has expired");
    expect(await r.viewer.provide("gone")).toMatch(/^# This log was cleared or has expired\..*\n$/);
  });

  it("after a clear every open document is told to redraw, so none keeps stale text", async () => {
    const r = rig();
    r.logs.set("l1", { text: "out | a\n", running: false });
    r.logs.set("l2", { text: "out | b\n", running: false });
    await r.viewer.open("l1");
    await r.viewer.open("l2");
    r.logs.clear();
    r.calls.changed.length = 0;
    r.viewer.clearedAll();
    expect(r.calls.changed.sort()).toEqual(["l1", "l2"]);
    await Promise.resolve();
    expect(await r.viewer.provide("l1")).toContain("cleared or has expired");
  });

  it("says the host is not answering when it is gone, and stops polling", async () => {
    const r = rig();
    r.logs.set("l1", { text: "out | a\n", running: true });
    await r.viewer.open("l1");
    r.down();
    await r.advance(POLL_MS);
    expect(await r.viewer.provide("l1")).toContain("did not answer");
    expect(r.viewer.polling).toBe(0);
  });

  it("dispose cancels the timer", async () => {
    const r = rig();
    r.logs.set("l1", { text: "x", running: true });
    await r.viewer.open("l1");
    expect(r.timers.size).toBe(1);
    r.viewer.dispose();
    expect(r.timers.size).toBe(0);
  });
});

describe("choosing a log", () => {
  const l = (over: Partial<LogInfo>): LogInfo => ({ id: "a", source: "command", title: "npm test", ref: undefined, operationId: "call-1", generation: 1, workspace: "w", expiresAt: undefined, state: "ended", status: "exit code 0", startedAt: 0, endedAt: 1, bytes: 1, capped: false, droppedBytes: 0, ...over });
  it("resolves a log id, or the newest log of a run or of the call that started it", () => {
    const logs = [l({ id: "a", ref: "proc-1", startedAt: 1 }), l({ id: "b", ref: "proc-1", startedAt: 5 }), l({ id: "c", operationId: "call-9", startedAt: 2 })];
    expect(resolveLog(logs, "c")?.id).toBe("c");
    expect(resolveLog(logs, "proc-1")?.id).toBe("b");
    expect(resolveLog(logs, "call-9")?.id).toBe("c");
    expect(resolveLog(logs, "nope")).toBeUndefined();
    expect(logChoices(logs, 60_000)[0]).toMatchObject({ value: "a", label: "Command: npm test" });
  });
});
