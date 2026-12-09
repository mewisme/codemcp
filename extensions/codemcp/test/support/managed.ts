// Gateway payloads for the managed-agents tests (test doubles: shapes of the `managed.*` and `agents.managed.*` contract).
export const READY_ITEMS = [
  { id: "enabled", ok: true, detail: "managed ChatGPT Web agents are on" },
  { id: "storage", ok: true, detail: "the managed agent database is open" },
  { id: "browser", ok: true, detail: "Integrated Browser is available" },
  { id: "signedIn", ok: true, detail: "signed in" },
  { id: "connector", ok: true, detail: "connector verified" },
];
export const CONFIG = { enabled: true, termsAcknowledgedMs: 5, connectorName: "CodeMCP", connectorAppId: null, adapter: "integrated", maxAgents: 2, responseGraceMs: 8000, noCompletionGraceMs: 30000, userDataDir: null, chromePath: null };
export const STATUS = { enabled: true, config: CONFIG, ready: true, readiness: READY_ITEMS, lastCheckedMs: 9_940_000, agents: { running: 1, queued: 0, total: 3 }, limits: { maxAgents: 2, maxAgentsLimit: 4 } };
export const OFF = { ...STATUS, enabled: false, config: { ...CONFIG, enabled: false, connectorName: "" }, ready: false, readiness: [{ id: "enabled", ok: false, detail: "managed ChatGPT Web agents are off" }, { id: "storage", ok: true, detail: "open" }, { id: "browser", ok: false, detail: "not checked yet: use Check" }, { id: "signedIn", ok: false, detail: "not checked yet: use Check" }, { id: "connector", ok: false, detail: "not checked yet: use Check" }], lastCheckedMs: null, agents: { running: 0, queued: 0, total: 0 } };
export const RESULT = { turn: 1, status: "completed", summary: "Found 3 issues", resultMarkdown: "# Report\n- one\n- two", provenance: "child-attested", provenanceNote: "Reported by the delegated agent itself; the gateway has not verified it.", attempt: 1, at: 9_900_000 };
export const AGENT = {
  id: "magent-0001", parentId: null, rootId: "magent-0001", depth: 0, backend: "chatgpt-web", kind: "chat", state: "working", attempt: 1, generation: 1, attemptGeneration: 1, turn: 1, revision: 4,
  summary: "Audit the build scripts", scopes: ["read", "execute"], progress: { hasCheckpoint: true, checkpointRevision: 2, reasoning: ["Reading package.json", "Listing scripts"] },
  lastCompletedResponseMs: 9_950_000, statusReason: null, result: null, resultHistory: [], createdMs: 9_000_000, updatedMs: 9_990_000, lastActivityMs: 9_990_000,
  controller: "oauth:abc", workspaceIdentity: "w1", agentId: "magent-0001", provider: "chatgpt-web", managed: true,
  claimedVia: { atMs: 9_100_000, via: "openai-tunnel" }, lastVisibleReply: { text: "I will now do <b>the thing</b>", atMs: 9_980_000, untrusted: true, note: "x" },
  journal: { facts: 2, recent: [{ kind: "decision", text: "use npm", attempt: 1, atMs: 9_500_000 }] }, events: [{ atMs: 9_100_000, note: "claimed" }],
};
export const agent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...AGENT, ...over });
