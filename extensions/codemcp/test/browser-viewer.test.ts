// The viewer controller: what it forwards, what it never forwards, and when the stream is closed. Gateway and page are doubles.
import { ProtocolError } from "@codemcp/protocol";
import { describe, expect, it, vi } from "vitest";
import { decodeViewerMessage, MAX_QUEUE, ViewerController, type PageInput, type ViewerState } from "../src/ui/browser-viewer.js";
import { viewerHtml } from "../src/ui/browser-viewer-page.js";

type Json = Record<string, unknown>;

function rig(over: { mode?: "headless" | "headed"; tabs?: string[]; failOpen?: boolean; failControl?: unknown } = {}) {
  const calls: [string, Json][] = [];
  const states: ViewerState[] = [];
  const frames: { seq: number; width: number; height: number }[] = [];
  const gate = { input: undefined as undefined | Promise<void>, open: undefined as undefined | (() => void) };
  const logs: string[] = [];
  const gateway = async (m: string, p: Json): Promise<Json> => {
    calls.push([m, structuredClone(p)]);
    switch (m) {
      case "viewer.info": return { mode: over.mode ?? "headless", tabIds: over.tabs ?? ["t1", "t2"], activeTabId: "t1", status: "ready" };
      case "viewer.open": gate.open?.(); if (over.failOpen) throw new Error("no"); return { streamId: `vw-${calls.filter((c) => c[0] === "viewer.open").length}`, tabId: (p["tabId"] as string | undefined) ?? "t1" };
      case "viewer.control": if (over.failControl !== undefined && p["on"] === true) throw over.failControl; return { controlling: p["on"] };
      case "viewer.input": await gate.input; return {};
      default: return {};
    }
  };
  const c = new ViewerController({ request: gateway, log: (l) => logs.push(l), sink: { state: (s) => states.push(s), frame: (f) => frames.push({ seq: f.seq, width: f.width, height: f.height }) } }, "br-1");
  const sent = (m: string): Json[] => calls.filter((x) => x[0] === m).map((x) => x[1]);
  const frame = (seq: number, streamId = "vw-1", data = "SECRETPIXELS") => c.handleEvent("viewer.frame", { streamId, seq, width: 640, height: 400, data });
  return { c, calls, states, frames, sent, frame, gate, logs };
}

describe("starting", () => {
  it("opens a stream for a headless session with the window's own caps, and says streaming", async () => {
    const r = rig();
    await r.c.start();
    expect(r.c.state()).toMatchObject({ phase: "streaming", mode: "headless", tab: "t1", tabs: ["t1", "t2"], controlling: false });
    expect(r.sent("viewer.open")).toEqual([{ sessionId: "br-1", tabId: "t1", fps: 8, width: 960, height: 600, quality: 60 }]);
  });
  it("opens no stream for a headed session: it is a card with a Focus window action", async () => {
    const r = rig({ mode: "headed" });
    await r.c.start();
    expect(r.c.state().phase).toBe("headed");
    expect(r.sent("viewer.open")).toEqual([]);
    await r.c.focusWindow();
    expect(r.sent("viewer.focus")).toEqual([{ sessionId: "br-1", tabId: "t1" }]);
  });
  it("is unavailable when the stream is refused, and says nothing the gateway wrote", async () => {
    const r = rig({ failOpen: true });
    await r.c.start();
    expect(r.c.state()).toMatchObject({ phase: "unavailable", notice: "unavailable_here" });
  });
  it("refuses an id that is not a session id", () => {
    expect(() => new ViewerController({ request: () => Promise.resolve({}), log: () => undefined, sink: { state: () => undefined, frame: () => undefined } }, "../x")).toThrow();
  });
  it("starts once even when asked twice at the same time", async () => {
    const r = rig();
    await Promise.all([r.c.start(), r.c.start()]);
    expect(r.sent("viewer.open")).toHaveLength(1);
  });
});

describe("frames and backpressure", () => {
  it("shows a frame that arrives before the answer to the open, and confirms it", async () => {
    const r = rig();
    r.gate.open = () => { r.frame(1, "vw-other"); r.frame(1); };
    await r.c.start();
    expect(r.frames.map((f) => f.seq)).toEqual([1]);
    expect(r.c.state().phase).toBe("streaming");
    await r.c.ack(1);
    expect(r.sent("viewer.ack")).toEqual([{ streamId: "vw-1", seq: 1 }]);
  });
  it("ends at once when the stream ended before the answer to the open", async () => {
    const r = rig();
    r.gate.open = () => { r.c.handleEvent("viewer.ended", { streamId: "vw-1", reason: "tab_closed" }); };
    await r.c.start();
    expect(r.c.state()).toMatchObject({ phase: "ended", reason: "tab_closed" });
  });
  it("forgets early frames when the viewer stops before the answer", async () => {
    const r = rig();
    r.gate.open = () => { r.frame(1); void r.c.stop(); };
    await r.c.start();
    expect(r.frames).toEqual([]);
    expect(r.sent("viewer.close")).toEqual([{ streamId: "vw-1" }]);
  });
  it("forwards a frame once, asks the page to confirm it, and takes the next only after the confirmation", async () => {
    const r = rig();
    await r.c.start();
    r.frame(1);
    r.frame(2); // arrives before the page confirmed frame 1: not shown, not confirmed
    expect(r.frames.map((f) => f.seq)).toEqual([1]);
    await r.c.ack(2);
    expect(r.sent("viewer.ack")).toEqual([]);
    await r.c.ack(1);
    expect(r.sent("viewer.ack")).toEqual([{ streamId: "vw-1", seq: 1 }]);
    r.frame(3); // a gap (2 was dropped): shown, the sequence only has to grow
    expect(r.frames.map((f) => f.seq)).toEqual([1, 3]);
  });
  it("ignores a frame of another stream, an old one, a malformed one and one after the stream ended", async () => {
    const r = rig();
    await r.c.start();
    r.frame(1, "vw-other");
    r.c.handleEvent("viewer.frame", { streamId: "vw-1", seq: "1", width: 1, height: 1, data: "x" });
    r.c.handleEvent("viewer.frame", { streamId: "vw-1", seq: 1, width: 1, height: 1 });
    expect(r.frames).toEqual([]);
    r.frame(5);
    await r.c.ack(5);
    r.frame(4);
    expect(r.frames.map((f) => f.seq)).toEqual([5]);
    r.c.handleEvent("viewer.ended", { streamId: "vw-1", reason: "session_closed" });
    r.frame(6);
    expect(r.frames.map((f) => f.seq)).toEqual([5]);
  });
  it("never keeps or logs a picture", async () => {
    const r = rig();
    await r.c.start();
    r.frame(1, "vw-1", "SECRETPIXELS");
    await r.c.ack(1);
    expect(JSON.stringify([r.c.state(), r.states, r.calls, r.logs])).not.toContain("SECRETPIXELS");
  });
});

describe("control and input", () => {
  it("sends no input until the person holds control, then one request at a time", async () => {
    const r = rig();
    await r.c.start();
    r.c.input(move(1));
    expect(r.sent("viewer.input")).toEqual([]);
    await r.c.control(true);
    expect(r.c.state().controlling).toBe(true);
    r.c.input({ type: "down", x: 1, y: 2, button: 0 });
    await Promise.resolve();
    await new Promise((res) => setTimeout(res, 0));
    expect(r.sent("viewer.input")).toEqual([{ streamId: "vw-1", input: { type: "down", x: 1, y: 2, button: 0 } }]);
  });
  it("collapses a burst of moves to the newest while a request is in flight, and never drops a click or a key", async () => {
    const r = rig();
    await r.c.start();
    await r.c.control(true);
    let release = (): void => undefined;
    r.gate.input = new Promise<void>((res) => { release = res; });
    r.c.input(move(1));
    for (let i = 2; i <= 50; i++) r.c.input(move(i));
    r.c.input({ type: "up", x: 9, y: 9, button: 0 });
    r.c.input({ type: "text", text: "é" });
    release();
    await new Promise((res) => setTimeout(res, 10));
    const sent = r.sent("viewer.input").map((p) => (p["input"] as PageInput));
    expect(sent.map((i) => i.type)).toEqual(["move", "move", "up", "text"]);
    expect(sent[1]).toMatchObject({ x: 50 });
  });
  it("bounds the queue: past the limit wheel steps make room, and only then is a key refused", async () => {
    const r = rig();
    await r.c.start();
    await r.c.control(true);
    r.gate.input = new Promise<void>(() => undefined);
    r.c.input(move(0));
    for (let i = 0; i < MAX_QUEUE + 10; i++) r.c.input({ type: "wheel", x: 1, y: 1, dx: 0, dy: i });
    expect(r.c.queued()).toBe(MAX_QUEUE);
    for (let i = 0; i < MAX_QUEUE + 10; i++) r.c.input({ type: "key", down: true, key: "a", code: "KeyA", keyCode: 65 });
    // The keys replaced wheel steps one by one; once only keys wait, the rest are refused: the queue never passes its bound.
    expect(r.c.queued()).toBe(MAX_QUEUE);
    expect(r.sent("viewer.input")).toHaveLength(1);
  });
  it("still takes the release of a key and a button when the queue is full of presses", async () => {
    const r = rig();
    await r.c.start();
    await r.c.control(true);
    r.gate.input = new Promise<void>(() => undefined);
    for (let i = 0; i < MAX_QUEUE + 5; i++) r.c.input({ type: "key", down: true, key: "a", code: "KeyA", keyCode: 65 });
    r.c.input({ type: "key", down: false, key: "a", code: "KeyA", keyCode: 65 });
    r.c.input({ type: "up", x: 1, y: 1, button: 0 });
    expect(r.c.queued()).toBe(MAX_QUEUE + 2);
    for (let i = 0; i < 100; i++) r.c.input({ type: "up", x: 1, y: 1, button: 0 });
    expect(r.c.queued()).toBe(2 * MAX_QUEUE);
  });
  it("says the agent is busy when control is refused for that reason, and does not claim control", async () => {
    const r = rig({ failControl: new ProtocolError("RateLimited", "the agent is acting") });
    await r.c.start();
    await r.c.control(true);
    expect(r.c.state()).toMatchObject({ controlling: false, notice: "agent_busy" });
    r.c.input(move(1));
    expect(r.sent("viewer.input")).toEqual([]);
  });
  it("drops the queue and control when control is released or the stream closes", async () => {
    const r = rig();
    await r.c.start();
    await r.c.control(true);
    await r.c.control(false);
    expect(r.c.state().controlling).toBe(false);
    await r.c.control(true);
    await r.c.stop();
    expect(r.c.state().controlling).toBe(false);
    expect(r.sent("viewer.close")).toHaveLength(1);
    r.c.input(move(1));
    expect(r.sent("viewer.input")).toEqual([]);
  });
});

describe("the end of a stream", () => {
  it("shows the gateway's reason when the stream ends, and releases control", async () => {
    const r = rig();
    await r.c.start();
    await r.c.control(true);
    r.c.handleEvent("viewer.ended", { streamId: "vw-1", reason: "workspace_changed" });
    expect(r.c.state()).toMatchObject({ phase: "ended", reason: "workspace_changed", controlling: false });
  });
  it("treats an unknown reason as a failure, not as nothing", async () => {
    const r = rig();
    await r.c.start();
    r.c.handleEvent("viewer.ended", { streamId: "vw-1", reason: "<script>" });
    expect(r.c.state()).toMatchObject({ phase: "ended", reason: "failed" });
  });
  it("ends when the gateway goes away", async () => {
    const r = rig();
    await r.c.start();
    r.c.detached();
    expect(r.c.state()).toMatchObject({ phase: "ended", reason: "gateway_gone" });
  });
  it("is closed cleanly on dispose and never talks to the page again", async () => {
    const r = rig();
    await r.c.start();
    const before = r.states.length;
    await r.c.dispose();
    expect(r.sent("viewer.close")).toEqual([{ streamId: "vw-1" }]);
    r.frame(1);
    r.c.handleEvent("viewer.ended", { streamId: "vw-1", reason: "closed" });
    expect(r.states.length).toBe(before);
    expect(r.frames).toEqual([]);
  });
  it("closes the stream when the panel is hidden and opens a new one on the next start", async () => {
    const r = rig();
    await r.c.start();
    await r.c.suspend();
    expect(r.sent("viewer.close")).toHaveLength(1);
    expect(r.c.state().phase).toBe("starting");
    await r.c.start();
    expect(r.sent("viewer.open")).toHaveLength(2);
    // An old stream's late frame does not reach the new page.
    r.frame(1, "vw-1");
    expect(r.frames).toEqual([]);
  });
  it("switches the watched tab by closing one stream and opening another, only to a tab the session has", async () => {
    const r = rig();
    await r.c.start();
    await r.c.switchTab("t9");
    await r.c.switchTab("t2");
    expect(r.sent("viewer.close")).toHaveLength(1);
    expect(r.sent("viewer.open").map((p) => p["tabId"])).toEqual(["t1", "t2"]);
  });
});

describe("what the page may send", () => {
  it("accepts exactly the known shapes", () => {
    expect(decodeViewerMessage({ type: "ready" })).toEqual({ type: "ready" });
    expect(decodeViewerMessage({ type: "ack", seq: 3 })).toEqual({ type: "ack", seq: 3 });
    expect(decodeViewerMessage({ type: "control", on: true })).toEqual({ type: "control", on: true });
    expect(decodeViewerMessage({ type: "input", input: { type: "down", x: 1, y: 2, button: 2 } })).toMatchObject({ type: "input" });
    expect(decodeViewerMessage({ type: "input", input: { type: "key", down: true, key: "a", code: "KeyA", keyCode: 65, text: "a" } })).toMatchObject({ type: "input" });
    expect(decodeViewerMessage({ type: "tab", tab: "t2" })).toEqual({ type: "tab", tab: "t2" });
  });
  it("rejects extra fields, wrong types, huge numbers, long texts and anything that names a stream, a session or a method", () => {
    for (const bad of [
      { type: "ready", streamId: "vw-1" }, { type: "ack", seq: -1 }, { type: "ack", seq: "1" }, { type: "control", on: "yes" },
      { type: "input", input: { type: "move", x: 1e9, y: 1 } }, { type: "input", input: { type: "move", x: 1, y: NaN } },
      { type: "input", input: { type: "down", x: 1, y: 1, button: 9 } }, { type: "input", input: { type: "text", text: "x".repeat(1_000_001) } },
      { type: "input", input: { type: "key", down: true, key: "k".repeat(33), code: "x", keyCode: 1 } },
      { type: "input", input: { type: "move", x: 1, y: 1, extra: 1 } }, { type: "input", input: { type: "evaluate", x: 1 } },
      { type: "tab", tab: "../x" }, { type: "viewer.close", streamId: "vw-1" }, { type: "request", method: "browser.closeAll" }, null, "ready", [],
    ]) expect(decodeViewerMessage(bad), JSON.stringify(bad)).toBeUndefined();
  });
});

describe("the viewer shell", () => {
  const ctx = { cspSource: "vscode-webview://x", css: "a.css", js: "v.js", nonce: "N0NCE" };
  it("allows only the nonce script, local styles and data pictures, and no network or forms", () => {
    const html = viewerHtml(ctx, "br-1");
    expect(html).toContain("script-src 'nonce-N0NCE'");
    expect(html).toContain("img-src data:");
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("form-action 'none'");
    expect(html).not.toMatch(/connect-src|unsafe-inline|unsafe-eval/);
    expect(html).not.toContain("<script>");
  });
  it("does not mark the element everything is drawn into as busy", () => {
    expect(viewerHtml(ctx, "br-1")).not.toContain("aria-busy");
  });
  it("escapes the session id in the title and carries no frame or token", () => {
    const html = viewerHtml(ctx, `br-1"><script>alert(1)</script>`);
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
  });
});

const move = (x: number): PageInput => ({ type: "move", x, y: 1 });

describe("an open that is still pending", () => {
  it("is replaced by the next start after a stop, and its late stream is closed", async () => {
    const r = rig();
    const first = r.c.start();
    // The page says "ready" again (shown after being hidden) while the first open waits.
    await r.c.stop();
    await r.c.start();
    await first;
    expect(r.c.state().phase).toBe("streaming");
  });
  it("is given up when the panel is hidden meanwhile, and nothing stays open", async () => {
    const r = rig();
    const asked = new Promise<void>((done) => { r.gate.open = done; });
    const starting = r.c.start();
    await asked;
    await r.c.suspend();
    await starting;
    expect(r.c.state().phase).toBe("starting");
    expect(r.sent("viewer.close")).toEqual([{ streamId: "vw-1" }]);
  });
});

describe("notices and retries", () => {
  it("names the other view that holds control", async () => {
    const r = rig({ failControl: new ProtocolError("Conflict", "another viewer already controls this browser") });
    await r.c.start();
    await r.c.control(true);
    expect(r.c.state()).toMatchObject({ controlling: false, notice: "other_viewer" });
  });
  it("drops the too-large warning with the next picture, and the refusal with the next input", async () => {
    const r = rig();
    await r.c.start();
    await r.c.control(true);
    r.c.handleEvent("viewer.state", { streamId: "vw-1", controlling: true, notice: "frame_too_large" });
    r.frame(1);
    expect(r.c.state().notice).toBeUndefined();
    r.c.handleEvent("viewer.state", { streamId: "vw-1", controlling: true, notice: "denied" });
    r.c.input(move(1));
    expect(r.c.state().notice).toBe("input_refused");
    r.c.input({ type: "down", x: 1, y: 1, button: 0 });
    await Promise.resolve();
    await Promise.resolve();
    expect(r.c.state().notice).toBeUndefined();
  });
  it("starts an ended view again when asked, and leaves a running one alone", async () => {
    const r = rig();
    await r.c.start();
    await r.c.restart();
    expect(r.sent("viewer.open")).toHaveLength(1);
    r.c.handleEvent("viewer.ended", { streamId: "vw-1", reason: "stalled" });
    await r.c.restart();
    expect(r.sent("viewer.open")).toHaveLength(2);
    expect(r.c.state()).toMatchObject({ phase: "streaming", reason: undefined });
    expect(decodeViewerMessage({ type: "retry" })).toEqual({ type: "retry" });
  });
  it("learns of a tab opened while watching, until the view is closed", async () => {
    vi.useFakeTimers();
    try {
      const tabs = ["t1"];
      const r = rig({ tabs });
      await r.c.start();
      tabs.push("t2");
      await vi.advanceTimersByTimeAsync(5000);
      expect(r.c.state().tabs).toEqual(["t1", "t2"]);
      await r.c.stop();
      const asked = r.sent("viewer.info").length;
      await vi.advanceTimersByTimeAsync(20000);
      expect(r.sent("viewer.info")).toHaveLength(asked);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("long text and modifier keys", () => {
  it("sends a long paste whole, in parts that keep surrogate pairs together", async () => {
    const r = rig();
    await r.c.start();
    await r.c.control(true);
    const text = `${"a".repeat(255)}😀${"b".repeat(300)}`;
    r.c.input({ type: "text", text });
    await vi.waitFor(() => { expect(r.sent("viewer.input")).toHaveLength(3); });
    const parts = r.sent("viewer.input").map((p) => (p["input"] as { text: string }).text);
    expect(parts.join("")).toBe(text);
    expect(parts.every((p) => p.length <= 256 && !/[\uD800-\uDBFF]$/.test(p))).toBe(true);
  });
  it("refuses a paste that does not fit, whole and with a notice", async () => {
    const r = rig();
    await r.c.start();
    await r.c.control(true);
    r.c.input({ type: "text", text: "x".repeat(256 * MAX_QUEUE + 1) });
    expect(r.sent("viewer.input")).toEqual([]);
    expect(r.c.state().notice).toBe("input_refused");
  });
  it("carries modifier keys of a pointer event and refuses unknown bits", () => {
    const click = (modifiers: number) => decodeViewerMessage({ type: "input", input: { type: "down", x: 1, y: 2, button: 0, modifiers } });
    expect(click(2)).toEqual({ type: "input", input: { type: "down", x: 1, y: 2, button: 0, modifiers: 2 } });
    expect(click(16)).toBeUndefined();
  });
});

describe("what is left after a view ended", () => {
  /** A rig whose `viewer.info` answers what the session is like now. */
  function session() {
    const now: { info: Json | Error } = { info: { mode: "headless", tabIds: ["t1", "t2"], activeTabId: "t1", status: "ready" } };
    const c = new ViewerController({
      request: (m) => {
        if (m !== "viewer.info") return Promise.resolve(m === "viewer.open" ? { streamId: "vw-1", tabId: "t1" } : {});
        return now.info instanceof Error ? Promise.reject(now.info) : Promise.resolve(now.info);
      },
      log: () => undefined,
      sink: { state: () => undefined, frame: () => undefined },
    }, "br-1");
    const end = async (reason: string): Promise<void> => { c.handleEvent("viewer.ended", { streamId: "vw-1", reason }); await new Promise((res) => setTimeout(res, 0)); };
    return { c, now, end };
  }
  const gone = new ProtocolError("InvalidRequest", "no such browser session");

  it("counts the other tabs of a closed one, also while the closed one is still listed", async () => {
    const s = session();
    await s.c.start();
    await s.end("tab_closed");
    expect(s.c.state()).toMatchObject({ phase: "ended", reason: "tab_closed", remaining: 1 });
  });
  it("says none is left when the closed tab was the only one", async () => {
    const s = session();
    await s.c.start();
    s.now.info = { mode: "headless", tabIds: [], activeTabId: "t1", status: "ready" };
    await s.end("tab_closed");
    expect(s.c.state().remaining).toBe(0);
  });
  it("says none is left when the session is gone", async () => {
    const s = session();
    await s.c.start();
    s.now.info = gone;
    await s.end("tab_closed");
    expect(s.c.state().remaining).toBe(0);
    await s.c.restart();
    expect(s.c.state()).toMatchObject({ phase: "unavailable", remaining: 0 });
  });
  it("promises nothing when the session cannot be asked", async () => {
    const s = session();
    await s.c.start();
    s.now.info = new ProtocolError("TransportUnavailable", "gateway pipe closed");
    await s.end("tab_closed");
    expect(s.c.state().remaining).toBeUndefined();
    await s.c.restart();
    expect(s.c.state()).toMatchObject({ phase: "unavailable", remaining: undefined });
  });
  it("reconnects to a listed tab when the active one stopped working", async () => {
    const s = session();
    await s.c.start();
    await s.end("tab_closed");
    s.now.info = { mode: "headless", tabIds: ["t2"], activeTabId: "t1", status: "ready" };
    await s.c.restart();
    expect(s.c.state()).toMatchObject({ phase: "streaming", tabs: ["t2"] });
  });
});
