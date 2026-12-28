// Synthetic call-history fixtures. No real data: every id, tool and caller here is made up for the tests.
import type { TraceCall, TraceView } from "../../src/ui/trace-feed.js";

export function traceCall(o: Partial<TraceCall> = {}): TraceCall {
  return {
    firstSeq: 10, spanId: "sp-00000000000000000000000000000001", traceId: "tr-1", parentOperationId: null, operationId: "op-1", tool: "read_file", category: "read",
    principal: "alice", clientName: null, ingress: "local-http", workspace: "ws-a", generation: 1, agentId: null, attempt: null, startedMs: 1_000, finishedMs: 1_050, status: "completed",
    outcome: "ok", approval: "none", mode: null, durationMs: 50, summary: "read_file", input: { state: "captured", bytes: 20 }, output: { state: "captured", bytes: 300 },
    delivery: "not_tracked", lastSeq: 12, epoch: 1, resourceId: null, ...o,
  };
}

export function traceView(o: Partial<TraceView> = {}): TraceView {
  return {
    stream: "live", paused: false, newCount: 0, scope: "workspace", text: "", status: "all", rows: [], total: 0, counts: { all: 0, running: 0, failed: 0, denied: 0 },
    hasMore: false, hasNewer: false, loaded: true, tab: "overview", excerpts: {}, ...o,
  };
}
