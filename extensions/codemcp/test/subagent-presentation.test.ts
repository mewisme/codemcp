// The Subagent page: three sections built from independent answers of the gateway, honest about what it does not know, and with
// nothing that starts a run or changes settings the gateway could not read.
import { describe, expect, it } from "vitest";
import { ACTIONS, type Button } from "../src/ui/presentation/actions.js";
import type { Block, Row } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, topicsFor, type ViewState } from "../src/ui/presentation/pages.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { PresentationStore, type StoreDeps } from "../src/ui/presentation/store.js";
import { MAX_SHOWN_RESULT, clip, isSubagentTab } from "../src/ui/presentation/subagent-page.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import type { UiState } from "../src/ui/models.js";
import { parseEndpoints } from "../src/ui/model-api.js";
import { parseRun, parseRunDetail, parseRuns, parseSubagentStatus, used } from "../src/ui/subagent.js";
import { ENDPOINTS, NO_ENDPOINTS } from "./support/model-api.js";
import { DETAIL, RUN, RUN_ID_A, RUN_ID_B, STATUS, detail, run, status } from "./support/subagent.js";
import { NOW, snap, state } from "./support/ui-state.js";

const page = (st: UiState, v: Partial<ViewState> = {}) => pageOf("subagent", st, { ...freshView(), ...v });
const text = (st: UiState, v: Partial<ViewState> = {}): string => JSON.stringify(page(st, v));
const runs = (...rows: ReturnType<typeof run>[]) => ({ runs: rows, dropped: 0 });
const endpoints = parseEndpoints(ENDPOINTS)!;
const split = (blocks: Block[]) => blocks.find((b): b is Extract<Block, { t: "split" }> => b.t === "split")!;
const rowsOf = (blocks: Block[]): Row[] => split(blocks).primary.flatMap((b) => (b.t === "rows" ? b.items : []));
/** Every button-shaped object of a page, wherever a block keeps it. */
function buttons(x: unknown): Button[] {
  if (Array.isArray(x)) return x.flatMap(buttons);
  if (typeof x !== "object" || x === null) return [];
  return [...(typeof (x as Button).action === "string" ? [x as Button] : []), ...Object.values(x).flatMap(buttons)];
}
const changes = (st: UiState, v: Partial<ViewState>): Button[] => buttons(page(st, v).blocks).filter((b) => /^(models|subagent)\./.test(b.action!) || b.action === "ui.editor.routing");

describe("the Subagent page", () => {
  it("has the three sections, exactly one of them current, and draws each from its own facts", () => {
    const st = state({ subagent: status(), subagentRuns: runs(run()), endpoints });
    for (const [tab, says] of [["runs", "Review the parser"], ["models", "OpenAI"], ["routing", "Limits of every run"]] as const) {
      const p = page(st, { subagentTab: tab });
      const tabs = p.blocks[0]!;
      expect(tabs.t === "filters" && tabs.items.map((i) => [i.label, i.active])).toEqual([["Runs", tab === "runs"], ["Models & Providers", tab === "models"], ["Routing & Limits", tab === "routing"]]);
      expect(JSON.stringify(p.blocks.slice(1)), tab).toContain(says);
    }
  });

  it("says each readiness with its one next step", () => {
    const cases = [
      ["ready", "Ready", undefined], ["off", "Off", "subagent.enable"], ["no_endpoint", "No model endpoint", "models.endpoint.add"],
      ["no_credential", "No API key", "ui.subagent.tab"], ["no_route", "No usable model", "ui.subagent.tab"],
    ] as const;
    for (const [readiness, label, action] of cases) {
      const p = page(state({ subagent: status({ readiness }), subagentRuns: runs() }));
      expect(p.head?.status?.label, readiness).toBe(label);
      const card = p.blocks.find((b) => b.t === "card");
      expect(card?.t === "card" ? card.button?.action : undefined, readiness).toBe(action);
    }
    expect(page(state()).head?.status?.label).toBe("Checking…");
    expect(page(state({ subagentError: "no answer" })).head?.status?.label).toBe("Unavailable");
    expect(page(state({ snapshot: snap({ link: { state: "stopped" } }), subagent: status() })).head?.status?.tone).toBe("neutral");
  });

  it("adds a model endpoint first when there is none, also while subagents are off", () => {
    const card = page(state({ subagent: status({ readiness: "off" }), subagentRuns: runs(), endpoints: parseEndpoints(NO_ENDPOINTS)! })).blocks.find((b) => b.t === "card");
    expect(card?.t === "card" && card.button?.action).toBe("models.endpoint.add");
  });

  it("offers nothing that starts a run or handles its task text", () => {
    const offered = buttons(page(state({ subagent: status(), subagentRuns: runs(run()), subagentRun: detail() }), { selectedRun: RUN_ID_A })).map((b) => b.action);
    expect(offered).toContain("subagent.cancel");
    expect(Object.keys(ACTIONS).filter((a) => a.startsWith("subagent.")).sort()).toEqual(["subagent.addPathDeny", "subagent.cancel", "subagent.disable", "subagent.enable", "subagent.removePathDeny", "subagent.setBudget", "subagent.setMaxRunning", "subagent.setScopeCeiling"]);
    const empty = page(state({ subagent: status({ running: 0 }), subagentRuns: runs() })).blocks.find((b) => b.t === "rows");
    expect(empty?.t === "rows" && empty.empty?.title).toBeTruthy();
    expect(buttons(empty)).toEqual([]);
  });

  it("asks for a run only while one is open, and for the endpoints only where they are shown", () => {
    expect(topicsFor("subagent")).toEqual(["subagent", "subagentRuns", "approvals"]);
    expect(topicsFor("subagent", { ...freshView(), selectedRun: RUN_ID_A })).toContain("subagentRun");
    expect(topicsFor("subagent", { ...freshView(), subagentTab: "models" })).toEqual(["subagent", "endpoints"]);
  });
});

describe("settings the gateway could not read", () => {
  it("shows the fault of the limits and switches every change off", () => {
    const st = state({ subagent: status({ fault: "malformed", readiness: "fault" }), endpoints });
    expect(page(st).head?.status?.tone).toBe("error");
    const limits = changes(st, { subagentTab: "routing" }).filter((b) => b.action!.startsWith("subagent."));
    expect(limits.length).toBeGreaterThan(4);
    for (const b of limits) expect(b.disabledReason, b.action).toBeTruthy();
    // Only the limits are unreadable: the model routing still can be changed.
    expect(changes(st, { subagentTab: "routing" }).filter((b) => b.action === "ui.editor.routing").every((b) => b.disabledReason === undefined)).toBe(true);
  });

  it("shows the fault of the endpoints, never as an empty list to fill again", () => {
    const st = state({ subagent: status(), endpoints: parseEndpoints({ ...NO_ENDPOINTS, fault: "newer" })! });
    for (const tab of ["models", "routing"] as const) {
      const own = changes(st, { subagentTab: tab }).filter((b) => !b.action!.startsWith("subagent."));
      expect(page(st, { subagentTab: tab }).blocks.some((b) => b.t === "banner" && b.tone === "error"), tab).toBe(true);
      expect(own.length, tab).toBeGreaterThan(0);
      for (const b of own) expect(b.disabledReason, `${tab} ${b.action}`).toBeTruthy();
    }
  });

  it("treats a fault code of a newer gateway as a fault", () => {
    expect(parseEndpoints({ ...NO_ENDPOINTS, fault: "from_the_future" })!.fault).toBe("other");
    expect(parseSubagentStatus({ ...STATUS, fault: "from_the_future" })!.fault).toBe("other");
  });
});

describe("runs", () => {
  it("filters by what the owner looks for and keeps the open run while its row is hidden", () => {
    const st = state({ subagent: status(), subagentRuns: runs(run(), run({ runId: RUN_ID_B, title: "Done one", state: "completed", finishedAtMs: 9_950_000 })) });
    const shown = (v: Partial<ViewState>) => rowsOf(page(st, v).blocks).map((r) => r.id);
    expect(shown({})).toEqual([RUN_ID_A, RUN_ID_B]);
    expect(shown({ runFilter: "completed" })).toEqual([RUN_ID_B]);
    expect(shown({ runFilter: "problems" })).toEqual([]);
    expect(shown({ runQuery: "PARSER" })).toEqual([RUN_ID_A]);
    expect(split(page(st, { runFilter: "completed", selectedRun: RUN_ID_A }).blocks).detailKey).toBe(RUN_ID_A);
  });

  it("opens a run, goes back to the list, and refuses an id it was not given", () => {
    const st = state({ subagentRuns: runs(run()) });
    const open = applyUi("subagent-run", RUN_ID_A, st, freshView())!;
    expect(open.selectedRun).toBe(RUN_ID_A);
    expect(split(page(st, open).blocks).back).toMatchObject({ action: "ui.subagent.run", target: "list" });
    expect(applyUi("subagent-run", "list", st, open)!.selectedRun).toBeUndefined();
    for (const id of [RUN_ID_B, "magent-0001", "agent-1", `${RUN_ID_A}0`, RUN_ID_A.toUpperCase(), undefined]) {
      expect(applyUi("subagent-run", id, st, freshView()), String(id)).toBeUndefined();
      if (id !== undefined) expect(knownTarget("subagentRun", "codemcp.subagent.cancel", id, st), id).toBe(false);
    }
    expect(knownTarget("subagentRun", "codemcp.subagent.cancel", RUN_ID_A, st)).toBe(true);
    expect(decodeWebviewMessage({ type: "action", action: "subagent.cancel" })).toBeUndefined();
    expect(isSubagentTab("agents")).toBe(false);
  });

  it("says a remembered run is gone when the gateway no longer lists it", () => {
    expect(text(state({ subagent: status(), subagentRuns: runs() }), { selectedRun: RUN_ID_B })).toContain("no longer known");
  });

  it("never lets an unknown outcome look like success or offer a cancel", () => {
    const over = { state: "unknown", reason: "tool_fate_unknown", finishedAtMs: 9_950_000 };
    const st = state({ subagent: status(), subagentRuns: runs(run(over)), subagentRun: detail(over) });
    const p = page(st, { selectedRun: RUN_ID_A });
    expect(rowsOf(p.blocks)[0]!.status).toMatchObject({ label: "Outcome unknown", tone: "error" });
    expect(JSON.stringify(split(p.blocks).detail)).toContain("could not be verified");
    expect(buttons(p.blocks).some((b) => b.action === "subagent.cancel")).toBe(false);
    expect(rowsOf(page(st, { runFilter: "completed" }).blocks)).toEqual([]);
    expect(rowsOf(page(st, { runFilter: "problems" }).blocks)).toHaveLength(1);
  });

  it("labels a result as the model's own words and shows markup as text", () => {
    const over = { state: "completed", finishedAtMs: 9_950_000, result: { text: "<img src=x onerror=alert(1)>\u202e", truncated: true } };
    const blocks = split(page(state({ subagentRuns: runs(run(over)), subagentRun: detail(over) }), { selectedRun: RUN_ID_A }).blocks).detail;
    expect(blocks.some((b) => b.t === "heading" && b.text.includes("reported by the model"))).toBe(true);
    const pre = blocks.find((b) => b.t === "pre");
    expect(pre?.t === "pre" && pre.text).toContain("<img src=x");
    expect(JSON.stringify(blocks)).not.toContain("\u202e");
    expect(JSON.stringify(blocks)).toContain("not shown in full");
  });

  it("links the approval a run waits for, and nothing for a run that waits for none", () => {
    const pending = [{ tool: "run_command", principal: "alice", sinceUnixMs: NOW, runId: RUN_ID_A }];
    const detailOf = (id: string) => split(page(state({ subagentRuns: runs(run(), run({ runId: RUN_ID_B })), approvals: { pending, history: [] } }), { selectedRun: id }).blocks).detail;
    expect(buttons(detailOf(RUN_ID_A)).find((b) => b.action === "ui.operation.tab")).toMatchObject({ target: "approvals" });
    expect(buttons(detailOf(RUN_ID_B)).some((b) => b.action === "ui.operation.tab")).toBe(false);
  });

  it("does not show the details of another run while the chosen one loads", () => {
    const st = state({ subagentRuns: runs(run(), run({ runId: RUN_ID_B })), subagentRun: detail({ runId: RUN_ID_B, state: "completed", result: { text: "OTHER RESULT", truncated: false } }) });
    expect(text(st, { selectedRun: RUN_ID_A })).not.toContain("OTHER RESULT");
  });

  it("counts cached tokens against the token budget like the gateway", () => {
    expect(used(run(), "maxTokens", NOW)).toBe(13_000);
    expect(used(run({ startedAtMs: null }), "maxWallSeconds", NOW)).toBe(0);
  });

  it("cuts a long text without splitting a character", () => {
    const cut = clip(`${"a".repeat(MAX_SHOWN_RESULT - 1)}😀`, MAX_SHOWN_RESULT);
    expect(cut).toEqual({ text: "a".repeat(MAX_SHOWN_RESULT - 1), cut: true });
  });
});

describe("answers of the gateway", () => {
  it("drops and counts a run it cannot read instead of guessing", () => {
    const list = parseRuns({ runs: [RUN, { ...RUN, runId: "magent-0001" }, { ...RUN, state: "winning" }, null] })!;
    expect(list.runs.map((r) => r.runId)).toEqual([RUN_ID_A]);
    expect(list.dropped).toBe(3);
    expect(parseRuns({})).toBeUndefined();
    expect(parseRun({ ...RUN, scopes: ["control"] })).toBeUndefined();
    expect(parseRunDetail({ ...DETAIL, result: "text" })).toBeUndefined();
    expect(text(state({ subagentRuns: list }))).toContain("3");
  });

  it("keeps the other parts when one topic fails", async () => {
    const deps = (broken: string): StoreDeps => ({
      snapshot: () => snap(), host: async () => ({}), identity: () => "w1", approvals: () => ({ pending: [], history: [] }),
      gateway: async (m) => { if (m === broken) throw new Error("busy"); return m === "subagent.status" ? STATUS : m === "subagent.runs" ? { runs: [RUN] } : m === "subagent.run" ? DETAIL : ENDPOINTS; },
      features: () => ({ remoteName: undefined, appName: "x", uiKind: "desktop", trusted: true }), now: () => NOW, setTimeout: () => 0, clearTimeout: () => undefined, log: () => undefined,
    });
    const topics = ["subagent", "subagentRuns", "subagentRun", "endpoints"] as const;
    for (const [i, broken] of ["subagent.status", "subagent.runs", "subagent.run", "model.endpoint.list"].entries()) {
      const store = new PresentationStore(deps(broken));
      store.noteSnapshot();
      store.setRunSelected(RUN_ID_A);
      await store.fetch([...topics]);
      const st = store.state();
      for (const [j, topic] of topics.entries()) {
        expect(st[topic] === undefined, `${broken}: ${topic}`).toBe(i === j);
        expect(st[`${topic}Error`] !== undefined, `${broken}: ${topic}Error`).toBe(i === j);
      }
    }
  });
});
