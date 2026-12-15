// Gateway payloads for the agent backends tests (test doubles: the shapes of `managed.status` backends and `managed.endpoint.*`).
import { AGENT, STATUS } from "./managed.js";

export const WEB_BACKEND = {
  id: "chatgpt-web", family: "chatgpt-web", kind: "web", terms: { grade: "restricted", needsAcknowledge: true }, scopeCeiling: ["read", "write", "execute"],
  enabled: true, ready: true, readiness: [{ id: "signedIn", ok: true, detail: "signed in" }], lastCheckedMs: 9_940_000, capacity: 2, running: 1, queued: 0,
  config: { connectorName: "My ChatGPT connector", connectorAppId: null, adapter: "integrated", userDataDir: "", maxAgents: 2 },
};
/** The other two browser backends: same settings, own values (their connector name defaults to CodeMCP). */
export const CLAUDE_BACKEND = { ...WEB_BACKEND, id: "claude-web", family: "claude-web", config: { connectorName: "CodeMCP", connectorAppId: null, adapter: "installed", userDataDir: "C:/profiles/claude", maxAgents: 1 } };
export const GEMINI_BACKEND = { ...WEB_BACKEND, id: "gemini-web", family: "gemini-web", enabled: false, ready: false, scopeCeiling: ["read"], config: { connectorName: "", connectorAppId: "app_1", adapter: "integrated", userDataDir: "", maxAgents: 1 } };
export const API_BACKEND = {
  id: "model-api", family: "model-api", kind: "native", terms: { grade: "api", needsAcknowledge: false }, scopeCeiling: ["read"],
  enabled: true, ready: false, readiness: [{ id: "accounts", ok: false, detail: "no endpoint has a usable account" }], lastCheckedMs: null, capacity: 4, running: 0, queued: 1, config: {},
};
export const CORE = { routingOrder: ["model-api", "chatgpt-web"], routingSpillover: true, claimGuard: true, pathDeny: ["secrets/**"], fanoutMode: "auto" };
export const MULTI = { ...STATUS, config: { ...STATUS.config, ...CORE }, backends: [WEB_BACKEND, API_BACKEND] };

export const HEALTHY = { label: "main", maxConcurrent: 4, hasKey: true, health: { state: "healthy", inFlight: 1 } };
export const COOLING = { label: "spare", maxConcurrent: 2, hasKey: true, health: { state: "cooling", until: 10_120_000, inFlight: 0 } };
export const NOKEY = { label: "later", maxConcurrent: 2, hasKey: false, health: { state: "healthy", inFlight: 0 } };
export const MODEL = { id: "gpt-x", source: "discovered", contextWindow: 200_000, maxOutput: 8000, capabilities: { tools: true, images: true } };
export const MANUAL = { id: "local-7b", source: "manual", capabilities: { tools: false } };
export const ENDPOINT = { id: "openai", label: "OpenAI", family: "openai-chat", baseUrl: "https://api.example.com/v1", headers: [{ name: "X-Org", hasSecret: true }], accounts: [HEALTHY, COOLING], models: [MODEL, MANUAL], timeoutMs: 120_000 };
export const ENDPOINTS = {
  endpoints: [ENDPOINT],
  policy: { workloads: { light: [], coding: [{ endpoint: "openai", model: "gpt-x", effort: "high" }, { endpoint: "openai", model: "local-7b" }], reasoning: [], multimodal: [] }, defaultEffort: "medium" },
  scopeCeiling: ["read"], enabled: true, budget: { maxTurns: 30, maxWallSeconds: 900 },
};
export const NO_ENDPOINTS = { endpoints: [], policy: { workloads: { light: [], coding: [], reasoning: [], multimodal: [] } }, scopeCeiling: ["read"], enabled: false, budget: {} };

const usage = (over: Record<string, unknown> = {}) => ({ requests: 3, inputTokens: 12_000, outputTokens: 800, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 100, toolCalls: 5, latencyMs: 4000, ...over });
/** An API agent whose first attempt on a model API failed and whose second ran on the browser backend (a failover), with one sub-agent. */
export const FAILOVER_AGENT = {
  ...AGENT, id: "magent-0010", rootId: "magent-0010", backend: "chatgpt-web", candidates: ["model-api", "chatgpt-web"], policySummary: "read only; not under secrets/**", progress: { hasCheckpoint: true, reasoning: ["Reading"] },
  attempt: 2, attempts: [
    { attempt: 1, backend: "model-api", state: "failed", startedMs: 9_900_000, route: { endpoint: "openai", account: "main", model: "gpt-x", effort: "high" }, usage: usage() },
    { attempt: 2, backend: "chatgpt-web", state: "working", startedMs: 9_950_000, route: null, usage: null },
  ],
};
export const CHILD_AGENT = { ...AGENT, id: "magent-0011", parentId: "magent-0010", rootId: "magent-0010", depth: 1, backend: "model-api", summary: "child task", attempts: [{ attempt: 1, backend: "model-api", state: "working", startedMs: 9_960_000, route: { endpoint: "openai", account: "spare", model: "local-7b", effort: null }, usage: usage({ requests: 1 }) }] };
