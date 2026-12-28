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
    for (const id of ["mode", "auth", "running", "decisions"] as const) expect(row(a.rows, id).value, id).toBe("Unknown");
    for (const id of ["local", "openai", "named", "quick"] as const) expect(row(a.rows, id).value, id).toBe("Unavailable");
  });
  it("keeps every channel on its own navigable row when one fails", () => {
    const a = activityOf(state({ snapshot: snap({ openai: { enabled: true, hasCredential: true, tunnelId: "tunnel_demo", state: "authFailed" }, cloudflare: { namedEnabled: true, hasNamedToken: true, named: { configured: true, state: "ready" }, quick: { configured: false } } }) }));
    expect(a.rows.filter((r) => r.action === "ui.connections.tab").map((r) => [r.id, r.target, r.tone])).toEqual([["local", "local", "neutral"], ["openai", "openai", "error"], ["named", "named", "ok"], ["quick", "quick", "neutral"]]);
    expect(a.trigger).toMatchObject({ tone: "error", status: "OpenAI: Credentials rejected" });
  });
  it("names the sign-in methods requests can actually use", () => {
    const route = (id: string, effective: string[], configured = true) => ({ id, configured, layer: null, supported: effective, effective, issues: [] });
    const auth = (routes: unknown[], requireAuth = true) => ({ revision: 1, requireAuth, methods: { oauth: true, bearer: true }, routes, offBlockers: [], storageError: null }) as never;
    expect(row(activityOf(state({ authPolicy: auth([route("local", ["bearer"]), route("named", ["oauth", "bearer"]), route("quick", ["oauth"], false)]) })).rows, "auth")).toMatchObject({ value: "OAuth + Bearer", tone: "ok" });
    expect(row(activityOf(state({ authPolicy: auth([route("local", ["bearer"]), route("quick", [])]) })).rows, "auth")).toMatchObject({ value: "Bearer", tone: "warn" });
    expect(row(activityOf(state({ authPolicy: auth([], false) })).rows, "auth")).toMatchObject({ value: "No authentication", tone: "warn" });
  });
  it("says checking, not nothing, before the gateway has answered", () => {
    const a = activityOf(state({ policy: undefined, operations: undefined, oauth: undefined, gatewayApprovals: undefined }));
    for (const id of ["mode", "running", "decisions"] as const) expect(row(a.rows, id).value, id).toBe("Checking…");
  });
  it("says nothing is waiting only once every source has answered; plans are not expected without a folder", () => {
    const read = { gatewayApprovals: [], oauth: { pendingConsents: 0 } as never, telegram: { counts: { pending: 0 } } as never };
    const value = (over: Parameters<typeof state>[0]) => row(activityOf(state({ ...read, ...over })).rows, "decisions").value;
    expect(value({})).toBe("Checking…");
    expect(value({ plans: [], telegram: undefined })).toBe("Checking…");
    expect(value({ plans: [] })).toBe("Nothing waiting");
    const me = { ...coord().windows[0]!, workspaceIdentity: null };
    expect(value({ snapshot: snap({ coordination: coord({ windows: [me] }) }) })).toBe("Nothing waiting");
  });
  it("does not say nothing is waiting when a source could not be read", () => {
    const a = activityOf(state({ gatewayApprovals: [], oauthError: "down" }));
    expect(row(a.rows, "decisions").value).toBe("Unknown");
  });
  it("counts decisions from every source and links to the first that has one", () => {
    const a = activityOf(state({ gatewayApprovals: [], plans: [{ status: "in_review", archived: false }, { status: "in_review", archived: true }] as never }));
    expect(row(a.rows, "decisions")).toMatchObject({ value: "1 request", detail: "1 plan to review", route: "plans", tone: "warn" });
  });
  it("opens the filtered tab for running work and pending approvals", () => {
    const a = activityOf(state({ gatewayApprovals: [{ approvalId: "a", tool: "execute", principal: "p", createdAt: 0 }] as never }));
    expect(row(a.rows, "decisions")).toMatchObject({ route: "operations", action: "ui.operation.tab", target: "approvals" });
    expect(row(a.rows, "running")).toMatchObject({ route: "operations", action: "ui.operation.tab", target: "running" });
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
    const tab = find.find((e) => e.id.startsWith("subagent."))!;
    expect(tab.trail).toEqual(["Work", "Subagent"]);
    expect(tab.title).not.toContain("/");
  });
});
