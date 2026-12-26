// The sidebar model and the only two messages its page can send: what each row offers and when, and that nothing but a key of
// the model posted last ever runs a command.
import { describe, expect, it } from "vitest";
import { inspectSection, MAX_TASK_ROWS, resolveSidebarAction, sidebarModel, type SidebarSection } from "../src/ui/presentation/sidebar.js";
import { decodeSidebarMessage } from "../src/ui/presentation/sidebar-protocol.js";
import type { UiState } from "../src/ui/models.js";
import { NOW, coord, provider, snap, state, task } from "./support/ui-state.js";

const rows = (st: UiState, section: SidebarSection) => inspectSection(sidebarModel(st), section);
const row = (st: UiState, section: SidebarSection, id: string) => rows(st, section).find((r) => r.id === id)!;
const menu = (st: UiState, section: SidebarSection, id: string): string[] => row(st, section, id).menu.map((a) => a.command.replace("codemcp.", "")).filter((c) => c !== "controlCenter.open").sort();
const headerCommands = (st: UiState): string[] => {
  const m = sidebarModel(st);
  return [m.view.header.open, ...m.view.header.menu].map((a) => m.commands.get(a.key)!.command.replace("codemcp.", ""));
};

describe("sidebar availability rules", () => {
  it("offers activate or deactivate by who holds the workspace, and reconcile only when blocked", () => {
    const holder = state();
    const other = state({ snapshot: snap({ coordination: coord({ role: "other" }) }) });
    const blocked = state({ snapshot: snap({ coordination: coord({ state: "blocked", role: "nobody", blockedReason: "x" }) }) });
    expect(menu(holder, "workspace", "ws.workspace")).toEqual(["deactivate", "pickWorkspace"]);
    expect(menu(other, "workspace", "ws.workspace")).toEqual(["activateHere", "pickWorkspace"]);
    expect(menu(blocked, "workspace", "ws.workspace")).toEqual(["activateHere", "pickWorkspace", "reconcile"]);
    expect(row(blocked, "workspace", "ws.workspace").buttons[0]!.command).toBe("codemcp.reconcile");
    expect(headerCommands(holder)).toContain("operations.stopEligibleAndDeactivate");
    expect(headerCommands(other)).not.toContain("operations.stopEligibleAndDeactivate");
    for (const c of ["controlCenter.open", "views.refresh", "operations.show", "permissions.setMode", "pickWorkspace", "diagnostics.copy", "settings.open", "about.show"]) expect(headerCommands(other), c).toContain(c);
  });

  it("offers the local HTTP entry that fits the setting, and copying only while it is on", () => {
    const on = state({ snapshot: snap({ localHttp: { enabled: true, actual: { enabled: true, url: "u", error: null } } }) });
    expect(menu(state(), "workspace", "ws.gateway")).toEqual(["localHttp.enable", "restartGateway"]);
    expect(menu(on, "workspace", "ws.gateway")).toEqual(["localHttp.disable", "mcp.copyConnection", "restartGateway"]);
  });

  it("gives each task state the actions it allows, with the task id (the provider for signing in)", () => {
    const st = state({ agents: [
      task({ agentId: "open" }),
      task({ agentId: "login", state: "awaiting_login" }),
      task({ agentId: "idle", state: "idle", resultJson: { ok: true } }),
      task({ agentId: "work", state: "working" }),
      task({ agentId: "dead", state: "failed", resumable: true }),
      task({ agentId: "gone", state: "cancelled" }),
    ] });
    expect(menu(st, "agents", "agent.open")).toEqual(["agent.cancel", "agent.copyPrompt", "agent.openChat"]);
    expect(menu(st, "agents", "agent.login")).toEqual(["account.login", "agent.cancel", "agent.copyPrompt"]);
    expect(menu(st, "agents", "agent.idle")).toEqual(["agent.pasteReply", "agent.viewResult"]);
    expect(menu(st, "agents", "agent.work")).toEqual(["agent.cancel"]);
    expect(menu(st, "agents", "agent.dead")).toEqual(["agent.revive"]);
    expect(menu(st, "agents", "agent.gone")).toEqual([]);
    expect(row(st, "agents", "agent.open").buttons).toEqual([{ label: "Open chat", command: "codemcp.agent.openChat", args: ["open"] }]);
    expect(row(st, "agents", "agent.login").buttons).toEqual([{ label: "Sign in", command: "codemcp.account.login", args: ["chatgpt-web"] }]);
    expect(row(st, "agents", "agent.work").buttons).toEqual([]);
  });

  it("groups tasks, caps them, and explains an empty or unavailable list", () => {
    const view = sidebarModel(state({ agents: [task({ agentId: "done", state: "completed" }), task({ agentId: "run", state: "working" }), task({ agentId: "me" })] })).view;
    expect(view.tasks.groups.map((g) => [g.id, g.rows.map((r) => r.ref)])).toEqual([["attention", ["me"]], ["active", ["run"]], ["recent", ["done"]]]);
    const many = sidebarModel(state({ agents: Array.from({ length: MAX_TASK_ROWS + 5 }, (_, i) => task({ agentId: `t${i}`, state: "completed" })) }));
    expect(many.view.tasks.groups.flatMap((g) => g.rows)).toHaveLength(MAX_TASK_ROWS);
    expect(many.view.tasks.more!.label).toBe("5 more in the Control Center");
    expect(sidebarModel(state({ agents: [] })).view.tasks.notice!.title).toBe("No chat tasks yet");
    expect(sidebarModel(state({ agents: undefined, agentsError: "the host is gone" })).view.tasks.notice!.text).toContain("host is gone");
  });

  it("offers account actions by what is known about the sign-in", () => {
    const fresh = state();
    expect(menu(fresh, "accounts", "account.chatgpt-web")).toEqual(["account.login"]);
    const connected = state({ accounts: [provider({ status: "connected_verified", lastVerifiedAt: NOW - 1000 })] });
    expect(menu(connected, "accounts", "account.chatgpt-web")).toEqual(["account.disconnect", "account.forget", "account.login", "account.verify"]);
    expect(row(connected, "accounts", "account.chatgpt-web").buttons).toEqual([]);
    const offline = state({ snapshot: snap({ link: { state: "stopped" } }) });
    expect(menu(offline, "accounts", "account.chatgpt-web")).toEqual([]);
    expect(menu(fresh, "accounts", "browser")).toEqual(["browser.closeAll", "browser.test"]);
    expect(rows(fresh, "accounts").at(-1)!.id).toBe("browser");
  });

  it("says each thing once: the button stands for the state it already names", () => {
    const identity = (st: UiState) => sidebarModel(st).view.workspace.rows[0]!;
    const inactive = state({ snapshot: snap({ coordination: coord({ state: "none", role: "nobody", holderLabel: null }) }) });
    expect(identity(inactive)).toMatchObject({ quiet: true, buttons: [{ label: "Activate here", show: "block" }] });
    // Switching away names the window that holds the workspace.
    const other = state({ snapshot: snap({ coordination: coord({ role: "other", holderLabel: "api-server" }) }) });
    expect(identity(other).status).toBe("Active in api-server");
    expect(identity(other).quiet).toBeUndefined();
    const account = (status: string) => sidebarModel(state({ accounts: [provider({ status, lastVerifiedAt: NOW - 1000 })] })).view.accounts.rows[0]!;
    expect(account("unknown_stale")).toMatchObject({ quiet: true, buttons: [{ label: "Check sign-in" }] });
    // A failure is still worded next to its recovery.
    expect(account("expired").quiet).toBeUndefined();
  });

  it("clicking a row only navigates", () => {
    const st = state({ agents: [task()] });
    for (const section of ["workspace", "agents", "accounts"] as const) for (const r of rows(st, section)) expect("command" in r && r.command.command, r.id).toBe("codemcp.controlCenter.open");
  });
});

describe("sidebar messages", () => {
  const model = sidebarModel(state({ agents: [task()] }));
  const cancel = model.view.tasks.groups[0]!.rows[0]!.menu.find((a) => a.icon === "stop-circle")!;

  it("runs the command behind a key of the posted model", () => {
    expect(resolveSidebarAction(model, { type: "action", key: cancel.key })).toEqual({ command: "codemcp.agent.cancel", args: ["agent-1"] });
  });

  it("rejects an unknown key, a key the next model withdrew, and anything that is not exactly the message", () => {
    expect(resolveSidebarAction(model, { type: "action", key: "header/nope" })).toBeUndefined();
    expect(resolveSidebarAction(sidebarModel(state({ agents: [task({ state: "completed" })] })), { type: "action", key: cancel.key })).toBeUndefined();
    expect(resolveSidebarAction(undefined, { type: "action", key: cancel.key })).toBeUndefined();
    for (const raw of [null, "action", [], { type: "action" }, { type: "action", key: 1 }, { type: "action", key: cancel.key, command: "codemcp.restartGateway" }, { type: "ready", key: "x" }]) expect(decodeSidebarMessage(raw), JSON.stringify(raw)).toBeUndefined();
    expect(decodeSidebarMessage({ type: "ready" })).toEqual({ type: "ready" });
  });
});
