import { describe, expect, it } from "vitest";
import { SETTINGS_FORMS, settingsBlocks } from "../src/ui/presentation/settings-page.js";
import { freshView, pageOf } from "../src/ui/presentation/pages.js";
import type { ResolvedForm } from "../src/ui/forms/types.js";
import { snap, state, task } from "./support/ui-state.js";

const form = (formId: string, title: string): ResolvedForm => ({
  formId, title, schemaVersion: 1, revision: "0".repeat(16), canSave: true,
  fields: [{ id: formId + ".value", kind: "boolean", label: title, impact: "live", value: false, rev: "0".repeat(16) }],
});

describe("Unified Webview layouts", () => {
  it("groups Settings into categories rather than emitting every form as a top-level block", () => {
    const groups = new Map([["settings.general", form("settings.general", "General")], ["settings.runtimes", form("settings.runtimes", "Runtimes")]]);
    const page = settingsBlocks("", groups, state().snapshot);
    const layout = page.find((b) => b.t === "settingsGroups");
    expect(layout).toMatchObject({ t: "settingsGroups", query: "", head: [{ t: "search" }], groups: [
      { id: "settings.general", title: "General" }, { id: "settings.runtimes", title: "Runtimes" }, { id: "settings.connections", forms: [] },
    ] });
    expect(page.some((b) => b.t === "form")).toBe(false);
  });
  it("leads to each connection's own tab for its settings, never a second editable copy of them", () => {
    const snapshot = snap({ openai: { enabled: true, tunnelId: "tun_1", hasCredential: true } });
    const found = (query: string): { rows: (string | undefined)[][]; forms: number } => {
      const page = settingsBlocks(query, new Map(), snapshot);
      const groups = page.flatMap((b) => (b.t === "settingsGroups" ? b.groups : []));
      return {
        forms: groups.flatMap((g) => g.forms).length,
        rows: groups.flatMap((g) => g.blocks ?? []).flatMap((b) => (b.t === "rows" ? b.items : [])).map((r) => [r.id, r.button!.action, r.button!.target!]),
      };
    };
    expect(found("")).toEqual({ forms: 0, rows: [["openai", "ui.connections.tab", "openai"], ["local", "ui.connections.tab", "local"]] });
    expect(found("openai.tunnelId").rows).toEqual([["openai.tunnelId", "ui.connections.tab", "openai"]]);
    expect(found("localhttp").rows).toEqual([["localHttp.enabled", "ui.connections.tab", "local"]]);
    expect(SETTINGS_FORMS).not.toContain("settings.connections");
  });
  it("does not display nonexistent categories when the host search has no matching fields", () => {
    const page = settingsBlocks("not-found", new Map(), state().snapshot);
    const layout = page.find((b) => b.t === "settingsGroups");
    expect(layout).toMatchObject({ t: "settingsGroups", groups: [] });
    expect(page.some((b) => b.t === "banner")).toBe(true);
  });
  it("offers the OpenAI key as dialog actions matching what is stored, never as a field", () => {
    const actions = (openai: Record<string, unknown>): string[] => {
      const st = state({ snapshot: snap({ openai: { enabled: false, tunnelId: "", hasCredential: false, ...openai } }) });
      return pageOf("connections", st, { ...freshView(), connTab: "openai" }).blocks
        .flatMap((b) => (b.t === "rows" ? b.items : [])).filter((r) => r.id === "openai-key")
        .flatMap((r) => (r.buttons ?? []).map((x) => `${x.action}:${x.label}`));
    };
    expect(actions({})).toEqual(["openai.setCredential:Set up tunnel"]);
    expect(actions({ tunnelId: "tun_1" })).toEqual(["openai.setCredential:Set key"]);
    expect(actions({ tunnelId: "tun_1", hasCredential: true }).map((a) => a.split(":")[0])).toEqual(["openai.setCredential", "openai.removeCredential"]);
  });
  it("lists every channel then access, each channel row opening its own settings", () => {
    const blocks = pageOf("connections", state(), freshView()).blocks;
    expect(blocks.some((b) => b.t === "grid" || b.t === "filters")).toBe(false);
    expect(blocks.flatMap((b) => (b.t === "heading" ? [b.text] : [])).slice(0, 2)).toEqual(["Connection channels", "Access"]);
    const rows = blocks.flatMap((b) => (b.t === "rows" ? b.items : [])).filter((r) => r.go?.action === "ui.connections.tab");
    const cards = blocks.filter((b) => b.t === "card");
    expect(rows.length + cards.length).toBe(4);
    expect(blocks.some((b) => b.t === "buttons" && b.items.some((x) => x.route === "backends"))).toBe(true);
  });
  it("opens a refused credential in place, with updating it as the one primary action and the tunnels kept apart", () => {
    const st = state({ snapshot: snap({ openai: { enabled: true, hasCredential: true, tunnelId: "tunnel_demo", state: "authFailed" } }) });
    const blocks = pageOf("connections", st, freshView()).blocks;
    const card = blocks.find((b) => b.t === "card");
    expect(card).toMatchObject({ tone: "error", title: "OpenAI", button: { action: "openai.setCredential" } });
    expect(JSON.stringify(card)).toContain("openai.disable");
    expect(JSON.stringify(blocks)).toContain("1 remote connection needs attention.");
    expect(blocks.filter((b) => b.t === "card")).toHaveLength(1);
  });
  it("preserves long task titles in list and selected detail", () => {
    const title = "Task: " + "review the complete workspace context ".repeat(16);
    const blocks = pageOf("agents", state({ agents: [task({ promptPreview: title })] }), freshView()).blocks;
    const split = blocks.find((b) => b.t === "split");
    expect(split?.t).toBe("split");
    if (split?.t !== "split") return;
    const list = split.primary.find((b) => b.t === "rows");
    // The list row may shorten a very long title; the selected detail carries it in full.
    expect(title.startsWith((list?.t === "rows" ? list.items[0]?.title ?? "" : "").replace(/…$/, ""))).toBe(true);
    expect(split.detail.find((b) => b.t === "heading")).toMatchObject({ text: expect.stringContaining("review the complete workspace context") });
  });
  it("lists Diagnostics checks as status rows that unfold, and never counts an unconfigured service as a failure", () => {
    const blocks = pageOf("diagnostics", state(), freshView()).blocks;
    const rows = blocks.flatMap((b) => (b.t === "rows" ? b.items : []));
    expect(rows.find((r) => r.id === "host")?.status).toMatchObject({ label: "Connected", tone: "ok", icon: "pass" });
    const inner = rows.flatMap((r) => r.body?.flatMap((b) => (b.t === "rows" ? b.items : [])) ?? []);
    const unconfigured = inner.filter((r) => r.status?.icon === "gear");
    expect(unconfigured.length).toBeGreaterThan(0);
    expect(unconfigured.every((r) => r.status?.tone === "neutral")).toBe(true);
    expect(rows.some((r) => r.id.startsWith("failure."))).toBe(false);
  });
  it("keeps chat tasks and selected details together in a responsive split model", () => {
    const page = pageOf("agents", state({ agents: [task({ agentId: "a" })] }), freshView());
    const split = page.blocks.find((b) => b.t === "split");
    expect(split?.t).toBe("split");
    if (split?.t !== "split") return;
    expect(split.primary.some((b) => b.t === "rows")).toBe(true);
    expect(split.detail.some((b) => b.t === "card")).toBe(true);
  });
});