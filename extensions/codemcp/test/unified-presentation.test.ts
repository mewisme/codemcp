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
    expect(layout).toMatchObject({ t: "settingsGroups", query: "", groups: [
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
  it("presents connections and providers as uniform integration tiles", () => {
    for (const route of ["connections", "providers"] as const) {
      const page = pageOf(route, state(), freshView());
      expect(page.blocks.some((b) => b.t === "list" && b.layout === "tiles")).toBe(true);
    }
  });
  it("does not duplicate transport navigation", () => {
    const blocks = pageOf("connections", state(), freshView()).blocks;
    expect(blocks.some((b) => b.t === "filters")).toBe(false);
    const list = blocks.find((b) => b.t === "list");
    expect(list?.t).toBe("list");
    if (list?.t === "list") {
      expect(list.items).toHaveLength(4);
      expect(list.items.every((i) => i.select === undefined && i.actions?.length === 1)).toBe(true);
    }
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
