import { describe, expect, it } from "vitest";
import { ACTIONS, isActionId, type Button } from "../src/ui/presentation/actions.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf } from "../src/ui/presentation/pages.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { knownTarget } from "../src/ui/presentation/targets.js";
import { changeWire } from "../src/ui/presentation/wire-ids.js";
import { state } from "./support/ui-state.js";
import { traceCall, traceView } from "./support/trace.js";

const SPAN = "sp-0123456789abcdef0123456789abcdef";
const explorer = (t: ReturnType<typeof traceView>, extra: Parameters<typeof state>[0] = {}): Block[] => pageOf("tools.activity", state({ trace: t, ...extra }), freshView()).blocks;
/** The details tab of the call chosen in the feed (the details no longer sit beside the list). */
const callTab = (t: ReturnType<typeof traceView>, extra: Parameters<typeof state>[0] = {}): Block[] => pageOf("tools.call", state({ trace: t, ...extra }), freshView()).blocks;
const text = (b: Block[]): string => JSON.stringify(b);
const buttons = (b: Block[]): Button[] => {
  const out: Button[] = [];
  const walk = (x: Block): void => {
    if (x.t === "buttons") out.push(...x.items);
    if (x.t === "toolbar") out.push(...(x.leadButtons ?? []), ...(x.buttons ?? []));
    if (x.t === "rows") for (const r of x.items) out.push(...(r.button ? [r.button] : []), ...(r.go ? [r.go] : []));
    if (x.t === "split") [...x.primary, ...x.detail].forEach(walk);
    if (x.t === "list") for (const i of x.items) out.push(...(i.actions ?? []), ...(i.select ? [i.select] : []));
    if (x.t === "grid") for (const r of x.rows) out.push(...(r.actions ?? []), ...(r.select ? [r.select] : []));
    if (x.t === "banner") out.push(...(x.actions ?? []));
  };
  b.forEach(walk);
  return out;
};

describe("Activity & Data explorer", () => {
  it("says what was not captured instead of showing an empty detail", () => {
    const call = traceCall({ spanId: SPAN, tool: "read_file", input: { state: "omitted_sensitive", bytes: null }, output: { state: "omitted_sensitive", bytes: null } });
    const t = traceView({ rows: [call], total: 1, selected: SPAN, tab: "output", detail: { call, events: [], payloads: [], children: [] } });
    expect(text(callTab(t))).toContain("Withheld: credential content");
    const rows = explorer(t).flatMap((b) => (b.t === "rows" ? b.items : []));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "read_file", go: { action: "ui.trace.select", target: SPAN } });
    expect(explorer(t).some((b) => b.t === "split")).toBe(false);
  });

  it("metadata-only capture is announced and the list is labelled accordingly", () => {
    const t = traceView({ health: { available: true, state: "ok", policy: { mode: "metadata_only", debugExpiresMs: null, ttlDays: 30, maxBytes: 1, maxCalls: 1, maxPayloadBytes: 1 } } });
    const s = text(explorer(t));
    expect(s).toContain("Capture is metadata only");
    expect(s).toContain("Their content is not stored in this mode");
  });

  it("an unavailable recorder is an error banner, never an empty history", () => {
    const s = text(explorer(traceView({ stream: "unavailable", health: { available: false, state: "unavailable", reason: "newer schema" } })));
    expect(s).toContain("Call history is not being recorded");
    expect(explorer(traceView({ stream: "unavailable" })).some((b) => b.t === "split")).toBe(false);
  });

  it("a gap, a degraded writer and a paused display are all visible", () => {
    const s = text(explorer(traceView({ gap: { reason: "retention" }, paused: true, newCount: 3, health: { available: true, state: "degraded", dropped: 7, lastError: "disk full" } })));
    expect(s).toContain("History gap");
    expect(s).toContain("Recording is degraded");
    expect(s).toContain("Resume (3 new)");
  });

  it("captured text is drawn as plain text: markup stays markup characters and control characters are escaped", () => {
    const call = traceCall({ spanId: SPAN });
    const evil = "<img src=x onerror=alert(1)>\u202e\u0007 done";
    const t = traceView({ rows: [call], total: 1, selected: SPAN, tab: "output", detail: { call, events: [], payloads: [{ kind: "output", state: "captured", bytes: evil.length, originalBytes: evil.length, redactions: 0 }], children: [] }, excerpts: { output: { text: evil, truncated: false, state: "captured", totalBytes: evil.length, originalBytes: evil.length, redactions: 0 } } });
    const pre = callTab(t).find((b) => b.t === "pre");
    expect(pre && pre.t === "pre" && pre.text).toContain("<img src=x onerror=alert(1)>");
    expect(pre && pre.t === "pre" && (pre.text.includes("\u0007") || pre.text.includes("\u202e"))).toBe(false);
  });

  it("a shell command says its file changes cannot be fully observed; an edit lists the recorded ones with a comparison button", () => {
    const run = traceCall({ spanId: SPAN, tool: "run_command", operationId: "op-9" });
    const detail = (c: typeof run) => ({ call: c, events: [], payloads: [], children: [] });
    const cmd = text(callTab(traceView({ rows: [run], total: 1, selected: SPAN, tab: "changes", detail: detail(run) })));
    expect(cmd).toContain("cannot observe completely");
    const edit = traceCall({ spanId: SPAN, tool: "edit_file", operationId: "op-7" });
    const st = { changes: { records: 1, trackedFiles: 1, trackedLines: 1, drafts: [], recent: [{ id: "c1", operationId: "op-7", tool: "edit_file", at: 1, evidence: "verified" as const, state: "done", caller: "alice", files: [{ root: 0, rootUri: "file:///ws", path: "src/a.ts", kind: "modify", added: 2, removed: 1, dirty: false, saved: true, verified: true, tracked: true }] }] } };
    const b = callTab(traceView({ rows: [edit], total: 1, selected: SPAN, tab: "changes", detail: detail(edit) }), st);
    expect(buttons(b).some((x) => x.action === "change.diff" && x.target === changeWire({ rootUri: "file:///ws", path: "src/a.ts" }))).toBe(true);
  });

  it("a call that started a process names it and says the call ending is not the process ending", () => {
    const call = traceCall({ spanId: SPAN, tool: "process_start", resourceId: "proc-9" });
    const t = traceView({ rows: [call], total: 1, selected: SPAN, detail: { call, events: [], payloads: [], children: [] } });
    const s = text(callTab(t));
    expect(s).toContain("proc-9");
    expect(s).toContain("has its own lifetime");
    expect(buttons(callTab(t)).some((b) => b.route === "operations")).toBe(true);
  });

  it("every control it draws is an allowlisted action with a target the page protocol accepts", () => {
    const call = traceCall({ spanId: SPAN });
    const t = traceView({ rows: [call], total: 99, hasMore: true, selected: SPAN, detail: { call, events: [], payloads: [{ kind: "input", state: "captured", bytes: 1, originalBytes: 1, redactions: 0 }], children: [traceCall({ spanId: "sp-ffffffffffffffffffffffffffffffff" })] } });
    for (const tab of ["overview", "input", "output", "changes", "timeline", "artifacts"] as const) {
      for (const b of [...buttons(explorer({ ...t, tab })), ...buttons(callTab({ ...t, tab }))]) {
        if (b.action === undefined) continue;
        expect(isActionId(b.action), b.action).toBe(true);
        const msg = decodeWebviewMessage({ type: "action", action: b.action, ...(b.target !== undefined ? { target: b.target } : {}) });
        expect(msg, `${b.action} ${b.target ?? ""}`).toBeDefined();
      }
    }
    expect(ACTIONS["trace.clear"].kind).toBe("command");
  });

  it("keeps six Call details sections and one contextual Open in editor action per artifact", () => {
    const call = traceCall({ spanId: SPAN, tool: "edit_file" });
    const t = traceView({ rows: [call], total: 1, selected: SPAN, tab: "artifacts", detail: { call, events: [], payloads: [{ kind: "input", state: "captured", bytes: 2048, originalBytes: 2048, redactions: 0 }], children: [] } });
    const detail = callTab(t);
    const tabs = detail.find((b) => b.t === "filters");
    const list = detail.find((b) => b.t === "list");
    expect(tabs?.t === "filters" ? tabs.items.map((x) => x.target) : []).toEqual(["overview", "input", "output", "changes", "timeline", "artifacts"]);
    expect(list?.t === "list" ? list.items[0]?.actions?.[0]?.action : undefined).toBe("trace.openPayload");
  });

  it("payload and diff targets are checked against what the page listed", () => {
    const call = traceCall({ spanId: SPAN });
    const st = state({ trace: traceView({ rows: [call], total: 1 }) });
    expect(knownTarget("tracePayload", "codemcp.trace.openPayload", `${SPAN}:output`, st)).toBe(true);
    expect(knownTarget("tracePayload", "codemcp.trace.openPayload", `${SPAN}:secrets`, st)).toBe(false);
    expect(knownTarget("tracePayload", "codemcp.trace.openPayload", "sp-00000000000000000000000000000000:input", st)).toBe(false);
  });

  it("the page cannot name a trace method, a path or a command: unknown shapes are dropped", () => {
    for (const raw of [{ type: "trace.clear" }, { type: "action", action: "trace.clear", payload: 1 }, { type: "action", action: "ui.trace.select", target: "../../x" }, { type: "action", action: "ui.trace.select", target: "a".repeat(81) }]) expect(decodeWebviewMessage(raw)).toBeUndefined();
    expect(decodeWebviewMessage({ type: "action", action: "ui.trace.select", target: SPAN })).toBeDefined();
  });
});
