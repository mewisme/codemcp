import { describe, expect, it } from "vitest";
import { activityOf } from "../src/ui/presentation/activity-status.js";
import type { ActivityRow } from "../src/ui/presentation/blocks.js";
import { shellOf } from "../src/ui/presentation/shell.js";
import { coord, info, snap, state } from "./support/ui-state.js";

const row = (rows: ActivityRow[], id: ActivityRow["id"]): ActivityRow => rows.find((r) => r.id === id)!;

describe("the activity panel behind the header chip", () => {
  it("never reads a value it does not have as fine", () => {
    const a = activityOf(state({ snapshot: snap({ link: { state: "failed", reason: "cannot start" } }) }));
    expect(a.trigger.tone).toBe("error");
    expect(a.rows[0]).toMatchObject({ id: "gateway", tone: "error", route: "diagnostics" });
    for (const id of ["mode", "connection", "auth", "running", "decisions"] as const) expect(row(a.rows, id).value, id).toBe("Unknown");
  });
  it("says checking, not nothing, before the gateway has answered", () => {
    const a = activityOf(state({ policy: undefined, operations: undefined, oauth: undefined, gatewayApprovals: undefined }));
    for (const id of ["mode", "running", "decisions"] as const) expect(row(a.rows, id).value, id).toBe("Checking…");
  });
  it("does not say nothing is waiting when a source could not be read", () => {
    const a = activityOf(state({ gatewayApprovals: [], oauthError: "down" }));
    expect(row(a.rows, "decisions").value).toBe("Unknown");
  });
  it("counts decisions from every source and links to the first that has one", () => {
    const a = activityOf(state({ gatewayApprovals: [], plans: [{ status: "in_review", archived: false }, { status: "in_review", archived: true }] as never }));
    expect(row(a.rows, "decisions")).toMatchObject({ value: "1 request", detail: "1 plan to review", route: "plans", tone: "warn" });
  });
  it("offers activation only while this window does not hold the workspace", () => {
    expect(activityOf(state({ snapshot: snap({ coordination: coord({ state: "none", role: "nobody" }) }) })).activate).toMatchObject({ action: "workspace.activate" });
    expect(activityOf(state({ snapshot: snap({ coordination: coord() }), info: info() })).activate).toBeUndefined();
  });
  it("keeps the elevated warning on the closed chip and drops the separate header chips", () => {
    const policy = { mode: "full_control", default: "ask", label: "Full Control", modes: [] } as never;
    const shell = shellOf(state({ policy }), "overview");
    expect(shell.activity.elevated).toBe("Elevated access: Full Control");
    expect(row(shell.activity.rows, "mode")).toMatchObject({ value: "Full Control", tone: "warn", route: "permissions" });
    expect(shell).not.toHaveProperty("alerts");
    expect(activityOf(state({ policy: undefined })).elevated).toBeUndefined();
  });
});

describe("find entries", () => {
  it("name their menu and page as a breadcrumb", () => {
    const find = shellOf(state(), "overview").find;
    expect(find.find((e) => e.id === "permissions")).toMatchObject({ trail: ["Access"] });
    const tab = find.find((e) => e.id.startsWith("backends."))!;
    expect(tab.trail).toEqual(["Integrations", "Agent backends"]);
    expect(tab.title).not.toContain("/");
  });
});
