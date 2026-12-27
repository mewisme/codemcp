// Gateway payloads for the subagent tests: the shapes of `subagent.status`, `subagent.runs` and `subagent.run`.
import { parseRun, parseRunDetail, parseSubagentStatus, type Run, type RunDetail, type SubagentStatus } from "../../src/ui/subagent.js";

export const RUN_ID_A = `sub-${"a".repeat(32)}`;
export const RUN_ID_B = `sub-${"b".repeat(32)}`;
export const RUN = {
  runId: RUN_ID_A, title: "Review the parser", state: "running", principal: "alice", workload: "coding", scopes: ["read"],
  route: { endpoint: "openai", account: "main", model: "gpt-x", effort: "high" },
  budget: { maxTurns: 30, maxToolCalls: 100, maxTokens: 1_000_000, maxWallSeconds: 1200 },
  usage: { requests: 3, inputTokens: 12_000, outputTokens: 800, cacheReadTokens: 200, cacheWriteTokens: 0, reasoningTokens: 100, toolCalls: 5 },
  progress: "Reading files", reason: null, createdAtMs: 9_900_000, startedAtMs: 9_910_000, finishedAtMs: null,
};
export const DETAIL = { ...RUN, result: null, detail: null, events: [{ atMs: 9_910_000, kind: "started", note: "" }] };
export const STATUS = {
  enabled: true, fault: null, readiness: "ready", running: 1, queued: 0, maxQueued: 16,
  config: { enabled: true, scopeCeiling: ["read"], budget: { ...RUN.budget }, maxRunning: 4, pathDeny: ["secrets/**"] },
  limits: { budget: { maxTurns: 500, maxToolCalls: 2000, maxTokens: 50_000_000, maxWallSeconds: 21_600 }, maxRunning: 4 },
};

export const run = (over: Record<string, unknown> = {}): Run => parseRun({ ...RUN, ...over })!;
export const detail = (over: Record<string, unknown> = {}): RunDetail => parseRunDetail({ ...DETAIL, ...over })!;
export const status = (over: Record<string, unknown> = {}): SubagentStatus => parseSubagentStatus({ ...STATUS, ...over })!;
