// What a window without its gateway says, everywhere it says it: which workspace this is, why it cannot be used, and the step that helps.
import { describe, expect, it } from "vitest";
import { activityOf } from "../src/ui/presentation/activity-status.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { overview } from "../src/ui/presentation/overview-page.js";
import { workspaceSummary } from "../src/ui/presentation/selectors.js";
import { inspectSidebar, sidebarModel } from "../src/ui/presentation/sidebar.js";
import { diagnostics } from "../src/ui/presentation/system-pages.js";
import { diagnosticsText } from "../src/ui/models.js";
import { computeOverall, type Snapshot } from "../src/ui/status.js";
import { coord, snap, state } from "./support/ui-state.js";

const nobody = coord({ state: "none", role: "nobody", holderLabel: null });
const detached = coord({ state: "unknown", role: "unknown", holderLabel: null, windows: [] });
const inFolder = (over: Partial<Snapshot> = {}): Snapshot => snap({ workspaceName: "demo-project", folders: ["demo-project"], coordination: detached, ...over });
const outdated = inFolder({ link: { state: "failed", reason: "the gateway's database was written by a newer CodeMCP; update CodeMCP", code: "schema_newer" } });
const identity = (s: Snapshot) => sidebarModel(state({ snapshot: s })).view.workspace.rows[0]!;
const commands = (s: Snapshot): string[] => inspectSidebar(sidebarModel(state({ snapshot: s })))[0]!.buttons.map((b) => b.command!);
const allCommands = (s: Snapshot): string[] => inspectSidebar(sidebarModel(state({ snapshot: s })))[0]!.menu.map((b) => b.command!);

describe("the workspace row names the state it is in", () => {
  const cases: [string, Snapshot, { title: string; status: string; buttons: string[] }][] = [
    ["no folder", snap({ folders: [], coordination: nobody }), { title: "(no folder)", status: "Open a folder to use CodeMCP", buttons: ["vscode.openFolder"] }],
    ["folders not registered", inFolder({ coordination: { ...nobody, windows: [], problem: { what: "folders", reason: "too many folders" } } }), { title: "demo-project", status: "Folders not registered", buttons: ["codemcp.activateHere"] }],
    ["active, host not ready", inFolder({ coordination: coord({ problem: { what: "host", reason: "still stopping" } }) }), { title: "demo-project", status: "Active here, not ready", buttons: ["codemcp.deactivate"] }],
    ["connecting", inFolder({ link: { state: "connecting" } }), { title: "demo-project", status: "Connecting…", buttons: [] }],
    ["connection lost", inFolder({ link: { state: "reconnecting", attempt: 3, reason: "gateway connection lost" } }), { title: "demo-project", status: "Reconnecting…", buttons: [] }],
    ["gave up", inFolder({ link: { state: "failed", reason: "gave up" } }), { title: "demo-project", status: "Cannot be activated yet", buttons: ["codemcp.controlCenter.open"] }],
    ["incompatible storage", outdated, { title: "demo-project", status: "Cannot be activated yet", buttons: ["codemcp.controlCenter.open"] }],
  ];
  it.each(cases)("%s", (_name, s, want) => {
    expect(identity(s)).toMatchObject({ title: want.title, status: want.status });
    expect(commands(s)).toEqual(want.buttons);
  });

  it("offers nothing that needs the gateway while there is none", () => {
    for (const link of [outdated.link, { state: "reconnecting", attempt: 1, reason: "x" }, { state: "stopped" }] as const) {
      expect(allCommands(inFolder({ link }))).not.toContain("codemcp.activateHere");
      expect(allCommands(inFolder({ link }))).not.toContain("codemcp.pickWorkspace");
    }
  });

  it("an empty window still says who holds a blocked workspace", () => {
    expect(workspaceSummary(snap({ folders: [], coordination: coord({ state: "blocked", role: "nobody", blockedReason: "x" }) }))).toMatchObject({ actions: [{ action: "workspace.reconcile" }] });
  });

  it("writes the reason out, not only in the tooltip, and only when there is one", () => {
    expect(identity(cases[1]![1]).notice?.text).toContain("too many folders");
    expect(identity(cases[2]![1]).notice?.text).toContain("still stopping");
    expect(identity(cases[5]![1]).notice).toMatchObject({ title: "Gateway unavailable", text: "gave up", tone: "error" });
    expect(identity(cases[4]![1]).notice).toBeUndefined();
    expect(identity(snap()).notice).toBeUndefined();
  });
});

describe("a database of a newer CodeMCP says the same thing everywhere", () => {
  const st = state({ snapshot: outdated, info: undefined });
  const card = (blocks: Block[]) => blocks.find((b) => b.t === "card") as Extract<Block, { t: "card" }>;
  const actions = (c: Extract<Block, { t: "card" }>) => [c.button, ...(c.buttons ?? [])].map((b) => b?.action ?? b?.route);

  it("status bar: a stopped state that names the update, not an attempt that goes on", () => {
    expect(computeOverall(outdated)).toMatchObject({ severity: "warn", label: "update CodeMCP", detail: expect.stringMatching(/newer version of CodeMCP.*reload/s) });
    // What the workspace side does meanwhile does not hide it.
    expect(computeOverall({ ...outdated, companion: { state: "connecting" } }).label).toBe("update CodeMCP");
  });

  it("sidebar: the notice, the stopped gateway and the way to the extension and to another try", () => {
    const view = sidebarModel(st).view;
    expect(view.workspace.rows[0]!.notice).toMatchObject({ title: "Update CodeMCP", tone: "warn" });
    expect(view.workspace.rows.find((r) => r.id === "ws.gateway")).toMatchObject({ status: "Stopped", tone: "warn" });
    expect(view.announcement).toContain("Update CodeMCP");
    expect(allCommands(outdated)).toEqual(expect.arrayContaining(["codemcp.extension.open", "codemcp.restartGateway"]));
  });

  it("activity: the chip and the panel", () => {
    const a = activityOf(st);
    expect(a.trigger).toMatchObject({ status: "Update CodeMCP", tone: "warn" });
    expect(a.rows[0]).toMatchObject({ id: "gateway", value: "Stopped", route: "diagnostics", detail: expect.stringContaining("newer version") });
    expect(a.activate).toMatchObject({ action: "extension.open" });
  });

  it("Overview and Diagnostics open with it", () => {
    for (const blocks of [overview(st), diagnostics(st)]) {
      expect(blocks[0]).toMatchObject({ t: "card", tone: "warn", title: "Update CodeMCP" });
      expect(actions(card(blocks))).toEqual(expect.arrayContaining(["extension.open", "gateway.restart"]));
      expect(card(blocks).button?.action).toBe("extension.open");
    }
    expect(JSON.stringify(overview(st))).not.toContain("Cannot be activated yet");
    const facts = card(diagnostics(st)).body!.find((b) => b.t === "facts") as Extract<Block, { t: "facts" }>;
    expect(facts.items.map((i) => i.v)).toEqual(["demo-project", "Stopped retrying", "schema_newer"]);
    expect(diagnosticsText(st)).toContain("schema_newer");
  });

  it("another failure keeps its own words and restarts from Diagnostics", () => {
    const other = state({ snapshot: inFolder({ link: { state: "failed", reason: "cannot open its database", code: "storage" } }) });
    expect(computeOverall(other.snapshot)).toMatchObject({ severity: "error", label: "gateway unavailable" });
    expect(card(diagnostics(other))).toBeUndefined();
  });
});
