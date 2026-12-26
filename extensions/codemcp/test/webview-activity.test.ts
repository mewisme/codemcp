import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Activity, FindEntry, Shell } from "../src/ui/presentation/blocks.js";
import { ActivityPanel, ActivityTrigger } from "../src/webview/control-center/activity-popover.js";
import { searchPages } from "../src/webview/control-center/find-page.js";
import { Header } from "../src/webview/control-center/header.js";

const activity: Activity = {
  trigger: { status: "Ready", tone: "ok", icon: "pass" },
  elevated: "Elevated access: Full Control",
  rows: [
    { id: "gateway", label: "Gateway", value: "Ready", tone: "ok", icon: "pass", route: "connections" },
    { id: "running", label: "Running", value: "Unknown", detail: "not attached", tone: "neutral", icon: "question", route: "operations", section: { label: "Connections", link: { label: "Manage", route: "connections" } } },
  ],
  activate: { label: "Activate here", action: "workspace.activate" },
  links: [{ label: "Permissions", route: "permissions" }, { label: "Sign-in", route: "authentication" }, { label: "Diagnostics", route: "diagnostics" }],
};
const shell: Shell = { headline: "", tone: "ok", workspace: { name: "demo", status: "Active", tone: "ok", icon: "folder" }, activity, nav: [], find: [] };

const nothing = (): void => undefined;

describe("the header's status chip", () => {
  it("opens a dialog in place instead of navigating, with the warning on the closed chip", () => {
    const html = renderToStaticMarkup(createElement(Header, { shell, route: "overview", title: "Overview", finding: false, onFind: nothing, searchRef: createRef<HTMLButtonElement>(), onCompact: nothing }));
    const chip = /<button[^>]*data-key="chip:gateway"[^>]*>.*?<\/button>/.exec(html)![0];
    expect(chip).toContain('aria-haspopup="dialog"');
    expect(chip).toContain('aria-expanded="false"');
    expect(chip).toContain('aria-label="Activity: Ready. Elevated access: Full Control"');
    expect(chip).toContain("data-elevated");
    expect(html.match(/data-key="chip:gateway"/g)).toHaveLength(1);
  });
  it("shows no warning when access is not elevated", () => {
    const plain = Object.fromEntries(Object.entries(activity).filter(([key]) => key !== "elevated")) as Omit<typeof activity, "elevated">;
    expect(renderToStaticMarkup(createElement(ActivityTrigger, { activity: plain }))).not.toContain("data-elevated");
  });
  it("lists every line with its value and detail, the activation and the three links", () => {
    const html = renderToStaticMarkup(createElement(ActivityPanel, { activity, onClose: nothing, onNavigate: nothing }));
    for (const key of ["activity:close", "activity:gateway", "activity:manage", "activity:running", "activity:activate", "activity-link:permissions", "activity-link:authentication", "activity-link:diagnostics"]) {
      expect(html).toContain(`data-key="${key}"`);
    }
    expect(html).toContain("Unknown");
    expect(html).toContain("not attached");
  });
});

describe("find a page matching", () => {
  const entries: FindEntry[] = [
    { id: "permissions", group: "access", trail: ["Truy cập"], title: "Quyền", text: "", route: "permissions" },
    { id: "backends.endpoints", group: "integrations", trail: ["Integrations", "Agent backends"], title: "Models", text: "", route: "backends" },
  ];
  it("ignores case and marks, and matches the breadcrumb", () => {
    expect(searchPages(entries, "quyen").map((e) => e.id)).toEqual(["permissions"]);
    expect(searchPages(entries, "agent back").map((e) => e.id)).toEqual(["backends.endpoints"]);
    expect(searchPages(entries, "  ")).toEqual([]);
  });
});
