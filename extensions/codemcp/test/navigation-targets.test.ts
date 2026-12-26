import { describe, expect, it } from "vitest";
import { activityOf } from "../src/ui/presentation/activity-status.js";
import type { Row } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf } from "../src/ui/presentation/pages.js";
import { sidebarModel, inspectSection } from "../src/ui/presentation/sidebar.js";
import { diagnostics } from "../src/ui/presentation/system-pages.js";
import type { UiState } from "../src/ui/models.js";
import { snap, state } from "./support/ui-state.js";

const overviewRow = (st: UiState, id: string): Row => pageOf("overview", st, freshView()).blocks.flatMap((b) => (b.t === "rows" ? b.items : [])).find((r) => r.id === id)!;
const tunnel: NonNullable<Parameters<typeof snap>[0]> = { openai: { enabled: true, hasCredential: true, tunnelId: "tunnel_demo", state: "authFailed" } };

describe("overview channel rows", () => {
  it("open their own channel's tab", () => {
    const st = state({ snapshot: snap(tunnel) });
    expect(overviewRow(st, "local").go).toMatchObject({ action: "ui.connections.tab", target: "local" });
    expect(overviewRow(st, "openai").go).toMatchObject({ action: "ui.connections.tab", target: "openai" });
  });
  it("does not call a stale Local listener ready", () => {
    const st = state({ snapshot: snap({ localHttp: { enabled: true, stale: true, actual: { enabled: true, url: "http://127.0.0.1:1/mcp", error: null } } }) });
    expect(overviewRow(st, "local").status).toMatchObject({ tone: "warn" });
  });
});

describe("deep links", () => {
  const decisions = (patch: Partial<UiState>) => activityOf(state({ gatewayApprovals: [], ...patch })).rows.find((r) => r.id === "decisions");
  it("opens the tab that holds the pending request", () => {
    expect(decisions({ oauth: { pendingConsents: 1 } as never })).toMatchObject({ route: "authentication", action: "ui.auth.tab", target: "requests" });
    expect(decisions({ telegram: { counts: { pending: 1 } } as never })).toMatchObject({ route: "telegram", action: "ui.telegram.tab", target: "pairing" });
  });
  it("manages connections from the overview tab, not the last one viewed", () => {
    const link = activityOf(state()).rows.find((r) => r.section)!.section!.link;
    expect(link).toMatchObject({ route: "connections", action: "ui.connections.tab", target: "overview" });
  });
  it("opens the sidebar Authentication row on the requests when one waits", () => {
    const openArgs = (pendingConsents: number) => {
      const model = sidebarModel(state({ oauth: { pendingConsents } as never }));
      const row = inspectSection(model, "workspace").find((r) => r.id === "ws.connections")!;
      return (row as Extract<typeof row, { command: unknown }>).command.args;
    };
    expect(openArgs(1)).toEqual(["authentication", "requests"]);
    expect(openArgs(0)).toEqual(["authentication"]);
  });
});

describe("diagnostics headline", () => {
  it("does not turn the core red for a failing optional service", () => {
    const head = diagnostics(state({ snapshot: snap(tunnel) })).find((b) => b.t === "status")!;
    expect(head.t === "status" && head.status.tone).toBe("ok");
    expect(head.t === "status" && head.text).toContain("OpenAI");
  });
});
