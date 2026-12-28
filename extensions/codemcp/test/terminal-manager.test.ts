// The terminal lifecycle against a fake editor and a fake clock. A terminal is a display of a run: no test here may see cleanup
// touch a running, unverified, active or pinned terminal, and closing a display never has a way to reach a process.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TERMINAL_SETTINGS, HIDDEN_BUFFER_CHARS, SWEEP_INTERVAL_MS, TERMINAL_LIMITS, TerminalLifecycleManager, readTerminalSettings, type TerminalHandle, type TerminalHost, type TerminalSettings } from "../src/workspace/terminal-manager.js";
import type { TerminalSink } from "../src/workspace/editor-api.js";

const MIN = 60_000;

interface FakeTerminal { name: string; shown: boolean[]; written: string[]; disposed: number; opened: boolean; onOpen(): void }

function rig(settings: Partial<TerminalSettings> = {}) {
  const terminals: FakeTerminal[] = [];
  let active: object | undefined;
  const closeListeners: ((raw: object) => void)[] = [];
  const activeListeners: (() => void)[] = [];
  const subs = { close: 0, active: 0 };
  const host: TerminalHost = {
    create(name, hooks): TerminalHandle {
      const t: FakeTerminal = { name, shown: [], written: [], disposed: 0, opened: false, onOpen: () => { t.opened = true; hooks.onOpen(); } };
      terminals.push(t);
      return { raw: t, show: (p) => void t.shown.push(p), dispose: () => void t.disposed++, fire: (s) => void t.written.push(s) };
    },
    active: () => active,
    onClose: (l) => { closeListeners.push(l); return { dispose: () => void subs.close++ }; },
    onActive: (l) => { activeListeners.push(l); return { dispose: () => void subs.active++ }; },
  };
  const problems: (readonly string[])[] = [];
  const manager = new TerminalLifecycleManager(host, { reading: { settings: { ...DEFAULT_TERMINAL_SETTINGS, ...settings }, problems: [] }, onProblems: (p) => void problems.push(p) });
  return {
    manager, terminals, subs, problems,
    userClose: (t: FakeTerminal): void => { for (const l of closeListeners) l(t); },
    focus: (t: FakeTerminal | undefined): void => { active = t; for (const l of activeListeners) l(); },
  };
}

const finishOk = (s: TerminalSink): void => s.finish("done", { outcome: "success" });
const finishBad = (s: TerminalSink): void => s.finish("failed", { outcome: "failure" });

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
afterEach(() => { vi.useRealTimers(); });

describe("terminal lifecycle: creation and reveal", () => {
  it("creates a terminal without showing it, and shows a failed one on finish under the default policy without taking focus", () => {
    const r = rig();
    const ok = r.manager.open("ok");
    const bad = r.manager.open("bad");
    expect(r.terminals.map((t) => t.shown)).toEqual([[], []]);
    finishOk(ok);
    expect(r.terminals[0]!.shown).toEqual([]);
    finishBad(bad);
    expect(r.terminals[1]!.shown, "revealed once, preserving focus").toEqual([true]);
  });

  it("applies each reveal policy", () => {
    for (const [policy, expectedShown] of [["never", [0, 0]], ["onError", [0, 1]], ["first", [1, 0]], ["always", [1, 1]]] as const) {
      const r = rig({ revealPolicy: policy });
      const a = r.manager.open("a");
      const b = r.manager.open("b");
      finishOk(a);
      finishBad(b);
      expect(r.terminals.map((t) => t.shown.length), policy).toEqual([...expectedShown]);
      expect(r.terminals.flatMap((t) => t.shown).every((p) => p === true), "never steals focus").toBe(true);
    }
  });

  it("treats an unverified end like an error for revealing, and a finish without metadata as a failure", () => {
    const r = rig();
    r.manager.open("u").finish("?", { outcome: "unverified" });
    r.manager.open("m").finish("?");
    expect(r.terminals.map((t) => t.shown.length)).toEqual([1, 1]);
    expect(r.manager.list().map((v) => v.outcome)).toEqual(["unverified", "failure"]);
  });
});

describe("terminal lifecycle: output before the terminal opens", () => {
  it("holds text until the editor opens the terminal, then writes it in order", () => {
    const r = rig();
    const s = r.manager.open("t");
    s.write("one ");
    s.write("two");
    expect(r.terminals[0]!.written).toEqual([]);
    r.terminals[0]!.onOpen();
    expect(r.terminals[0]!.written).toEqual(["one ", "two"]);
    s.write("three");
    expect(r.terminals[0]!.written.at(-1)).toBe("three");
  });

  it("returns to the first column at every line break, before and after the terminal opens", () => {
    const r = rig();
    const s = r.manager.open("cmd");
    s.write("$ one\ntwo\r\nthree\n");
    r.terminals[0]!.onOpen();
    s.write("four\nfive\r\n");
    expect(r.terminals[0]!.written).toEqual(["$ one\r\ntwo\r\nthree\r\n", "four\r\nfive\r\n"]);
  });

  it("bounds what a terminal nobody opened keeps, says what was dropped, and keeps the newest text", () => {
    const r = rig();
    const s = r.manager.open("t");
    const chunk = "x".repeat(10_000);
    for (let i = 0; i < 60; i++) s.write(chunk); // 600k characters
    s.write("THE-END");
    r.terminals[0]!.onOpen();
    const all = r.terminals[0]!.written.join("");
    expect(all.length).toBeLessThan(HIDDEN_BUFFER_CHARS + 200);
    expect(all).toContain("earlier characters were not kept");
    expect(all.endsWith("THE-END")).toBe(true);
  });

  it("masks secrets in everything written, including the echoed command", () => {
    const r = rig();
    const s = r.manager.open("deploy --token ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    s.write("$ curl -H 'Authorization: Bearer abcdefghijklmnop12345' https://x\r\n");
    r.terminals[0]!.onOpen();
    expect(r.terminals[0]!.name).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(r.terminals[0]!.written.join("")).not.toContain("abcdefghijklmnop12345");
  });

  it("drops late writes after the person closed the terminal and holds nothing", () => {
    const r = rig();
    const s = r.manager.open("t");
    s.write("kept?");
    r.userClose(r.terminals[0]!);
    s.write("late");
    r.terminals[0]!.onOpen();
    expect(r.terminals[0]!.written).toEqual([]);
  });
});

describe("terminal lifecycle: protection", () => {
  it("never closes a running terminal, however old or numerous", () => {
    const r = rig({ maxCompleted: 1 });
    for (let i = 0; i < 8; i++) r.manager.open(`run${i}`);
    vi.advanceTimersByTime(5 * 60 * MIN);
    expect(r.terminals.map((t) => t.disposed)).toEqual(Array(8).fill(0));
    expect(r.manager.cleanup()).toEqual({ closed: 0, kept: 0 });
  });

  it("never closes a terminal whose end could not be verified, by age, quota, manual cleanup or deactivation", () => {
    const r = rig({ maxCompleted: 1 });
    r.manager.open("u").finish("?", { outcome: "unverified" });
    for (let i = 0; i < 4; i++) finishOk(r.manager.open(`ok${i}`));
    vi.advanceTimersByTime(24 * 60 * MIN);
    expect(r.terminals[0]!.disposed).toBe(0);
    expect(r.manager.cleanup().kept).toBe(1);
    r.manager.dispose();
    expect(r.terminals[0]!.disposed).toBe(0);
    expect(r.manager.list().map((v) => v.title)).toEqual(["u"]);
  });

  it("protects the terminal the person is looking at and the pinned one, and tries again after the focus moves", () => {
    const r = rig({ maxCompleted: 1 });
    const a = r.manager.open("a"); const b = r.manager.open("b"); const c = r.manager.open("c");
    finishOk(a);
    r.focus(r.terminals[0]!);
    r.manager.pin(2, true);
    finishOk(b);
    finishOk(c);
    // quota is 1 but a is active, b is pinned: only c is eligible and it is the newest of three; it goes (oldest eligible)
    expect(r.terminals.map((t) => t.disposed)).toEqual([0, 0, 1]);
    expect(r.manager.list().length, "the limit is exceeded while nothing else may go").toBe(2);
    r.focus(undefined);
    expect(r.terminals.map((t) => t.disposed), "a is eligible once focus left it").toEqual([1, 0, 1]);
    r.manager.pin(2, false);
    r.focus(r.terminals[1]!); r.focus(undefined);
    expect(r.manager.list().length).toBe(1);
  });
});

describe("terminal lifecycle: quota and age", () => {
  it("closes the oldest finished terminals beyond the limit, in finish order, with a deterministic tie-break", () => {
    const r = rig({ maxCompleted: 3 });
    const sinks = [0, 1, 2, 3, 4].map((i) => r.manager.open(`t${i}`));
    // finish in a different order than creation, two at the same instant
    finishOk(sinks[3]!); vi.advanceTimersByTime(1000);
    finishOk(sinks[1]!); finishOk(sinks[0]!);
    expect(r.terminals.map((t) => t.disposed)).toEqual([0, 0, 0, 0, 0]); // 3 done, at the limit
    vi.advanceTimersByTime(1000);
    finishOk(sinks[2]!); // 4 done: t3 finished first
    expect(r.terminals.map((t) => t.disposed)).toEqual([0, 0, 0, 1, 0]);
    vi.advanceTimersByTime(1000);
    finishOk(sinks[4]!); // 4 done again: t0 and t1 tied: t0 was created first
    expect(r.terminals.map((t) => t.disposed)).toEqual([1, 0, 0, 1, 0]);
  });

  it("applies the success and the failure lifetime separately and counts from the finish, not from the start", () => {
    const r = rig();
    const ok = r.manager.open("ok");
    const bad = r.manager.open("bad");
    vi.advanceTimersByTime(60 * MIN); // running for an hour: nothing happens
    expect(r.terminals.map((t) => t.disposed)).toEqual([0, 0]);
    finishOk(ok); finishBad(bad);
    vi.advanceTimersByTime(TERMINAL_LIMITS.successTtlMinutes.default * MIN - 1);
    expect(r.terminals.map((t) => t.disposed)).toEqual([0, 0]);
    vi.advanceTimersByTime(SWEEP_INTERVAL_MS); // the next sweep after the success lifetime
    expect(r.terminals.map((t) => t.disposed)).toEqual([1, 0]);
    vi.advanceTimersByTime(TERMINAL_LIMITS.failureTtlMinutes.default * MIN);
    expect(r.terminals.map((t) => t.disposed)).toEqual([1, 1]);
    expect(r.manager.list()).toEqual([]);
  });

  it("does nothing automatically when cleanup is off, but a manual cleanup still closes eligible finished terminals only", () => {
    const r = rig({ cleanupEnabled: false, maxCompleted: 1 });
    const run = r.manager.open("running");
    for (let i = 0; i < 3; i++) finishOk(r.manager.open(`d${i}`));
    vi.advanceTimersByTime(48 * 60 * MIN);
    expect(r.terminals.map((t) => t.disposed)).toEqual([0, 0, 0, 0]);
    expect(r.manager.cleanup()).toEqual({ closed: 3, kept: 0 });
    expect(r.terminals.map((t) => t.disposed)).toEqual([0, 1, 1, 1]);
    expect(run).toBeDefined();
  });

  it("follows a changed setting at the next sweep", () => {
    const r = rig();
    finishOk(r.manager.open("a")); finishOk(r.manager.open("b"));
    r.manager.configure({ settings: { ...DEFAULT_TERMINAL_SETTINGS, maxCompleted: 1 }, problems: [] });
    expect(r.terminals.map((t) => t.disposed)).toEqual([1, 0]);
  });
});

describe("terminal lifecycle: closing and races", () => {
  it("a terminal the person closed leaves the registry and is never disposed again, and its finish does not throw or revive it", () => {
    const r = rig();
    const s = r.manager.open("t");
    r.userClose(r.terminals[0]!);
    expect(r.manager.list()).toEqual([]);
    expect(() => finishBad(s)).not.toThrow();
    s.dispose();
    expect(r.terminals[0]!.disposed, "the editor closed it; the manager never calls dispose on it").toBe(0);
    expect(r.terminals[0]!.shown).toEqual([]);
  });

  it("disposes each terminal exactly once whatever races for it: sink.dispose, sweep, quota, manual cleanup, deactivation", () => {
    const r = rig({ maxCompleted: 1 });
    const a = r.manager.open("a"); const b = r.manager.open("b");
    finishOk(a); finishOk(b);
    a.dispose(); a.dispose();
    r.manager.cleanup(); r.manager.sweep(); r.manager.dispose(); r.manager.dispose();
    vi.advanceTimersByTime(10 * 60 * MIN);
    expect(r.terminals.map((t) => t.disposed)).toEqual([1, 1]);
  });

  it("a second finish changes neither the outcome nor the finish time", () => {
    const r = rig();
    const s = r.manager.open("t");
    s.finish("first", { outcome: "unverified" });
    vi.advanceTimersByTime(MIN);
    s.finish("second", { outcome: "success" });
    expect(r.manager.list()[0]).toMatchObject({ outcome: "unverified", finishedAt: 1_000_000 });
    expect(r.terminals[0]!.written.join("")).not.toContain("second");
  });

  it("several callers' terminals are independent: one's finish, close or cleanup never reaches another's", () => {
    const r = rig();
    const a = r.manager.open("a", { operationId: "op-a", callerId: "alice" });
    const b = r.manager.open("b", { operationId: "op-b", callerId: "bob" });
    finishOk(a);
    r.userClose(r.terminals[0]!);
    expect(r.manager.list().map((v) => v.operationId)).toEqual(["op-b"]);
    b.write("still going");
    r.terminals[1]!.onOpen();
    expect(r.terminals[1]!.written).toEqual(["still going"]);
    expect(r.manager.cleanup()).toEqual({ closed: 0, kept: 0 });
  });

  it("reveals the terminal of an operation (by call id or the id of the call that started it) and nothing else", () => {
    const r = rig();
    r.manager.open("a", { operationId: "op-a" });
    r.manager.open("b", { operationId: "op-b" });
    expect(r.manager.reveal("proc-1", "op-b")).toBe(true);
    expect(r.terminals[1]!.shown).toEqual([false]);
    expect(r.terminals[0]!.shown).toEqual([]);
    expect(r.manager.reveal("nope")).toBe(false);
  });
});

describe("terminal lifecycle: timer and deactivation", () => {
  it("runs one unref'd sweep timer only while terminals exist and leaves none behind", () => {
    const r = rig();
    expect(vi.getTimerCount()).toBe(0);
    const a = r.manager.open("a"); const b = r.manager.open("b");
    expect(vi.getTimerCount()).toBe(1);
    finishOk(a); finishOk(b);
    r.manager.cleanup();
    expect(vi.getTimerCount(), "idle manager holds no timer").toBe(0);
    r.manager.open("c");
    r.manager.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(r.subs).toEqual({ close: 1, active: 1 });
  });

  it("closes eligible finished terminals on deactivation when asked, leaves running ones, and keeps them when not asked", () => {
    const on = rig();
    finishOk(on.manager.open("done")); on.manager.open("running");
    on.manager.dispose();
    expect(on.terminals.map((t) => t.disposed)).toEqual([1, 0]);
    const off = rig({ cleanupOnDeactivate: false });
    finishOk(off.manager.open("done"));
    off.manager.dispose();
    expect(off.terminals[0]!.disposed).toBe(0);
  });

  it("closing a terminal has no way to affect the run: the sink exposes no process, artifact or operation handle", () => {
    const r = rig();
    const s = r.manager.open("t");
    expect(Object.keys(s).sort()).toEqual(["dispose", "finish", "write"]);
  });
});

describe("terminal settings", () => {
  const read = (values: Record<string, unknown>) => readTerminalSettings(<T>(key: string, fallback: T): T => (key in values ? (values[key] as T) : fallback));

  it("defaults to the documented values", () => {
    const { settings, problems } = read({});
    expect(problems).toEqual([]);
    expect(settings).toEqual({ cleanupEnabled: true, maxCompleted: 5, successTtlMs: 10 * MIN, failureTtlMs: 30 * MIN, revealPolicy: "onError", cleanupOnDeactivate: true });
  });

  it("keeps the default (off for a switch) and says why for every invalid value, never half-applying", () => {
    const { settings, problems } = read({ "terminal.cleanup.enabled": "yes", "terminal.cleanup.maxCompleted": 0, "terminal.cleanup.successTtlMinutes": 1.5, "terminal.cleanup.failureTtlMinutes": 99_999, "terminal.reveal": "sometimes", "terminal.cleanup.onDeactivate": 1 });
    expect(settings).toEqual({ ...DEFAULT_TERMINAL_SETTINGS, cleanupEnabled: false, cleanupOnDeactivate: false });
    expect(problems).toHaveLength(6);
  });

  it("reports what is wrong once per change, and at the start", () => {
    const r = rig();
    const bad = read({ "terminal.cleanup.maxCompleted": 0 });
    r.manager.configure(bad);
    r.manager.configure(read({ "terminal.cleanup.maxCompleted": 0, "terminal.reveal": "always" }));
    expect(r.problems).toEqual([["codemcp.terminal.cleanup.maxCompleted must be a whole number from 1 to 100; 5 is used."]]);
    r.manager.configure(read({}));
    r.manager.configure(bad);
    expect(r.problems).toHaveLength(2);
    const host: TerminalHost = { create: () => { throw new Error("unused"); }, active: () => undefined, onClose: () => ({ dispose: () => undefined }), onActive: () => ({ dispose: () => undefined }) };
    const atStart: (readonly string[])[] = [];
    new TerminalLifecycleManager(host, { reading: bad, onProblems: (p) => void atStart.push(p) }).dispose();
    expect(atStart).toEqual([bad.problems]);
  });

  it("accepts every reveal policy and converts minutes to milliseconds", () => {
    for (const p of ["never", "onError", "first", "always"]) expect(read({ "terminal.reveal": p }).settings.revealPolicy).toBe(p);
    expect(read({ "terminal.cleanup.successTtlMinutes": 2, "terminal.cleanup.failureTtlMinutes": 3, "terminal.cleanup.maxCompleted": 100 }).settings).toMatchObject({ successTtlMs: 2 * MIN, failureTtlMs: 3 * MIN, maxCompleted: 100 });
  });
});
