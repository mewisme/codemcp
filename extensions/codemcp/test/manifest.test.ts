// The manifest is the contract between the sidebar, the Control Center, the Command Palette and the code that registers commands.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ACTIONS } from "../src/ui/presentation/actions.js";
import { agentRows, providerRows, workspaceRows, type Node } from "../src/ui/presentation/sidebar.js";
import { state, task } from "./support/ui-state.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nls = JSON.parse(readFileSync(join(root, "package.nls.json"), "utf8")) as Record<string, string>;
// Manifest strings are `%key%` references; the tests below speak English, so resolve them through package.nls.json.
const resolveNls = (raw: string): string => raw.replace(/"%([^%"]+)%"/g, (_m, k: string) => JSON.stringify(nls[k] ?? k));
const manifest = JSON.parse(resolveNls(readFileSync(join(root, "package.json"), "utf8"))) as {
  contributes: { configuration: { properties: Record<string, { default?: unknown; scope?: string; enum?: string[]; deprecationMessage?: string }> }[]; views: Record<string, { id: string; name: string }[]>; commands: { command: string; title: string }[]; menus: Record<string, { command: string; when?: string }[]> };
};
const settings = Object.assign({}, ...manifest.contributes.configuration.map((c) => c.properties)) as Record<string, { default?: unknown; scope?: string; enum?: string[]; deprecationMessage?: string }>;
const commands = new Set(manifest.contributes.commands.map((c) => c.command));
const flat = (n: Node[]): Node[] => n.flatMap((x) => [x, ...flat(x.children ?? [])]);

describe("manifest contract", () => {
  it("shows exactly three native views, Workspace, Chat Tasks and Providers, in the CodeMCP container", () => {
    expect(Object.keys(manifest.contributes.views)).toEqual(["codemcp"]);
    expect(manifest.contributes.views["codemcp"]!.map((v) => [v.id, v.name])).toEqual([["codemcp.workspace", "Workspace"], ["codemcp.agents", "Chat Tasks"], ["codemcp.providers", "Providers"]]);
  });
  it("contributes the operations and permission commands the Control Center and the sidebar reach", () => {
    for (const c of ["codemcp.operations.stop", "codemcp.operations.stopEligibleAndDeactivate", "codemcp.operations.show", "codemcp.terminals.open", "codemcp.terminals.cleanup", "codemcp.logs.open", "codemcp.logs.clear", "codemcp.logs.clearWorkspace", "codemcp.logs.clearAll", "codemcp.permissions.setMode", "codemcp.permissions.reset", "codemcp.deactivate", "codemcp.reconcile"]) expect(commands.has(c), c).toBe(true);
    // The new action ids map only onto those contributed commands.
    expect(ACTIONS["operation.stop"]).toEqual({ kind: "command", command: "codemcp.operations.stop", target: "operation" });
    expect(ACTIONS["operations.stopEligibleAndDeactivate"]).toEqual({ kind: "command", command: "codemcp.operations.stopEligibleAndDeactivate" });
    expect(ACTIONS["permissions.setMode"]).toEqual({ kind: "command", command: "codemcp.permissions.setMode", target: "mode" });
    expect(ACTIONS["permissions.reset"]).toEqual({ kind: "command", command: "codemcp.permissions.reset" });
  });
  it("the sidebar's mode and operations rows only navigate (they never run a command that changes anything)", () => {
    const rows = flat(workspaceRows(state())).filter((n) => ["ws.mode", "ws.operations"].includes(n.id));
    expect(rows.map((n) => n.id)).toEqual(["ws.mode", "ws.operations"]);
    expect(rows.map((n) => [n.command?.command, n.command?.args])).toEqual([["codemcp.controlCenter.open", ["permissions"]], ["codemcp.controlCenter.open", ["operations"]]]);
  });
  it("every menu entry names a contributed command and a view that exists", () => {
    const views = new Set(manifest.contributes.views["codemcp"]!.map((v) => v.id));
    for (const [where, items] of Object.entries(manifest.contributes.menus)) {
      for (const m of items) {
        expect(commands.has(m.command), `${where}: ${m.command}`).toBe(true);
        for (const v of (m.when ?? "").matchAll(/view == (codemcp\.\w+)/g)) expect(views.has(v[1]!), `${where}: ${m.command} refers to ${v[1]}`).toBe(true);
      }
    }
  });
  it("every command a Control Center button can reach is contributed", () => {
    for (const [id, spec] of Object.entries(ACTIONS)) if (spec.kind === "command") expect(commands.has(spec.command), `${id} -> ${spec.command}`).toBe(true);
  });
  it("every command a sidebar row can run is contributed", () => {
    const st = state({ agents: [task(), task({ agentId: "a2", state: "awaiting_login" }), task({ agentId: "a3", state: "failed", resumable: true })] });
    const rows = flat([...workspaceRows(st), ...agentRows(st), ...providerRows(st)]);
    const used = rows.flatMap((n) => (n.command ? [n.command.command] : []));
    expect(used.length).toBeGreaterThan(8);
    for (const c of used) expect(commands.has(c), c).toBe(true);
  });
  it("keeps the retired commands retired and every other command that existed before the redesign", () => {
    for (const gone of ["codemcp.activity.filter", "codemcp.activity.clearFilter", "codemcp.agent.cancelItem"]) expect(commands.has(gone), gone).toBe(false);
    for (const kept of ["codemcp.activateHere", "codemcp.restartGateway", "codemcp.mcp.copyConnection", "codemcp.diagnostics.copy", "codemcp.memory.manage", "codemcp.skills.list", "codemcp.openai.setCredential", "codemcp.cloudflare.startQuick", "codemcp.browser.chooseInstalled", "codemcp.provider.forget", "codemcp.agent.revive", "codemcp.showAuditLog"]) expect(commands.has(kept), kept).toBe(true);
  });
  it("does not offer Restart Gateway from any row click or inline action, only from a menu that asks first", () => {
    const inline = manifest.contributes.menus["view/item/context"]!.filter((m) => m.command === "codemcp.restartGateway");
    expect(inline.length).toBe(1);
    expect(inline[0]!.when).toContain("viewItem == gateway");
    const titles = manifest.contributes.menus["view/title"]!.filter((m) => m.command === "codemcp.restartGateway");
    expect(titles).toEqual([]);
  });
  it("Local MCP HTTP is a machine-scoped setting that defaults to off, with commands, a menu entry for each state and a copy that needs it on", () => {
    expect(settings["codemcp.localHttp.enabled"]).toMatchObject({ default: false, scope: "machine" });
    for (const c of ["codemcp.localHttp.enable", "codemcp.localHttp.disable"]) expect(commands.has(c), c).toBe(true);
    expect(ACTIONS["localHttp.enable"]).toEqual({ kind: "command", command: "codemcp.localHttp.enable" });
    expect(ACTIONS["localHttp.disable"]).toEqual({ kind: "command", command: "codemcp.localHttp.disable" });
    const menu = manifest.contributes.menus["view/item/context"]!;
    expect(menu.find((m) => m.command === "codemcp.mcp.copyConnection")!.when).toContain("codemcp.localHttpOn");
    expect(menu.find((m) => m.command === "codemcp.localHttp.enable")!.when).toContain("!codemcp.localHttpOn");
  });
  it("Named Tunnel auth mode is access or oauth; the cloudflared and port settings are inert and say so", () => {
    expect(settings["codemcp.cloudflare.named.authMode"]).toMatchObject({ default: "access", scope: "machine", enum: ["access", "oauth"] });
    for (const k of ["codemcp.cloudflare.cloudflaredPath", "codemcp.cloudflare.cloudflaredSha256", "codemcp.cloudflare.named.originPort"]) {
      expect(settings[k]!.deprecationMessage, k).toBe("No longer used: CodeMCP connects to Cloudflare itself; nothing to install and no port to open.");
    }
  });
});
