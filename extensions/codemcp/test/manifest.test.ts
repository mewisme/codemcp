// The manifest is the contract between the sidebar, the Control Center, the Command Palette and the code that registers commands.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ACTIONS } from "../src/ui/presentation/actions.js";
import { sidebarModel } from "../src/ui/presentation/sidebar.js";
import { state } from "./support/ui-state.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nls = JSON.parse(readFileSync(join(root, "package.nls.json"), "utf8")) as Record<string, string>;
// Manifest strings are `%key%` references; the tests below speak English, so resolve them through package.nls.json.
const resolveNls = (raw: string): string => raw.replace(/"%([^%"]+)%"/g, (_m, k: string) => JSON.stringify(nls[k] ?? k));
const manifest = JSON.parse(resolveNls(readFileSync(join(root, "package.json"), "utf8"))) as {
  contributes: { configuration: { properties: Record<string, { default?: unknown; scope?: string; enum?: string[]; deprecationMessage?: string }> }[]; views: Record<string, { id: string; name: string; type?: string }[]>; commands: { command: string; title: string }[]; menus: Record<string, { command: string; when?: string }[]> };
};
const settings = Object.assign({}, ...manifest.contributes.configuration.map((c) => c.properties)) as Record<string, { default?: unknown; scope?: string; enum?: string[]; deprecationMessage?: string }>;
const commands = new Set(manifest.contributes.commands.map((c) => c.command));

describe("manifest contract", () => {
  it("shows one webview view in the CodeMCP container, with its actions inside the page and none in the view chrome", () => {
    expect(Object.keys(manifest.contributes.views)).toEqual(["codemcp"]);
    expect(manifest.contributes.views["codemcp"]!.map((v) => [v.id, v.type])).toEqual([["codemcp.sidebar", "webview"]]);
    expect(manifest.contributes.menus["view/title"]).toBeUndefined();
    expect(manifest.contributes.menus["view/item/context"]).toBeUndefined();
  });
  it("contributes the operations and permission commands the Control Center and the sidebar reach", () => {
    for (const c of ["codemcp.operations.stop", "codemcp.operations.stopEligibleAndDeactivate", "codemcp.operations.show", "codemcp.terminals.open", "codemcp.terminals.cleanup", "codemcp.logs.open", "codemcp.logs.clear", "codemcp.logs.clearWorkspace", "codemcp.logs.clearAll", "codemcp.permissions.setMode", "codemcp.permissions.reset", "codemcp.deactivate", "codemcp.reconcile"]) expect(commands.has(c), c).toBe(true);
    // The new action ids map only onto those contributed commands.
    expect(ACTIONS["operation.stop"]).toEqual({ kind: "command", command: "codemcp.operations.stop", target: "operation" });
    expect(ACTIONS["operations.stopEligibleAndDeactivate"]).toEqual({ kind: "command", command: "codemcp.operations.stopEligibleAndDeactivate" });
    expect(ACTIONS["permissions.setMode"]).toEqual({ kind: "command", command: "codemcp.permissions.setMode", target: "mode" });
    expect(ACTIONS["permissions.reset"]).toEqual({ kind: "command", command: "codemcp.permissions.reset" });
  });
  it("every menu entry names a contributed command", () => {
    for (const [where, items] of Object.entries(manifest.contributes.menus)) {
      for (const m of items) expect(commands.has(m.command), `${where}: ${m.command}`).toBe(true);
    }
  });
  it("hides Close Browser Tab from the Command Palette, where it has no tab to close", () => {
    expect(manifest.contributes.menus.commandPalette).toContainEqual({ command: "codemcp.browser.session.closeTab", when: "false" });
  });
  it("every command a Control Center button can reach is contributed", () => {
    for (const [id, spec] of Object.entries(ACTIONS)) if (spec.kind === "command") expect(commands.has(spec.command), `${id} -> ${spec.command}`).toBe(true);
  });
  it("allows no action that no page or webview names", () => {
    const src = join(root, "src");
    const sources = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f) && !f.endsWith("actions.ts") && !f.endsWith(".gen.ts"));
    const text = sources.map((f) => readFileSync(join(src, f), "utf8")).join("\n");
    expect(Object.keys(ACTIONS).filter((id) => !text.includes(`"${id}"`))).toEqual([]);
  });
  it("every command a sidebar action can run is contributed", () => {
    const st = state();
    const used = [...sidebarModel(st).commands.values()].map((c) => c.command);
    expect(used.length).toBeGreaterThan(8);
    for (const c of used) expect(commands.has(c), c).toBe(true);
  });
  it("keeps the retired commands retired and every other command that existed before the redesign", () => {
    for (const gone of ["codemcp.activity.filter", "codemcp.activity.clearFilter", "codemcp.agent.cancelItem", "codemcp.agents.monitor", "codemcp.agent.openChat", "codemcp.managed.showAgents", "codemcp.backends.enable", "codemcp.backends.endpoint.add", "codemcp.account.login"]) expect(commands.has(gone), gone).toBe(false);
    for (const kept of ["codemcp.activateHere", "codemcp.restartGateway", "codemcp.mcp.copyConnection", "codemcp.diagnostics.copy", "codemcp.memory.manage", "codemcp.skills.list", "codemcp.openai.setCredential", "codemcp.cloudflare.startQuick", "codemcp.browser.test", "codemcp.subagent.show", "codemcp.models.endpoint.add", "codemcp.showAuditLog"]) expect(commands.has(kept), kept).toBe(true);
  });
  it("does not offer Restart Gateway from a row click or a button, only from the gateway row's menu", () => {
    const m = sidebarModel(state());
    const all = m.view.workspace.rows;
    const offers = (keys: string[]) => keys.some((k) => m.commands.get(k)!.command === "codemcp.restartGateway");
    expect(offers([...all.flatMap((r) => [r.open, ...r.buttons.map((b) => b.key)]), ...m.view.header.menu.map((a) => a.key)])).toBe(false);
    expect(all.filter((r) => offers(r.menu.map((a) => a.key))).map((r) => r.id)).toEqual(["ws.gateway"]);
  });
  it("no setting can come from the files of a workspace", () => {
    const open = Object.entries(settings).filter(([k, s]) => k.startsWith("codemcp.") && s.scope !== "machine" && s.scope !== "application").map(([k]) => k);
    expect(open).toEqual([]);
  });
  it("Local MCP HTTP is a machine-scoped setting that defaults to off, with commands", () => {
    expect(settings["codemcp.localHttp.enabled"]).toMatchObject({ default: false, scope: "machine" });
    for (const c of ["codemcp.localHttp.enable", "codemcp.localHttp.disable"]) expect(commands.has(c), c).toBe(true);
    expect(ACTIONS["localHttp.enable"]).toEqual({ kind: "command", command: "codemcp.localHttp.enable" });
    expect(ACTIONS["localHttp.disable"]).toEqual({ kind: "command", command: "codemcp.localHttp.disable" });
  });
  it("Named Tunnel auth mode is access or oauth; the cloudflared and port settings are inert and say so", () => {
    expect(settings["codemcp.cloudflare.named.authMode"]).toMatchObject({ default: "access", scope: "machine", enum: ["access", "oauth"] });
    for (const k of ["codemcp.cloudflare.cloudflaredPath", "codemcp.cloudflare.cloudflaredSha256", "codemcp.cloudflare.named.originPort"]) {
      expect(settings[k]!.deprecationMessage, k).toBe("No longer used: CodeMCP connects to Cloudflare itself; nothing to install and no port to open.");
    }
  });
});
