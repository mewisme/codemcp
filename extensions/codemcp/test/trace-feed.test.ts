import { describe, expect, it } from "vitest";
import { TraceFeed, asCall, matches, type FeedDeps } from "../src/ui/trace-feed.js";
import { traceCall } from "./support/trace.js";

type Req = { method: string; payload: Record<string, unknown> };

/** A scripted gateway: answers by method, records requests, and lets the test push events. */
function rig(answers: Record<string, (p: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>>) {
  const requests: Req[] = [];
  const timers: (() => void)[] = [];
  const deps: FeedDeps = {
    request: (method, payload) => { requests.push({ method, payload }); const f = answers[method]; return f ? Promise.resolve().then(() => f(payload)) : Promise.reject(new Error(`no answer for ${method}`)); },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => undefined,
    log: () => undefined,
  };
  const feed = new TraceFeed(deps);
  const flush = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  const fire = async (): Promise<void> => { const t = timers.splice(0); for (const f of t) f(); await flush(); };
  return { feed, requests, flush, fire };
}

const wire = (c = traceCall()): Record<string, unknown> => ({ ...c });
const list = (calls: unknown[] = [], extra: Record<string, unknown> = {}): Record<string, unknown> => ({ calls, total: calls.length, counts: { all: calls.length, running: 0, failed: 0, denied: 0 }, nextCursor: null, head: 5, epoch: 1, ...extra });
const batch = (after: number, upTo: number, events: unknown[], epoch = 1): Record<string, unknown> => ({ after, upTo, epoch, events });
const ev = (seq: number, type: string, call = traceCall()): Record<string, unknown> => ({ seq, type, atMs: 1, spanId: call.spanId, status: call.status, call: wire(call) });

const gateway = () => ({ "trace.subscribe": () => ({ epoch: 1, head: 5, events: [], gap: null }), "trace.list": () => list([]), "trace.health": () => ({ available: true, state: "ok" }), "trace.unsubscribe": () => ({}) });

describe("the call history feed", () => {
  it("subscribes first, then loads the list, then shows live rows without any refresh", async () => {
    const r = rig(gateway());
    r.feed.acquire();
    await r.flush();
    expect(r.requests.map((q) => q.method).slice(0, 2)).toEqual(["trace.subscribe", "trace.list"]);
    expect(r.feed.view().stream).toBe("live");
    r.feed.handle(batch(5, 7, [ev(6, "call.received", traceCall({ firstSeq: 6, lastSeq: 6, status: "received", spanId: "sp-a" })), ev(7, "call.finished", traceCall({ firstSeq: 6, lastSeq: 7, spanId: "sp-a" }))]));
    const v = r.feed.view();
    expect(v.rows.map((x) => [x.spanId, x.status])).toEqual([["sp-a", "completed"]]);
  });

  it("buffers batches that arrive before the subscribe answer and applies them in order", async () => {
    let release: (v: Record<string, unknown>) => void = () => undefined;
    const held = new Promise<Record<string, unknown>>((res) => { release = res; });
    const r = rig({ ...gateway(), "trace.subscribe": () => held });
    const feed = r.feed;
    feed.acquire();
    feed.handle(batch(5, 6, [ev(6, "call.received", traceCall({ spanId: "sp-early", firstSeq: 6, lastSeq: 6 }))]));
    expect(feed.view().rows).toEqual([]);
    release({ epoch: 1, head: 5, events: [], gap: null });
    await r.flush();
    expect(feed.view().rows.map((x) => x.spanId)).toEqual(["sp-early"]);
  });

  it("a hole in the sequence is never spliced: it resubscribes from the last cursor and takes the replay", async () => {
    const missed = ev(10, "call.received", traceCall({ spanId: "sp-late", firstSeq: 10, lastSeq: 10 }));
    const r = rig({ ...gateway(), "trace.subscribe": (p) => (p["afterSeq"] === undefined ? { epoch: 1, head: 5, events: [], gap: null } : { epoch: 1, head: 10, events: [ev(6, "call.received", traceCall({ spanId: "sp-mid", firstSeq: 6, lastSeq: 6 })), missed], gap: null }) });
    r.feed.acquire();
    await r.flush();
    r.feed.handle(batch(9, 11, [ev(11, "call.received", traceCall({ spanId: "sp-after", firstSeq: 11, lastSeq: 11 }))]));
    expect(r.feed.view().rows.find((x) => x.spanId === "sp-after")).toBeUndefined();
    await r.flush();
    const subs = r.requests.filter((q) => q.method === "trace.subscribe");
    expect(subs.length).toBe(2);
    expect(subs[1]?.payload["afterSeq"]).toBe(5);
    expect(r.feed.view().rows.map((x) => x.spanId).sort()).toEqual(["sp-late", "sp-mid"]);
    expect(r.feed.view().gap).toBeUndefined();
  });

  it("an event that was already seen does not duplicate a row", async () => {
    const r = rig(gateway());
    r.feed.acquire();
    await r.flush();
    const c = traceCall({ spanId: "sp-dup", firstSeq: 6, lastSeq: 6, status: "received" });
    r.feed.handle(batch(5, 6, [ev(6, "call.received", c)]));
    r.feed.handle(batch(5, 6, [ev(6, "call.received", c)]));
    expect(r.feed.view().rows.length).toBe(1);
  });

  it("an older event never overwrites a newer state of the same call", async () => {
    const r = rig(gateway());
    r.feed.acquire();
    await r.flush();
    r.feed.handle(batch(5, 9, [ev(8, "call.finished", traceCall({ spanId: "sp-x", firstSeq: 6, lastSeq: 8, status: "completed" })), ev(9, "approval.requested", traceCall({ spanId: "sp-x", firstSeq: 6, lastSeq: 7, status: "awaiting_approval" }))]));
    expect(r.feed.view().rows[0]?.status).toBe("completed");
  });

  it("pause freezes the drawing, counts what arrived, and resume shows it", async () => {
    const r = rig(gateway());
    r.feed.acquire();
    await r.flush();
    r.feed.pause();
    r.feed.handle(batch(5, 7, [ev(6, "call.received", traceCall({ spanId: "sp-p", firstSeq: 6, lastSeq: 6, status: "received" })), ev(7, "call.finished", traceCall({ spanId: "sp-p", firstSeq: 6, lastSeq: 7 }))]));
    expect(r.feed.view().rows).toEqual([]);
    expect(r.feed.view().newCount).toBe(1);
    r.feed.resume();
    expect(r.feed.view().rows.length).toBe(1);
    expect(r.feed.view().newCount).toBe(0);
  });

  it("reconnect resumes from the cursor; a retention or clear gap reloads the list and is reported", async () => {
    let gap: unknown = null;
    const g = { ...gateway(), "trace.list": () => list([], { epoch: 2 }), "trace.subscribe": () => ({ epoch: 2, head: 40, events: [], gap }) };
    const r = rig(g);
    const hold = r.feed.acquire();
    await r.flush();
    r.feed.handle(batch(40, 41, [ev(41, "call.received", traceCall({ spanId: "sp-k", firstSeq: 41, lastSeq: 41 }))], 2));
    r.feed.detached();
    expect(r.feed.view().stream).toBe("disconnected");
    gap = { reason: "retention", nextAvailable: 30 };
    r.feed.attached();
    await r.flush();
    const subs = r.requests.filter((q) => q.method === "trace.subscribe");
    expect(subs.at(-1)?.payload["afterSeq"]).toBe(41);
    expect(r.feed.view().gap?.reason).toBe("retention");
    expect(r.requests.filter((q) => q.method === "trace.list").length).toBeGreaterThanOrEqual(2);
    hold.dispose();
    await r.flush();
    expect(r.requests.at(-1)?.method).toBe("trace.unsubscribe");
  });

  it("the stream runs while any holder exists and stops with the last one", async () => {
    const r = rig(gateway());
    const a = r.feed.acquire();
    const b = r.feed.acquire();
    await r.flush();
    a.dispose();
    await r.flush();
    expect(r.requests.some((q) => q.method === "trace.unsubscribe")).toBe(false);
    b.dispose();
    await r.flush();
    expect(r.requests.some((q) => q.method === "trace.unsubscribe")).toBe(true);
  });

  it("selecting a call loads its detail and only a short excerpt of each stored payload", async () => {
    const call = traceCall({ spanId: "sp-sel" });
    const r = rig({
      ...gateway(),
      "trace.list": () => list([wire(call)]),
      "trace.get": () => ({ call: wire(call), events: [{ seq: 1, type: "call.received", atMs: 1, status: "received", detail: {} }], payloads: [{ kind: "input", state: "captured", bytes: 9000, originalBytes: 9000, redactions: 0 }], children: [], epoch: 1 }),
      "trace.payload": (p) => ({ text: "x".repeat(Number(p["maxBytes"])), eof: false, state: "captured", totalBytes: 9000, originalBytes: 9000, redactions: 0, nextOffset: Number(p["maxBytes"]) }),
    });
    r.feed.acquire();
    await r.flush();
    r.feed.select("sp-sel");
    await r.flush();
    const v = r.feed.view();
    expect(v.detail?.call.spanId).toBe("sp-sel");
    expect(v.excerpts.input?.text.length).toBe(4096);
    expect(v.excerpts.input?.truncated).toBe(true);
    const asked = r.requests.find((q) => q.method === "trace.payload");
    expect(asked?.payload["maxBytes"]).toBe(4096);
  });

  it("filters match the way the gateway filters, and a filter change reloads from the store", async () => {
    const failed = traceCall({ status: "failed", tool: "edit_file" });
    expect(matches(failed, "failed", "EDIT")).toBe(true);
    expect(matches(failed, "denied", "")).toBe(false);
    expect(matches(traceCall({ status: "dispatched" }), "running", "")).toBe(true);
    expect(matches(traceCall({ status: "unknown" }), "failed", "")).toBe(true);
    const r = rig(gateway());
    r.feed.acquire();
    await r.flush();
    r.feed.setFilter({ status: "denied", text: "bob" });
    await r.flush();
    const last = r.requests.filter((q) => q.method === "trace.list").at(-1);
    expect(last?.payload).toMatchObject({ status: "denied", text: "bob", scope: "workspace" });
  });

  it("an unavailable store is shown as unavailable, not as an empty history", async () => {
    const r = rig({ ...gateway(), "trace.subscribe": () => { throw new Error("the trace store is not available"); } });
    r.feed.acquire();
    await r.flush();
    expect(r.feed.view().stream).toBe("unavailable");
  });

  it("drops anything that is not a call", () => {
    expect(asCall({ firstSeq: 1 })).toBeUndefined();
    expect(asCall(null)).toBeUndefined();
    expect(asCall(wire())?.tool).toBe("read_file");
  });

  it("follows the masked execution log of the selected call while its Output tab is open, and stops when the call is deselected", async () => {
    const call = traceCall({ spanId: "sp-tail", operationId: "op-t", status: "dispatched" });
    const pages = [{ text: "line1\n", next: 6, running: true }, { text: "line2\n", next: 12, running: false }, { text: "", next: 12, running: false }];
    const reads: number[] = [];
    const timers: (() => void)[] = [];
    const answers: Record<string, (p: Record<string, unknown>) => Record<string, unknown>> = {
      ...gateway(),
      "trace.list": () => list([wire(call)]),
      "trace.get": () => ({ call: wire(call), events: [], payloads: [], children: [], epoch: 1 }),
    };
    const feed = new TraceFeed({
      request: (m, p) => Promise.resolve(answers[m]?.(p) ?? {}),
      setTimeout: (fn) => { timers.push(fn); return 1; },
      clearTimeout: () => undefined,
      log: () => undefined,
      tail: { find: (op) => Promise.resolve(op === "op-t" ? "log-1" : undefined), read: (id, offset) => { reads.push(offset); return Promise.resolve(pages.shift()); } },
    });
    const flush = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
    feed.acquire();
    await flush();
    feed.select("sp-tail");
    await flush();
    feed.setTab("output");
    await flush();
    expect(feed.view().live).toEqual({ text: "line1\n", running: true });
    for (let i = 0; i < 3; i++) { timers.splice(0).forEach((f) => f()); await flush(); }
    expect(feed.view().live).toEqual({ text: "line1\nline2\n", running: false });
    expect(reads.slice(0, 2)).toEqual([0, 6]);
    feed.select("sp-tail");
    expect(feed.view().live).toBeUndefined();
  });

  it("reads the newest 100 calls first, then older ones by cursor, one request at a time", async () => {
    const calls = (from: number, n: number) => Array.from({ length: n }, (_, i) => wire(traceCall({ spanId: `sp-${from - i}`, firstSeq: from - i, lastSeq: from - i })));
    let held: (v: Record<string, unknown>) => void = () => undefined;
    const r = rig({ ...gateway(), "trace.list": (p) => (p["cursor"] === undefined ? list(calls(300, 100), { total: 300, nextCursor: 201 }) : new Promise<Record<string, unknown>>((res) => { held = res; })) });
    r.feed.acquire();
    await r.flush();
    expect(r.requests.find((q) => q.method === "trace.list")?.payload["limit"]).toBe(100);
    expect(r.feed.view().rows).toHaveLength(100);
    expect(r.feed.view().total).toBe(300);
    // the page may ask for the next batch again and again while one is on its way: only one request goes out
    void r.feed.loadMore();
    void r.feed.loadMore();
    await r.flush();
    expect(r.requests.filter((q) => q.method === "trace.list" && q.payload["cursor"] === 201)).toHaveLength(1);
    held(list(calls(200, 100), { total: 300, nextCursor: 101 }));
    await r.flush();
    expect(r.feed.view().rows).toHaveLength(200);
    expect(r.feed.view().rows[0]?.spanId).toBe("sp-300");
  });

  /** A gateway that holds calls 1..count and answers a page the way the store does. */
  const history = (count: number) => {
    const page = (p: Record<string, unknown>) => {
      const below = Math.min(count, typeof p["cursor"] === "number" ? p["cursor"] - 1 : count);
      const n = Math.min(Number(p["limit"]), below);
      const calls = Array.from({ length: n }, (_, i) => wire(traceCall({ spanId: `sp-${below - i}`, firstSeq: below - i, lastSeq: below - i })));
      return list(calls, { total: count, nextCursor: below > n ? below - n + 1 : null });
    };
    return rig({ ...gateway(), "trace.subscribe": () => ({ epoch: 1, head: count, events: [], gap: null }), "trace.list": page });
  };

  it("pages back to the oldest call of a history longer than the window, and returns to the newest", async () => {
    const r = history(5100);
    r.feed.acquire();
    await r.flush();
    let pages = 1;
    for (; r.feed.view().hasMore && pages < 100; pages++) { await r.feed.loadMore(); }
    expect(pages).toBe(51);
    let v = r.feed.view();
    expect(v.rows.at(-1)?.spanId).toBe("sp-1");
    expect(v.rows).toHaveLength(5000);
    expect(v.rows.every((c, i) => c.firstSeq === 5000 - i)).toBe(true);
    expect(v.hasNewer).toBe(true);
    // A new call is not drawn as if it followed the older ones; a call in the window still changes.
    r.feed.handle(batch(5100, 5102, [ev(5101, "call.received", traceCall({ spanId: "sp-5101", firstSeq: 5101, lastSeq: 5101 })), ev(5102, "call.finished", traceCall({ spanId: "sp-7", firstSeq: 7, lastSeq: 5102, status: "failed" }))]));
    v = r.feed.view();
    expect(v.rows[0]?.spanId).toBe("sp-5000");
    expect(v.rows.find((c) => c.spanId === "sp-7")?.status).toBe("failed");
    await r.feed.loadNewest();
    v = r.feed.view();
    expect([v.rows[0]?.spanId, v.rows.length, v.hasNewer, v.hasMore]).toEqual(["sp-5100", 100, false, true]);
  });

  it("an older page that arrives after the list started over is dropped", async () => {
    const calls = (from: number) => [wire(traceCall({ spanId: `sp-${from}`, firstSeq: from, lastSeq: from }))];
    let held: (v: Record<string, unknown>) => void = () => undefined;
    const r = rig({ ...gateway(), "trace.list": (p) => (p["cursor"] === undefined ? list(calls(300), { nextCursor: 300 }) : new Promise<Record<string, unknown>>((res) => { held = res; })) });
    r.feed.acquire();
    await r.flush();
    const more = r.feed.loadMore();
    await r.flush();
    r.feed.setFilter({ status: "completed" });
    await r.flush();
    held(list(calls(100)));
    await more;
    expect(r.feed.view().rows.map((c) => c.spanId)).toEqual(["sp-300"]);
    expect(r.feed.view().hasMore).toBe(true);
  });

  it("a call older than what was read does not hide the calls in between", async () => {
    const r = history(300);
    r.feed.acquire();
    await r.flush();
    r.feed.handle(batch(300, 301, [ev(301, "call.finished", traceCall({ spanId: "sp-5", firstSeq: 5, lastSeq: 301 }))]));
    expect(r.feed.view().rows.at(-1)?.spanId).toBe("sp-201");
  });

  it("names the caller of a call that arrives live from a name the gateway gave the same caller earlier", async () => {
    const named = wire(traceCall({ spanId: "sp-old", firstSeq: 1, lastSeq: 1, principal: "oauth:aaaa" }));
    named["clientName"] = "ChatGPT";
    const r = rig({ ...gateway(), "trace.list": () => list([named]) });
    r.feed.acquire();
    await r.flush();
    r.feed.handle(batch(5, 6, [ev(6, "call.received", traceCall({ spanId: "sp-new", firstSeq: 6, lastSeq: 6, principal: "oauth:aaaa" }))]));
    expect(r.feed.view().rows.map((x) => [x.spanId, x.clientName])).toEqual([["sp-new", "ChatGPT"], ["sp-old", "ChatGPT"]]);
    // The pushed end of a known call has no name either: it must not take the name off the row.
    r.feed.handle(batch(6, 7, [ev(7, "call.finished", traceCall({ spanId: "sp-old", firstSeq: 1, lastSeq: 7, principal: "oauth:aaaa" }))]));
    expect(r.feed.view().rows.map((x) => x.clientName)).toEqual(["ChatGPT", "ChatGPT"]);
    r.feed.setFilter({ text: "chatgpt" });
    await r.flush();
    r.feed.handle(batch(7, 8, [ev(8, "call.received", traceCall({ spanId: "sp-found", firstSeq: 8, lastSeq: 8, principal: "oauth:aaaa" }))]));
    expect(r.feed.view().rows.map((x) => x.spanId)).toContain("sp-found");
    expect(asCall({ ...wire(), clientName: 3 })?.clientName).toBeNull();
  });

  it("an answer to the previous scope that arrives late is dropped", async () => {
    let held: (v: Record<string, unknown>) => void = () => undefined;
    let subscribes = 0;
    const r = rig({
      ...gateway(),
      "trace.subscribe": () => (++subscribes === 1 ? { epoch: 1, head: 5, events: [], gap: null } : new Promise<Record<string, unknown>>(() => undefined)),
      "trace.list": () => new Promise<Record<string, unknown>>((res) => { held = res; }),
    });
    r.feed.acquire();
    await r.flush();
    r.feed.setFilter({ scope: "all" });
    held(list([wire(traceCall({ spanId: "sp-stale" }))]));
    await r.flush();
    expect(r.feed.view().rows).toEqual([]);
  });

  it("paging while paused adds the older calls without letting new ones into the frozen list", async () => {
    const r = history(150);
    r.feed.acquire();
    await r.flush();
    r.feed.pause();
    r.feed.handle(batch(150, 151, [ev(151, "call.received", traceCall({ spanId: "sp-151", firstSeq: 151, lastSeq: 151 }))]));
    await r.feed.loadMore();
    const rows = r.feed.view().rows;
    expect([rows[0]?.spanId, rows.at(-1)?.spanId, rows.length]).toEqual(["sp-150", "sp-1", 150]);
    r.feed.resume();
    expect(r.feed.view().rows[0]?.spanId).toBe("sp-151");
  });

  it("reads the health again when events were lost, the policy changed or debug capture ends", async () => {
    const r = rig({ ...gateway(), "trace.health": () => ({ available: true, state: "ok", policy: { mode: "debug", debugExpiresMs: Date.now() + 60_000 } }) });
    const reads = (): number => r.requests.filter((q) => q.method === "trace.health").length;
    r.feed.acquire();
    await r.flush();
    expect(reads()).toBe(1);
    await r.fire(); // the debug capture runs out
    expect(reads()).toBe(2);
    for (const [after, type] of [[5, "capture.gap"], [6, "admin.policy_changed"]] as const) {
      const before = reads();
      r.feed.handle(batch(after, after + 1, [{ seq: after + 1, type, atMs: 1, spanId: "", status: null, call: null }]));
      await r.fire();
      expect(reads()).toBeGreaterThan(before);
    }
  });

  it("follows a running command only while the page is shown", async () => {
    const call = traceCall({ spanId: "sp-run", operationId: "op-run", status: "running" });
    let reads = 0;
    const timers: (() => void)[] = [];
    const answers: Record<string, Record<string, unknown>> = {
      "trace.subscribe": { epoch: 1, head: 5, events: [], gap: null }, "trace.list": list([wire(call)]), "trace.health": { available: true }, "trace.unsubscribe": {},
      "trace.get": { call: wire(call), events: [], payloads: [], children: [] },
    };
    const feed = new TraceFeed({
      request: (method) => Promise.resolve(answers[method] ?? {}),
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      clearTimeout: () => undefined,
      log: () => undefined,
      tail: { find: () => Promise.resolve("log-1"), read: () => { reads++; return Promise.resolve({ text: "x", next: reads, running: true }); } },
    });
    const flush = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
    const fire = async (): Promise<void> => { for (const f of timers.splice(0)) f(); await flush(); };
    const log = feed.acquire(false); // the live log keeps the stream, not the tail
    let page = feed.acquire();
    await flush();
    feed.select("sp-run");
    await flush();
    feed.setTab("output");
    await flush();
    await fire();
    expect(reads).toBeGreaterThan(1);
    page.dispose();
    const hidden = reads;
    await fire();
    await fire();
    expect(reads).toBe(hidden);
    page = feed.acquire();
    await flush();
    expect(reads).toBeGreaterThan(hidden);
    page.dispose();
    log.dispose();
    feed.acquire();
    await flush();
    feed.dispose();
    const disposed = reads;
    await fire();
    await fire();
    expect(reads).toBe(disposed);
  });
});
