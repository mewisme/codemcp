// Builders for the state the sidebar and the Control Center are derived from.
import type { HelloResult } from "@codemcp/protocol";
import type { CoordinationView } from "../../src/ui/coordination.js";
import type { AgentRow, GatewayInfo, OperationView, OperationsFacts, PolicyFacts, AccountRow, UiState } from "../../src/ui/models.js";
import type { Snapshot } from "../../src/ui/status.js";

export const NOW = 10_000_000;
export const hello = (native: HelloResult["native"] = { state: "loaded", version: "0.1.0" }): HelloResult => ({ componentVersion: "0.1.0", protocolVersion: 1, remoteName: null, platform: "win32", arch: "x64", native });
export const coord = (over: Partial<CoordinationView> = {}): CoordinationView => ({
  state: "active", role: "holder", holderLabel: "demo", generation: 1, blockedReason: null, youId: "me",
  windows: [{ windowId: "me", label: "demo", editor: "Code", environment: "local", workspaceIdentity: "w1", isHolder: true, hostConnected: true }], ...over,
});
export const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  componentVersion: "0.1.0", protocolVersion: 1, windowInstanceId: "me",
  companion: { state: "connected", hello: hello() },
  link: { state: "attached", owner: true, gatewayVersion: "0.1.0", pid: 7 }, coordination: coord(),
  openai: { enabled: false, tunnelId: "", hasCredential: false },
  cloudflare: { namedEnabled: false, hasNamedToken: false, named: { configured: false }, quick: { configured: false } },
  localHttp: { enabled: false, actual: { enabled: false, url: null, error: null } }, ...over,
});
export const info = (over: Partial<GatewayInfo> = {}): GatewayInfo => ({ version: "0.1.0", protocolVersion: 1, uptimeMs: 65_000, mcpVersions: ["2026-07-28"], transports: ["streamable-http (loopback)"], bindAddress: "127.0.0.1:5000", toolCount: 33, metrics: { total: 10, errors: 2, byOutcome: { ok: 8, NotActive: 2 } }, browser: { backend: "integrated", external: { state: "disabled" }, sessions: 0 }, ...over });
export const provider = (over: Partial<AccountRow> = {}): AccountRow => ({ id: "chatgpt-web", chat: true, name: "ChatGPT Web", status: "not_connected", lastVerifiedAt: null, privacyMode: "temporary-chat-unpersonalized", ttlMs: 3_600_000, ...over });
export const task = (over: Partial<AgentRow> = {}): AgentRow => ({ agentId: "agent-1", state: "needs_user_action", provider: "chatgpt-web", promptPreview: "Summarise the open pull requests", createdAtUnixMs: NOW - 120_000, updatedAtUnixMs: NOW - 60_000, attempt: 1, ...over });
export const state = (over: Partial<UiState> = {}): UiState => ({
  snapshot: snap(), info: info(),
  browser: { backend: "integrated", externalEnabled: false, adapters: [{ adapter: "integrated", state: "available" }, { adapter: "external", state: "disabled", reason: "off until you choose a browser" }], sessions: [] },
  accounts: [provider(), provider({ id: "claude-web", name: "Claude Web" }), provider({ id: "gemini-web", name: "Gemini Web", chat: false })], agents: [], work: { reviews: [], experiments: [] }, skills: { list: [], problems: [] }, memory: [],
  approvals: { pending: [], history: [] }, features: { remoteName: undefined, appName: "Visual Studio Code", uiKind: "desktop", trusted: true, api: { integratedBrowser: "absent" } }, now: NOW, ...over,
});

export const operation = (over: Partial<OperationView> = {}): OperationView => ({
  id: "op-1", kind: "process", tool: "run_command", summary: "npm test", principal: "alice", ingress: "http", workspace: "demo", generation: 1,
  startedAt: NOW - 125_000, updatedAt: NOW - 1000, durationMs: 124_000, state: "running", effectful: true, blocking: true, cancellable: true, terminable: true, owner: "mcp", ...over,
});

const MODES = [
  { id: "read_only", label: "Read Only", description: "MCP clients can read and search. Anything that changes something is refused." },
  { id: "ask", label: "Ask for Approval", description: "Reads run. Every change, command, web action and control asks you first." },
  { id: "auto_execute", label: "Auto Execute", description: "Commands and test runs start without asking. Edits, web actions and control still ask." },
  { id: "trusted_workspace", label: "Trusted Workspace", description: "Reads, edits, commands and test runs start without asking. Web actions and control still ask." },
  { id: "full_control", label: "Full Control", description: "Nothing asks first." },
];
const MATRIX: Record<string, Record<string, string>> = {
  read_only: { read: "allow", write: "deny", execute: "deny", network: "deny", control: "deny" },
  ask: { read: "allow", write: "ask", execute: "ask", network: "ask", control: "ask" },
  auto_execute: { read: "allow", write: "ask", execute: "auto", network: "ask", control: "ask" },
  trusted_workspace: { read: "allow", write: "auto", execute: "auto", network: "ask", control: "ask" },
  full_control: { read: "allow", write: "auto", execute: "auto", network: "auto", control: "auto" },
};
export const policy = (mode = "ask"): PolicyFacts => ({
  mode, label: MODES.find((m) => m.id === mode)!.label, default: "ask", modes: MODES, matrix: MATRIX, effective: MATRIX[mode]!,
  restrictions: ["Sign-in and the scopes of each connection apply in every mode.", "Credential files and other protected paths are still refused."], workspace: "demo",
});

export const operations = (items: OperationView[] = [operation()], over: Partial<OperationsFacts> = {}): OperationsFacts => ({
  items, counts: { running: items.filter((i) => ["running", "pending", "cancel_requested", "terminating"].includes(i.state)).length, blocking: items.filter((i) => i.blocking).length, unknown: items.filter((i) => i.state === "unknown").length, total: items.length },
  quiescing: false, hostAnswered: true, blockers: items.filter((i) => i.blocking), canDeactivate: !items.some((i) => i.blocking), ...over,
});
