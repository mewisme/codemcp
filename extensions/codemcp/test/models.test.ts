import { describe, expect, it } from "vitest";
import type { HelloResult } from "@codemcp/protocol";
import type { CoordinationView } from "../src/ui/coordination.js";
import type { Snapshot } from "../src/ui/status.js";
import { browserHealth, cloudflareNamedHealth, cloudflareQuickHealth, localHttpHealth, diagnosticsChecks, diagnosticsText, fallbacks, gatewayHealth, healthWord, nativeHealth, openaiHealth, redactReport, workspaceHealth, type GatewayInfo, type UiState } from "../src/ui/models.js";

const hello = (native: HelloResult["native"]): HelloResult => ({ componentVersion: "0.1.0", protocolVersion: 1, remoteName: null, platform: "win32", arch: "x64", native });
const view = (over: Partial<CoordinationView> = {}): CoordinationView => ({ state: "none", role: "nobody", holderLabel: null, generation: 0, blockedReason: null, windows: [], youId: "me", ...over });
const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  componentVersion: "0.1.0", protocolVersion: 1, windowInstanceId: "me",
  companion: { state: "connected", hello: hello({ state: "loaded", version: "0.1.0" }) },
  link: { state: "attached", owner: true, gatewayVersion: "0.1.0", pid: 1 }, coordination: view(),
  openai: { enabled: false, tunnelId: "", hasCredential: false }, cloudflare: { namedEnabled: false, hasNamedToken: false, named: { configured: false }, quick: { configured: false } }, ...over,
});
const info = (over: Partial<GatewayInfo> = {}): GatewayInfo => ({ version: "0.1.0", protocolVersion: 1, uptimeMs: 65_000, mcpVersions: ["2026-07-28", "2025-11-25"], transports: ["streamable-http (loopback)"], bindAddress: "127.0.0.1:5000", toolCount: 33, metrics: { total: 10, errors: 2, byOutcome: { ok: 8, NotActive: 2 } }, browser: { backend: "integrated", external: { state: "disabled" }, sessions: 1 }, ...over });
const state = (over: Partial<UiState> = {}): UiState => ({ snapshot: snap(), info: info(), approvals: { pending: [], history: [] }, features: { remoteName: undefined, appName: "Visual Studio Code", uiKind: "desktop", trusted: true, api: { integratedBrowser: "absent" } }, now: 1_000_000, ...over });

describe("health words are never healthier than reality", () => {
  it("covers all six distinct states for the components that can be in them", () => {
    expect(gatewayHealth(snap({ link: { state: "failed", reason: "x" } })).health).toBe("blocked");
    expect(gatewayHealth(snap({ link: { state: "reconnecting", attempt: 1, reason: "x" } })).health).toBe("degraded");
    expect(gatewayHealth(snap({ link: { state: "stopped" } })).health).toBe("inactive");
    expect(gatewayHealth(snap()).health).toBe("connected");
    expect(openaiHealth({ enabled: false, tunnelId: "", hasCredential: false }).health).toBe("notConfigured");
    expect(browserHealth(info({ browser: { backend: "external", external: { state: "unavailable", reason: "none" }, sessions: 0 } })).health).toBe("unsupported");
    expect(browserHealth(info({ browser: { backend: "integrated", external: { state: "disabled" }, sessions: 0 } })).health).toBe("inactive");
    expect(new Set(["connected", "degraded", "blocked", "inactive", "unsupported", "notConfigured"].map((h) => healthWord(h as never))).size).toBe(6);
  });
  it("workspace: holder connected, other inactive, blocked blocked, unknown degraded", () => {
    expect(workspaceHealth(snap({ coordination: view({ state: "active", role: "holder" }) })).health).toBe("connected");
    expect(workspaceHealth(snap({ coordination: view({ state: "active", role: "other", holderLabel: "b" }) })).health).toBe("inactive");
    expect(workspaceHealth(snap({ coordination: view({ state: "blocked", blockedReason: "holderLost" }) })).health).toBe("blocked");
    expect(workspaceHealth(snap({ coordination: view({ state: "unknown" }) })).health).toBe("degraded");
    expect(workspaceHealth(snap({ coordination: view({ state: "none" }) })).health).toBe("inactive");
  });
  it("a missing native module is degraded and says what still works", () => {
    const h = nativeHealth(snap({ companion: { state: "connected", hello: hello({ state: "unavailable", reason: "no build" }) } }));
    expect(h.health).toBe("degraded");
    expect(h.detail).toContain("still work");
  });
  it("tunnels: configured-but-disabled is inactive; enabled+blocker is blocked; rejected key is blocked; reconnecting is degraded", () => {
    expect(openaiHealth({ enabled: false, tunnelId: "t", hasCredential: true }).health).toBe("inactive");
    expect(openaiHealth({ enabled: true, tunnelId: "t", hasCredential: false, blocker: "missing key" }).health).toBe("blocked");
    expect(openaiHealth({ enabled: true, tunnelId: "t", hasCredential: true, state: "authFailed", rejectedStatus: 401 }).health).toBe("blocked");
    expect(openaiHealth({ enabled: true, tunnelId: "t", hasCredential: true, state: "reconnecting", nextRetryMs: 2000 }).health).toBe("degraded");
    expect(openaiHealth({ enabled: true, tunnelId: "t", hasCredential: true, state: "connected" }).health).toBe("connected");
    const cf = (over: object) => ({ namedEnabled: true, hasNamedToken: true, named: { configured: true, state: "ready" as const, routesReady: true, hostname: "x.example.com" }, quick: { configured: false }, ...over });
    expect(cloudflareNamedHealth(cf({})).health).toBe("connected");
    for (const state of ["connecting", "retrying", "waiting_for_remote_config", "stopping"] as const) expect(cloudflareNamedHealth(cf({ named: { configured: true, state } })).health, state).toBe("degraded");
    const waiting = cloudflareNamedHealth(cf({ named: { configured: true, state: "waiting_for_remote_config" } }));
    expect(waiting.detail).toContain("waiting for route");
    expect(waiting.detail).toContain("Dashboard");
    expect(cloudflareNamedHealth(cf({ named: { configured: true, state: "ready", routesReady: false } })).health).toBe("degraded");
    expect(cloudflareNamedHealth(cf({ named: { configured: true, state: "auth_failed", lastError: "token refused" } }))).toMatchObject({ health: "blocked" });
    expect(cloudflareNamedHealth(cf({ named: { configured: true, state: "failed", lastError: "gave up" } })).detail).toContain("gave up");
    expect(cloudflareNamedHealth(cf({ named: { configured: true, state: "stopped" } })).health).toBe("inactive");
    expect(cloudflareNamedHealth(cf({ stale: true })).detail).toContain("last known");
    expect(cloudflareQuickHealth({ namedEnabled: false, hasNamedToken: false, named: { configured: false }, quick: { configured: true, state: "ready", routesReady: true, url: "https://x.trycloudflare.com" } }).health).toBe("connected");
    expect(cloudflareNamedHealth(cf({ namedEnabled: false, hasNamedToken: false })).health).toBe("notConfigured");
  });
});
describe("Local MCP HTTP health", () => {
  it("off is a normal state, never an error", () => {
    const off = diagnosticsChecks(state({ snapshot: snap({ localHttp: { enabled: false, actual: { enabled: false, url: null, error: null } } }), info: info({ bindAddress: null, transports: [], localHttp: { enabled: false, url: null, error: null } }) })).find((c) => c.name === "MCP endpoint")!;
    expect(off.health).toBe("inactive");
    expect(off.detail).toMatch(/^Off/);
  });
  it("on is connected; a refused start is blocked; a pending start is degraded", () => {
    const on = { enabled: true, url: "http://127.0.0.1:5000/mcp", error: null };
    expect(localHttpHealth(snap({ localHttp: { enabled: true, actual: on } }), info()).health).toBe("connected");
    expect(localHttpHealth(snap({ localHttp: { enabled: true, actual: { enabled: false, url: null, error: "port busy" } } }), undefined)).toMatchObject({ health: "blocked" });
    expect(localHttpHealth(snap({ localHttp: { enabled: true, stale: true } }), undefined).health).toBe("degraded");
  });
});
describe("diagnostics", () => {
  it("lists host location, ipc, gateway, native, mcp, tunnels, trust and API detection", () => {
    const names = diagnosticsChecks(state({ features: { remoteName: "wsl", appName: "Visual Studio Code", uiKind: "desktop", trusted: false, api: { integratedBrowser: "absent" } } })).map((c) => c.name);
    for (const n of ["Editor", "Workspace host", "Native module", "Gateway IPC", "MCP endpoint", "Active workspace", "Workspace trust", "OpenAI tunnel", "Cloudflare Named Tunnel", "Browser tools", "Editor API: integratedBrowser"]) expect(names, n).toContain(n);
    const trust = diagnosticsChecks(state({ features: { remoteName: undefined, appName: "x", uiKind: "desktop", trusted: false, api: {} } })).find((c) => c.name === "Workspace trust")!;
    expect(trust.health).toBe("blocked");
  });
  it("explains fallbacks only for what is actually degraded", () => {
    const bad = state({ snapshot: snap({ companion: { state: "connected", hello: hello({ state: "unavailable", reason: "x" }) } }), info: info({ browser: { backend: "external", external: { state: "unavailable", reason: "none" }, sessions: 0 } }) });
    const fb = fallbacks(diagnosticsChecks(bad));
    expect(fb.join(" ")).toContain("memory and chat tasks");
    expect(fb.join(" ")).toContain("browser tools return an explicit error");
    expect(fallbacks(diagnosticsChecks(state({ features: { remoteName: undefined, appName: "Visual Studio Code", uiKind: "desktop", trusted: true, api: { integratedBrowser: "present" } } })))).toEqual([]);
    expect(fallbacks(diagnosticsChecks(state()))).toEqual([expect.stringContaining("Integrated Browser is reached through VS Code")]);
  });
  it("the copied report keeps its lines but never carries paths, URL queries or token-like strings", () => {
    const st = state({ snapshot: snap({ link: { state: "failed", reason: "cannot start C:\\Users\\mew\\AppData\\codemcp\\gateway.exe token=abcdefghijklmnopqrstuvwxyz0123456789ABCDEF at https://x.example.com/p?secret=1#frag" } }) });
    const t = diagnosticsText(st);
    expect(t.split("\n").length).toBeGreaterThan(8);
    expect(t).not.toMatch(/mew|AppData|secret=|frag|abcdefghijklmnopqrstuvwxyz/);
    expect(t).toContain("<path>");
    expect(t).toContain("https://x.example.com");
    expect(t).not.toContain("example.com/p");
    expect(redactReport("a\nb")).toBe("a\nb");
  });
});
