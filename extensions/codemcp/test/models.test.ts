import { describe, expect, it } from "vitest";
import type { HelloResult } from "@codemcp/protocol";
import type { CoordinationView } from "../src/ui/coordination.js";
import type { Snapshot } from "../src/ui/status.js";
import { workNodes, agentNodes, browserProviderNodes, activityNodes, browserHealth, cloudflareNamedHealth, diagnosticsChecks, diagnosticsNodes, diagnosticsText, fallbacks, gatewayHealth, healthWord, mcpNodes, memoryNodes, nativeHealth, openaiHealth, redactReport, skillNodes, tunnelNodes, workspaceHealth, workspaceNodes, type AgentRow, type AuditRow, type GatewayInfo, type Node, type UiState } from "../src/ui/models.js";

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
const flat = (n: Node[]): Node[] => n.flatMap((x) => [x, ...flat(x.children ?? [])]);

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
    const cf = (over: object) => ({ namedEnabled: true, hasNamedToken: true, named: { configured: true, state: "running" as const, hostname: "x.example.com" }, quick: { configured: false }, ...over });
    expect(cloudflareNamedHealth(cf({})).health).toBe("connected");
    expect(cloudflareNamedHealth(cf({ named: { configured: true, state: "restarting" } })).health).toBe("degraded");
    expect(cloudflareNamedHealth(cf({ namedEnabled: false, hasNamedToken: false })).health).toBe("notConfigured");
  });
});

describe("tree models", () => {
  it("workspace view marks the holder, this window and a disconnected host", () => {
    const n = workspaceNodes(snap({ coordination: view({ state: "active", role: "other", holderLabel: "b", windows: [
      { windowId: "me", label: "a", editor: "e", environment: "local", workspaceIdentity: "w1", isHolder: false, hostConnected: true },
      { windowId: "w2", label: "b", editor: "e", environment: "wsl+Debian", workspaceIdentity: "w2", isHolder: true, hostConnected: false },
    ] }) }));
    expect(n.map((x) => x.label)).toEqual(["Active workspace", "○ a (this window)", "● b"]);
    expect(n[2]!.health).toBe("degraded");
    expect(n[2]!.description).toContain("host disconnected");
    expect(n[0]!.health).toBe("inactive");
  });
  it("blocked handoff shows its reason", () => {
    const n = workspaceNodes(snap({ coordination: view({ state: "blocked", blockedReason: "unfinishedWrite" }) }));
    expect(n.find((x) => x.id === "ws.blocked")!.description).toContain("unfinishedWrite");
  });
  it("mcp view shows real facts, loopback only, and errors in metrics", () => {
    const n = flat(mcpNodes(snap(), info()));
    expect(n.find((x) => x.id === "mcp.bind")!.description).toContain("127.0.0.1:5000");
    expect(n.find((x) => x.id === "mcp.tools")!.description).toBe("33");
    expect(n.find((x) => x.id === "mcp.metrics")!.description).toContain("2 not ok");
    expect(n.find((x) => x.id === "mcp.browser")!.health).toBe("inactive");
    const none = mcpNodes(snap(), undefined, "timed out");
    expect(none.find((x) => x.id === "mcp.info")!.description).toContain("timed out");
  });
  it("tunnels view: three separate tunnels each with auth posture; secrets are never shown", () => {
    const n = tunnelNodes(snap({ openai: { enabled: true, tunnelId: "tun_123", hasCredential: true, state: "connected" }, cloudflare: { namedEnabled: false, hasNamedToken: true, named: { configured: false }, quick: { configured: true, state: "running", url: "https://x.trycloudflare.com" } } }));
    expect(n.map((x) => x.id)).toEqual(["tun.openai", "tun.cfnamed", "tun.cfquick"]);
    expect(flat(n).filter((x) => x.label === "Origin authentication")).toHaveLength(3);
    expect(flat(n).find((x) => x.id === "tun.cfquick.auth")!.health).toBe("degraded");
    expect(n[2]!.description).toContain("anyone with the URL");
    expect(JSON.stringify(n)).not.toMatch(/sk-|Bearer|token":/);
    expect(n[0]!.context).toBe("tun.openai.on");
    expect(n[1]!.context).toBe("tun.cfnamed.off");
  });
  it("agents form a parent/child tree with elapsed time and a cancel context only while active", () => {
    const rows: AgentRow[] = [
      { agentId: "agent-a", state: "working", provider: "chatgpt-web", createdAtUnixMs: 1_000_000 - 90_000 },
      { agentId: "agent-b", state: "completed", provider: "chatgpt-web", parentId: "agent-a", createdAtUnixMs: 1_000_000 - 60_000, updatedAtUnixMs: 1_000_000 - 30_000 },
      { agentId: "agent-c", state: "interrupted", provider: "chatgpt-web", parentId: "gone" },
    ];
    const n = agentNodes(rows, 1_000_000);
    expect(n.map((x) => x.label)).toEqual(["agent-a", "agent-c"]);
    expect(n[0]!.description).toContain("1m 30s");
    expect(n[0]!.context).toBe("agent.active");
    expect(n[0]!.children![0]!.description).toContain("30s");
    expect(n[0]!.children![0]!.context).toBe("agent.done");
    expect(n[1]!.health).toBe("blocked");
    expect(agentNodes([], 0)[0]!.label).toBe("No chat tasks");
    expect(agentNodes(undefined, 0, "no host")[0]!.description).toContain("no host");
  });
  it("chat tasks say who must act, show the privacy mode and the attempt, and offer revival only where a new conversation can start", () => {
    const rows: AgentRow[] = [
      { agentId: "t-wait", state: "needs_user_action", provider: "claude-chat", chatMode: "incognito-chat" },
      { agentId: "t-login", state: "awaiting_login", provider: "chatgpt-web" },
      { agentId: "t-reply", state: "idle", provider: "chatgpt-web", chatMode: "regular", attempt: 2 },
      { agentId: "t-int", state: "interrupted", provider: "chatgpt-web", resumable: true },
      { agentId: "t-blocked", state: "provider_blocked", provider: "claude-chat", resumable: false, statusMessage: "blocked" },
      { agentId: "t-done", state: "completed", provider: "chatgpt-web" },
    ];
    const n = agentNodes(rows, 10);
    const by = (id: string) => n.find((x) => x.label === id)!;
    expect(by("t-wait").description).toContain("waiting for you");
    expect(by("t-wait").description).toContain("Incognito");
    expect(by("t-wait").context).toBe("agent.waiting");
    expect(by("t-login").context).toBe("agent.waiting agent.login");
    expect(by("t-reply").description).toContain("ORDINARY chat");
    expect(by("t-reply").description).toContain("attempt 2");
    expect(by("t-reply").context).toBe("agent.reply");
    expect(by("t-int").context).toBe("agent.done agent.revivable");
    expect(by("t-blocked").context).toBe("agent.done");
    expect(by("t-blocked").tooltip).toContain("nothing was started");
    expect(by("t-blocked").health).toBe("blocked");
    expect(by("t-done").description).not.toContain("attempt");
  });
  it("browser and providers show backend states, honest provider status and when it was last verified", () => {
    const browser = { backend: "integrated", externalEnabled: false, adapters: [{ adapter: "integrated", state: "available" }, { adapter: "external", state: "disabled", reason: "off until you choose a browser" }], sessions: [] };
    const providers = [
      { id: "chatgpt-web", name: "ChatGPT Web", status: "connected_verified", lastVerifiedAt: 1_000_000 - 60_000 },
      { id: "claude-chat", name: "Claude Chat", status: "unknown_stale", lastVerifiedAt: null, loginTabOpen: true },
    ];
    const n = browserProviderNodes(browser, providers, 1_000_000);
    expect(n[0]!.children!.map((c) => c.description)).toEqual(["connected · available", "inactive · disabled: off until you choose a browser"]);
    expect(n[1]!.description).toContain("connected (verified)");
    expect(n[1]!.description).toContain("last verified 1m");
    expect(n[1]!.context).toContain("bp.provider.idle");
    expect(n[2]!.description).toContain("never verified");
    expect(n[2]!.context).toContain("bp.provider.tab");
    expect(n[2]!.health).toBe("degraded");
    expect(browserProviderNodes(undefined, undefined, 0, "no gateway")[0]!.description).toContain("no gateway");
  });
  it("reviews and experiments show verdict inputs, honest modes and measured labels", () => {
    expect(workNodes(undefined, "no host")[0]!.description).toContain("no host");
    expect(workNodes({ reviews: [], experiments: [] })[0]!.label).toBe("No reviews or experiments");
    const n = workNodes({
      reviews: [{ id: "review-1", description: "working tree against head", head: "abc1234567", mode: "static-only", counts: { P0: 1, P1: 0, P2: 2, P3: 0 }, reviewers: { started: 0, collected: 0, failed: 0 } }, { id: "review-2", description: "commit HEAD", head: null, mode: "model-assisted", counts: { P2: 1 }, reviewers: { started: 2, collected: 1, failed: 1 } }],
      experiments: [{ id: "exp-1", name: "parser speed", metric: { name: "ms", direction: "min" }, baseSha: "abc1234567", environment: { platform: "win32", cpus: 8 }, labels: [{ label: "baseline", state: "complete", measured: 5, expected: 5, median: 102.345678, cv: 0.021, patchFiles: 0 }, { label: "bad", state: "failed", reason: "timed out", measured: 1, expected: 5, median: null, cv: null, patchFiles: 1 }] }],
    });
    expect(n[0]).toMatchObject({ label: "review-1", health: "blocked" });
    expect(n[0]!.description).toContain("static-only · P0:1 P1:0 P2:2 P3:0");
    expect(n[0]!.tooltip).toContain("no model reviewed");
    expect(n[1]!.health).toBe("inactive");
    expect(n[1]!.tooltip).toContain("2 started, 1 collected, 1 failed");
    expect(n[2]!.children![0]!.description).toContain("complete · 5/5 measured · median 102.3 · variation 2.1% · baseline");
    expect(n[2]!.children![1]).toMatchObject({ health: "blocked", tooltip: "timed out" });
  });
  it("activity filters by principal/tool/outcome and marks failures", () => {
    const audit: AuditRow[] = [
      { seq: 3, atUnixMs: 3, tool: "read_file", category: "read", principal: "alice", generation: 1, approval: "none", outcome: "ok", durationMs: 4 },
      { seq: 2, atUnixMs: 2, tool: "run_command", category: "execute", principal: "bob", generation: 1, approval: "denied", outcome: "ApprovalDenied", durationMs: 900 },
    ];
    const all = activityNodes(audit, { pending: [], history: [] }, { text: "" }, 10);
    expect(all.filter((x) => x.id.startsWith("act.") && /^act\.\d+$/.test(x.id))).toHaveLength(2);
    const bob = activityNodes(audit, { pending: [], history: [] }, { text: "BOB" }, 10);
    expect(bob.filter((x) => /^act\.\d+$/.test(x.id)).map((x) => x.label)).toEqual(["run_command"]);
    expect(bob.find((x) => x.id === "act.filter")).toBeDefined();
    expect(bob.find((x) => x.id === "act.2")!.health).toBe("blocked");
    expect(activityNodes(audit, { pending: [], history: [] }, { text: "zzz" }, 10).find((x) => x.id === "act.empty")!.label).toBe("No matching activity");
    const q = activityNodes(audit, { pending: [{ tool: "edit_file", principal: "alice", sinceUnixMs: 5 }], history: [{ atUnixMs: 1, tool: "write_file", category: "write", principal: "alice", result: "deny" }] }, { text: "" }, 10_005);
    expect(q[0]!.description).toContain("1 waiting");
    expect(q[0]!.children![0]!.description).toContain("waiting 10s");
    expect(q[1]!.children![0]!.health).toBe("blocked");
  });
  it("skills and memory show real inventory and honest unavailability", () => {
    const sk = skillNodes([{ name: "deploy", description: "d", scope: "project", location: ".github/skills/deploy", shadows: ["personal"], userInvocable: false, disableModelInvocation: true }], [{ location: ".github/skills/bad", reason: "no frontmatter" }]);
    expect(sk[0]!.description).toContain("hides personal");
    expect(sk[0]!.description).toContain("manual only");
    expect(sk[1]!.description).toContain("not loaded");
    expect(skillNodes(undefined)[0]!.health).toBe("degraded");
    const mem = memoryNodes([{ id: "1", scope: "workspace", kind: "fact", text: "a\n  b", source: "mcp", principal: "x", confidence: 0.5, verified: false, createdAtUnixMs: 1 }]);
    expect(mem[0]!.label).toBe("a b");
    expect(mem[0]!.description).toContain("unverified");
    expect(memoryNodes(undefined)[0]!.health).toBe("unsupported");
  });
});

describe("diagnostics", () => {
  it("lists host location, ipc, gateway, native, mcp, tunnels, trust and API detection", () => {
    const names = diagnosticsChecks(state({ features: { remoteName: "wsl", appName: "Cursor", uiKind: "desktop", trusted: false, api: { integratedBrowser: "absent", languageModelTools: "present" } } })).map((c) => c.name);
    for (const n of ["Editor", "Workspace host", "Native module", "Gateway IPC", "MCP endpoint", "Active workspace", "Workspace trust", "OpenAI tunnel", "Cloudflare Named Tunnel", "Browser tools", "Editor API: integratedBrowser", "Editor API: languageModelTools"]) expect(names, n).toContain(n);
    const trust = diagnosticsChecks(state({ features: { remoteName: undefined, appName: "x", uiKind: "desktop", trusted: false, api: {} } })).find((c) => c.name === "Workspace trust")!;
    expect(trust.health).toBe("blocked");
  });
  it("explains fallbacks only for what is actually degraded", () => {
    const bad = state({ snapshot: snap({ companion: { state: "connected", hello: hello({ state: "unavailable", reason: "x" }) } }), info: info({ browser: { backend: "external", external: { state: "unavailable", reason: "none" }, sessions: 0 } }) });
    const fb = fallbacks(diagnosticsChecks(bad));
    expect(fb.join(" ")).toContain("memory and chat tasks");
    expect(fb.join(" ")).toContain("browser tools return an explicit error");
    expect(fallbacks(diagnosticsChecks(state()))).toEqual([expect.stringContaining("Integrated Browser is reached through the editor")]);
    expect(diagnosticsNodes(bad).some((x) => x.id === "dx.fallbacks")).toBe(true);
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

describe("accessibility and theming of every node", () => {
  it("has a non-empty label, a codicon, and only theme-token colors (no raw colors) in every view", () => {
    const all = [
      ...workspaceNodes(snap({ coordination: view({ state: "active", role: "holder", windows: [{ windowId: "me", label: "a", editor: "e", environment: "local", workspaceIdentity: "w", isHolder: true, hostConnected: true }] }) })),
      ...mcpNodes(snap(), info()),
      ...tunnelNodes(snap({ openai: { enabled: true, tunnelId: "t", hasCredential: true, state: "reconnecting" } })),
      ...agentNodes([{ agentId: "a", state: "working", provider: "chatgpt-web" }], 1),
      ...activityNodes([{ seq: 1, atUnixMs: 1, tool: "x", category: "read", principal: "p", generation: 1, approval: "none", outcome: "NotActive", durationMs: 1 }], { pending: [{ tool: "t", principal: "p", sinceUnixMs: 1 }], history: [] }, { text: "" }, 2),
      ...skillNodes([]), ...memoryNodes([]), ...diagnosticsNodes(state()),
    ];
    const nodes = flat(all);
    expect(nodes.length).toBeGreaterThan(30);
    for (const n of nodes) {
      expect(n.label.trim().length, n.id).toBeGreaterThan(0);
      expect(n.icon, n.id).toMatch(/^[a-z][a-z0-9~-]*$/);
      if (n.color) expect(n.color, n.id).toMatch(/^[a-z]+(\.[A-Za-z]+)+$/);
      // state is never conveyed by color alone: a health node carries the word in its description (agents carry their state name)
      if (n.health && !n.id.startsWith("ag.")) expect(n.description, n.id).toMatch(/connected|degraded|blocked|inactive|unsupported|not configured/);
    }
    const ids = nodes.map((n) => n.id);
    expect(new Set(ids).size, "tree item ids are unique").toBe(ids.length);
  });
});
