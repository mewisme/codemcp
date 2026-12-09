// The manifest is the contract between the sidebar, the Control Center, the Command Palette and the code that registers commands.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ACTIONS } from "../src/ui/presentation/actions.js";
import { agentRows, providerRows, workspaceRows, type Node } from "../src/ui/presentation/sidebar.js";
import { state, task } from "./support/ui-state.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  contributes: { views: Record<string, { id: string; name: string }[]>; commands: { command: string; title: string }[]; menus: Record<string, { command: string; when?: string }[]> };
};
const commands = new Set(manifest.contributes.commands.map((c) => c.command));
const flat = (n: Node[]): Node[] => n.flatMap((x) => [x, ...flat(x.children ?? [])]);

describe("manifest contract", () => {
  it("shows exactly three native views, Workspace, Chat Agents and Providers, in the CodeMCP container", () => {
    expect(Object.keys(manifest.contributes.views)).toEqual(["codemcp"]);
    expect(manifest.contributes.views["codemcp"]!.map((v) => [v.id, v.name])).toEqual([["codemcp.workspace", "Workspace"], ["codemcp.agents", "Chat Agents"], ["codemcp.providers", "Providers"]]);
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
});
