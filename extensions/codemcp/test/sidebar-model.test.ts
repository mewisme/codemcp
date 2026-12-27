// The sidebar model and the only two messages its page can send: what each row offers and when, and that nothing but a key of
// the model posted last ever runs a command.
import { describe, expect, it } from "vitest";
import { inspectSidebar, resolveSidebarAction, sidebarModel } from "../src/ui/presentation/sidebar.js";
import { decodeSidebarMessage } from "../src/ui/presentation/sidebar-protocol.js";
import type { UiState } from "../src/ui/models.js";
import { status } from "./support/subagent.js";
import { coord, snap, state } from "./support/ui-state.js";

const rows = (st: UiState) => inspectSidebar(sidebarModel(st));
const row = (st: UiState, id: string) => rows(st).find((r) => r.id === id)!;
const menu = (st: UiState, id: string): string[] => row(st, id).menu.map((a) => a.command.replace("codemcp.", "")).filter((c) => c !== "controlCenter.open").sort();
const headerCommands = (st: UiState): string[] => {
  const m = sidebarModel(st);
  return [m.view.header.open, ...m.view.header.menu].map((a) => m.commands.get(a.key)!.command.replace("codemcp.", ""));
};

describe("sidebar availability rules", () => {
  it("offers activate or deactivate by who holds the workspace, and reconcile only when blocked", () => {
    const holder = state();
    const other = state({ snapshot: snap({ coordination: coord({ role: "other" }) }) });
    const blocked = state({ snapshot: snap({ coordination: coord({ state: "blocked", role: "nobody", blockedReason: "x" }) }) });
    expect(menu(holder, "ws.workspace")).toEqual(["deactivate", "pickWorkspace"]);
    expect(menu(other, "ws.workspace")).toEqual(["activateHere", "pickWorkspace"]);
    expect(menu(blocked, "ws.workspace")).toEqual(["activateHere", "pickWorkspace", "reconcile"]);
    expect(row(blocked, "ws.workspace").buttons[0]!.command).toBe("codemcp.reconcile");
    expect(headerCommands(holder)).toContain("operations.stopEligibleAndDeactivate");
    expect(headerCommands(other)).not.toContain("operations.stopEligibleAndDeactivate");
    for (const c of ["controlCenter.open", "views.refresh", "operations.show", "permissions.setMode", "pickWorkspace", "diagnostics.copy", "settings.open", "about.show"]) expect(headerCommands(other), c).toContain(c);
  });

  it("offers the local HTTP entry that fits the setting, and copying only while it is on", () => {
    const on = state({ snapshot: snap({ localHttp: { enabled: true, actual: { enabled: true, url: "u", error: null } } }) });
    expect(menu(state(), "ws.gateway")).toEqual(["localHttp.enable", "restartGateway"]);
    expect(menu(on, "ws.gateway")).toEqual(["localHttp.disable", "mcp.copyConnection", "restartGateway"]);
  });

  it("shows subagents and the browser as one row each, with no way to start a run", () => {
    expect(row(state({ subagent: status({ running: 0 }) }), "ws.subagent")).toMatchObject({ label: "Subagent", description: "Ready", command: { args: ["subagent"] } });
    expect(row(state({ subagent: status({ running: 2 }) }), "ws.subagent").description).toBe("2 running");
    expect(row(state(), "ws.subagent").description).toBe("Checking…");
    expect(menu(state(), "ws.subagent")).toEqual([]);
    expect(menu(state(), "browser")).toEqual(["browser.closeAll", "browser.test"]);
  });

  it("says each thing once: the button stands for the state it already names", () => {
    const identity = (st: UiState) => sidebarModel(st).view.workspace.rows[0]!;
    const inactive = state({ snapshot: snap({ coordination: coord({ state: "none", role: "nobody", holderLabel: null }) }) });
    expect(identity(inactive)).toMatchObject({ quiet: true, buttons: [{ label: "Activate here", show: "block" }] });
    // Switching away names the window that holds the workspace.
    const other = state({ snapshot: snap({ coordination: coord({ role: "other", holderLabel: "api-server" }) }) });
    expect(identity(other).status).toBe("Active in api-server");
    expect(identity(other).quiet).toBeUndefined();
  });

  it("clicking a row only navigates", () => {
    for (const r of rows(state())) expect(r.command.command, r.id).toBe("codemcp.controlCenter.open");
  });
});

describe("sidebar messages", () => {
  const model = sidebarModel(state());
  const off = model.view.workspace.rows[0]!.menu.find((a) => a.icon === "circle-slash")!;

  it("runs the command behind a key of the posted model", () => {
    expect(resolveSidebarAction(model, { type: "action", key: off.key })).toEqual({ command: "codemcp.deactivate", args: [] });
  });

  it("rejects an unknown key, a key the next model withdrew, and anything that is not exactly the message", () => {
    expect(resolveSidebarAction(model, { type: "action", key: "header/nope" })).toBeUndefined();
    expect(resolveSidebarAction(sidebarModel(state({ snapshot: snap({ coordination: coord({ role: "other" }) }) })), { type: "action", key: off.key })).toBeUndefined();
    expect(resolveSidebarAction(undefined, { type: "action", key: off.key })).toBeUndefined();
    for (const raw of [null, "action", [], { type: "action" }, { type: "action", key: 1 }, { type: "action", key: off.key, command: "codemcp.restartGateway" }, { type: "ready", key: "x" }]) expect(decodeSidebarMessage(raw), JSON.stringify(raw)).toBeUndefined();
    expect(decodeSidebarMessage({ type: "ready" })).toEqual({ type: "ready" });
  });
});
