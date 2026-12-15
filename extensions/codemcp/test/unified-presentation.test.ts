import { describe, expect, it } from "vitest";
import { settingsBlocks } from "../src/ui/presentation/settings-page.js";
import { freshView, pageOf } from "../src/ui/presentation/pages.js";
import type { ResolvedForm } from "../src/ui/forms/types.js";
import { state, task } from "./support/ui-state.js";

const form = (formId: string, title: string): ResolvedForm => ({
  formId, title, schemaVersion: 1, revision: "0".repeat(16), canSave: true,
  fields: [{ id: formId + ".value", kind: "boolean", label: title, impact: "live", value: false, rev: "0".repeat(16) }],
});

describe("Unified Webview layouts", () => {
  it("groups Settings into categories rather than emitting every form as a top-level block", () => {
    const groups = new Map([["settings.general", form("settings.general", "General")], ["settings.runtimes", form("settings.runtimes", "Runtimes")]]);
    const page = settingsBlocks("", groups);
    const layout = page.find((b) => b.t === "settingsGroups");
    expect(layout).toMatchObject({ t: "settingsGroups", query: "", head: [{ t: "search" }], groups: [
      { id: "settings.general", title: "General" }, { id: "settings.runtimes", title: "Runtimes" },
    ] });
    expect(page.some((b) => b.t === "form")).toBe(false);
  });
  it("does not display nonexistent categories when the host search has no matching fields", () => {
    const page = settingsBlocks("not-found", new Map());
    const layout = page.find((b) => b.t === "settingsGroups");
    expect(layout).toMatchObject({ t: "settingsGroups", groups: [] });
    expect(page.some((b) => b.t === "banner")).toBe(true);
  });
  it("presents connections and providers as uniform compact non-paginated data tables", () => {
    for (const route of ["connections", "providers"] as const) {
      const page = pageOf(route, state(), freshView());
      const table = page.blocks.find((b) => b.t === "grid" && b.label === (route === "connections" ? "Connections" : "Providers"));
      expect(table?.t).toBe("grid");
      if (table?.t === "grid") {
        expect(table.pagination).toBe(false);
        expect(table.rows.every((r) => r.actions?.length)).toBe(true);
      }
    }
  });
  it("does not duplicate transport navigation", () => {
    const blocks = pageOf("connections", state(), freshView()).blocks;
    expect(blocks.some((b) => b.t === "filters")).toBe(false);
    expect(blocks.some((b) => b.t === "buttons" && b.layout === "related")).toBe(true);
    const table = blocks.find((b) => b.t === "grid" && b.label === "Connections");
    expect(table?.t).toBe("grid");
    if (table?.t === "grid") {
      expect(table.rows).toHaveLength(4);
      expect(table.rows.every((r) => r.select === undefined && r.actions?.[0]?.action === "ui.connections.tab")).toBe(true);
    }
  });
  it("preserves long task titles in list and selected detail", () => {
    const title = "Task: " + "review the complete workspace context ".repeat(16);
    const blocks = pageOf("agents", state({ agents: [task({ promptPreview: title })] }), freshView()).blocks;
    const split = blocks.find((b) => b.t === "split");
    expect(split?.t).toBe("split");
    if (split?.t !== "split") return;
    const list = split.primary.find((b) => b.t === "list");
    expect(list?.t === "list" ? list.items[0]?.title : "").toBe(title.trim());
    expect(split.detail[0]).toMatchObject({ t: "heading", text: title.trim() });
  });
  it("adds semantic health icons and tones to Diagnostics rows", () => {
    const b = pageOf("diagnostics", state(), freshView()).blocks.find((b) => b.t === "table");
    expect(b?.t).toBe("table");
    if (b?.t !== "table") return;
    expect(b.rows[0]?.[1]).toMatchObject({ text: "connected", tone: "ok", icon: "pass" });
    expect(b.rows.some((r) => typeof r[1] === "object" && r[1]?.icon === "circle-slash")).toBe(true);
  });
  it("keeps chat tasks and selected details together in a responsive split model", () => {
    const page = pageOf("agents", state({ agents: [task({ agentId: "a" })] }), freshView());
    const split = page.blocks.find((b) => b.t === "split");
    expect(split?.t).toBe("split");
    if (split?.t !== "split") return;
    expect(split.primary.some((b) => b.t === "list")).toBe(true);
    expect(split.detail.some((b) => b.t === "steps")).toBe(true);
  });
});