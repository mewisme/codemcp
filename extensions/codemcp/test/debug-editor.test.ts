// The real debug adapter layer (debug-editor.ts) under the debug tools' registry, over a stand-in for `vscode.debug`: which session
// a launch owns, how long it may take to start, and what the DAP traffic says about a stopped thread.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionEnvelope } from "@codemcp/protocol";
import type { DebugApi } from "../src/workspace/editor-api.js";
import { DebugRegistry } from "../src/workspace/debug.js";
import { vscodeDebug } from "../src/workspace/debug-editor.js";
import { state } from "./support/fake-vscode.js";

interface Session { id: string; name: string; type: string; configuration: Record<string, unknown>; parentSession?: Session }
interface Tracker { onWillReceiveMessage?(m: unknown): void; onDidSendMessage?(m: unknown): void }
type Config = string | Record<string, unknown>;

const ide = vi.hoisted(() => ({
  onStart: new Set<(s: unknown) => void>(),
  onEnd: new Set<(s: unknown) => void>(),
  factory: undefined as { createDebugAdapterTracker(s: unknown): unknown } | undefined,
  start: undefined as unknown as (config: unknown) => Promise<boolean>,
  stopped: [] as string[],
}));

// A hoisted factory cannot use a static import.
vi.mock("vscode", async () => {
  const { vscode } = await import("./support/fake-vscode.js");
  const on = (set: Set<(s: unknown) => void>) => (l: (s: unknown) => void) => {
    set.add(l);
    return { dispose: () => void set.delete(l) };
  };
  return {
    ...vscode,
    workspace: { getWorkspaceFolder: () => ({ name: "w", uri: "file:///w", index: 0 }), getConfiguration: vscode.workspace.getConfiguration },
    debug: {
      activeDebugSession: undefined,
      breakpoints: [],
      registerDebugAdapterTrackerFactory: (_type: string, f: typeof ide.factory) => {
        ide.factory = f;
        return { dispose: () => undefined };
      },
      onDidStartDebugSession: on(ide.onStart),
      onDidTerminateDebugSession: on(ide.onEnd),
      startDebugging: (_folder: unknown, config: unknown) => ide.start(config),
      stopDebugging: (s: Session) => {
        ide.stopped.push(s.id);
        for (const l of [...ide.onEnd]) l(s);
        return Promise.resolve();
      },
    },
  };
});

let api: DebugApi;
let registry: DebugRegistry;
let ac: AbortController;
let ids = 0;

/** A session starts in the editor; `config` is what the editor resolved for it. */
const begin = (config: Config, parentSession?: Session): Session => {
  const configuration = typeof config === "string" ? { type: "node", request: "launch", name: config } : config;
  const s: Session = { id: `s${++ids}`, name: String(configuration["name"]), type: String(configuration["type"]), configuration, ...(parentSession ? { parentSession } : {}) };
  for (const l of [...ide.onStart]) l(s);
  return s;
};
const after = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const env = (budgetMs = 30_000): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool: "debug_launch", category: "execute", args: {}, deadlineUnixMs: Date.now() + budgetMs });
const inline = { type: "node", request: "launch", name: "Run app" };
const launch = (config: string | typeof inline, e = env()) => registry.launch(e, config, "file:///w", false, ac.signal);
const owners = (): Record<string, string> => Object.fromEntries(registry.list(env()).map((x) => [x.session.id, `${x.origin}${x.controllable ? ", mine" : ""}`]));

beforeEach(() => {
  vi.useFakeTimers();
  state.reset();
  ide.onStart.clear();
  ide.onEnd.clear();
  ide.stopped = [];
  ide.start = () => Promise.resolve(true);
  ids = 0;
  ac = new AbortController();
  api = vscodeDebug([]);
  registry = new DebugRegistry(api);
});
afterEach(() => vi.useRealTimers());

describe("a launch that takes long to start", () => {
  it("waits for a preLaunchTask that runs longer than the wait for the session", async () => {
    ide.start = async (c) => {
      await after(25_000);
      begin(c as Config);
      return true;
    };
    const done = launch("Run app");
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await done).map((s) => s.id)).toEqual(["s1"]);
    expect(owners()).toEqual({ s1: "codemcp, mine" });
  });

  it("gives a session that starts after the call's deadline to the caller, and refuses to start it twice meanwhile", async () => {
    ide.start = async (c) => {
      await after(90_000);
      begin(c as Config);
      return true;
    };
    const done = expect(launch("Run app")).rejects.toMatchObject({ code: "DeadlineExceeded", message: expect.stringContaining("debug_sessions") });
    await vi.advanceTimersByTimeAsync(28_000);
    await done;
    await expect(launch("Run app")).rejects.toMatchObject({ code: "Conflict" });
    await vi.advanceTimersByTimeAsync(62_000);
    expect(owners()).toEqual({ s1: "codemcp, mine" });
    expect(ide.stopped).toEqual([]);
  });

  it.each(["the call was cancelled", "the workspace changed"])("stops a session that starts after %s", async (why) => {
    ide.start = async (c) => {
      await after(10_000);
      begin(c as Config);
      return true;
    };
    const done = expect(launch(inline)).rejects.toMatchObject({ code: "Cancelled" });
    if (why === "the workspace changed") await registry.clear();
    else ac.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(ide.stopped).toEqual(["s1"]);
    expect(owners()).toEqual({});
  });

  it("stops the session of a launch that was reported as done long before it was announced", async () => {
    let sent: Config = "";
    ide.start = (c) => {
      sent = c as Config;
      return Promise.resolve(true);
    };
    const done = expect(launch(inline)).rejects.toMatchObject({ code: "DeadlineExceeded" });
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
    begin("Run app"); // the user's
    begin(sent);
    expect(ide.stopped).toEqual(["s2"]);
  });
});

describe("which session a launch owns", () => {
  it.each([["by name", "Run app"], ["inline", inline]] as const)("leaves a session of the user that starts first alone (%s)", async (_how, config) => {
    ide.start = async (c) => {
      begin("Mine, by hand");
      await after(5);
      const own = begin(c as Config);
      begin(c as Config, own); // a child session of the program
      return true;
    };
    const done = launch(config);
    await vi.advanceTimersByTimeAsync(5);
    expect((await done).map((s) => s.id)).toEqual(["s2"]);
    expect(owners()).toEqual({ s1: "user", s2: "codemcp, mine", s3: "user" });
  });

  it("tells an inline configuration from a session of the user with the same name", async () => {
    ide.start = (c) => {
      begin({ ...inline });
      begin(c as Config);
      return Promise.resolve(true);
    };
    expect((await launch(inline)).map((s) => s.id)).toEqual(["s2"]);
    expect(owners()).toEqual({ s1: "user", s2: "codemcp, mine" });
  });

  it("falls back to the name when a debug extension rebuilt the configuration", async () => {
    ide.start = () => {
      begin("Mine, by hand");
      begin({ type: "pwa-node", request: "launch", name: "Run app" });
      return Promise.resolve(true);
    };
    expect((await launch(inline)).map((s) => s.id)).toEqual(["s2"]);
  });

  it("recognises a configuration whose name holds a variable the editor fills in", async () => {
    ide.start = () => {
      begin("Run (other)");
      begin("Run [app] a.js");
      return Promise.resolve(true);
    };
    expect((await launch("Run [app] ${fileBasename}")).map((s) => s.id)).toEqual(["s2"]);
  });

  it("claims neither of two sessions it cannot tell apart", async () => {
    ide.start = (c) => {
      begin(c as Config);
      begin(c as Config);
      return Promise.resolve(true);
    };
    await expect(launch("Run app")).rejects.toMatchObject({ code: "Conflict", message: expect.stringContaining("debug_adopt") });
    expect(owners()).toEqual({ s1: "user", s2: "user" });
  });

  it("owns every session of a compound", async () => {
    state.settings.set("launch.compounds", [{ name: "All", configurations: ["Server", { name: "Client", folder: "w" }] }]);
    ide.start = () => {
      begin("Server");
      begin("Mine, by hand");
      begin("Client");
      return Promise.resolve(true);
    };
    expect((await launch("All")).map((s) => s.name)).toEqual(["Server", "Client"]);
    expect(owners()).toEqual({ s1: "codemcp, mine", s2: "user", s3: "codemcp, mine" });
  });
});

describe("the stopped thread", () => {
  let tracker: Tracker;
  let seq = 0;
  const stoppedThread = (): number | undefined => api.sessions()[0]?.stoppedThreadId;
  const send = (command: string, args: Record<string, unknown> = { threadId: 7 }): number => {
    tracker.onWillReceiveMessage?.({ type: "request", command, seq: ++seq, arguments: args });
    return seq;
  };
  const answer = (command: string, request_seq: number, success = true): void => tracker.onDidSendMessage?.({ type: "response", command, request_seq, success });
  const event = (name: string, body: Record<string, unknown>): void => tracker.onDidSendMessage?.({ type: "event", event: name, body });

  beforeEach(() => {
    tracker = ide.factory!.createDebugAdapterTracker(begin("Run app")) as Tracker;
    event("stopped", { reason: "entry", threadId: 7 });
    expect(stoppedThread()).toBe(7);
  });

  it.each(["continue", "next", "stepIn", "stepOut", "stepBack", "reverseContinue"])("is gone after %s although the adapter sends no continued event, until it stops again", (command) => {
    answer(command, send(command));
    expect(stoppedThread()).toBeUndefined();
    event("stopped", { reason: "step", threadId: 8 });
    expect(stoppedThread()).toBe(8);
  });

  it("is the new one when the adapter reports the stop before it answers the step", () => {
    const step = send("next");
    event("stopped", { reason: "step", threadId: 7 });
    answer("next", step);
    expect(stoppedThread()).toBe(7);
  });

  it("stays after a refused step and after requests that do not resume it", () => {
    answer("stepBack", send("stepBack"), false);
    expect(stoppedThread()).toBe(7);
    answer("stackTrace", send("stackTrace"));
    answer("continue", send("continue", { threadId: 9, singleThread: true }));
    expect(stoppedThread()).toBe(7);
  });

  it("is gone when that thread exits, not when another does", () => {
    event("thread", { reason: "exited", threadId: 9 });
    expect(stoppedThread()).toBe(7);
    event("thread", { reason: "exited", threadId: 7 });
    expect(stoppedThread()).toBeUndefined();
  });
});
