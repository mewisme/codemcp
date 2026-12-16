// Builders for work plans as the plan store answers them, and an in-memory store that follows the contract's compare-and-swap
// rules closely enough to test the editor side (read, history, comments, lint, status, user_edit, approve, reject, purge).
import { ProtocolError } from "@codemcp/protocol";
import type { PlanDetail, PlanSession, PlanSummary } from "../../src/ui/plans.js";
import { parseLedger, parsePlanRead } from "../../src/ui/plans.js";
import { NOW } from "./ui-state.js";

export const PLAN_A = "plan-0123456789ab";
export const PLAN_B = "plan-ba9876543210";
export const SHA = (c: string): string => `sha256:${c.repeat(64)}`;

export const summary = (over: Partial<PlanSummary> = {}): PlanSummary => ({
  planId: PLAN_A, title: "Add plan mode", status: "draft", archived: false, revision: 1, ledgerVersion: 1, approved: null, hasNewerDraft: false, progress: null, submittedSessionHandle: null,
  createdBy: "chatgpt", createdAtUnixMs: NOW - 600_000, updatedAtUnixMs: NOW - 60_000, ...over,
});

export const LEDGER_JSON = {
  goal: { text: "Ship plans", successCriteria: ["a human approves"] },
  constraints: { fixed: ["no self approval"], userSet: [] },
  lockedDecisions: [{ id: "d1", decision: "Use SQLite", why: "private per workspace", rejectedAlternatives: ["repo files"], source: "agent-reported" }, { id: "d2", decision: "Human approves", why: "safety", rejectedAlternatives: [], source: "user" }],
  openItems: [{ id: "o1", text: "How many revisions?", blocking: true, recommendedDefault: "50" }, { id: "o2", text: "Naming", blocking: false }],
  assumptions: [{ text: "one workspace", tag: "I" }],
  risks: [{ risk: "stale plan", mitigation: "CAS" }],
  sources: [{ url: "https://example.com/a", readOn: "2026-12-16", supports: "design", tag: "W" }],
  steps: [
    { id: "s1", title: "Store", dependsOn: [], parallelizable: false, acceptanceCriteria: ["tests"], verification: [{ type: "test", value: "cargo test" }] },
    { id: "s2", title: "UI", dependsOn: ["s1"], parallelizable: false, acceptanceCriteria: [], verification: [] },
  ],
};

export const readJson = (over: { summary?: Partial<PlanSummary>; revision?: number; body?: string; ledgerVersion?: number; bodyHash?: string; ledgerHash?: string; createdAtUnixMs?: number } = {}): Record<string, unknown> => {
  const body = over.body ?? "# Plan\n\n## 1. Goal\nShip it.\n";
  return {
    plan: summary({ revision: over.revision ?? 1, ...(over.summary ?? {}) }), revision: over.revision ?? 1, body, bodyHash: over.bodyHash ?? SHA("a"), bodyBytes: Buffer.byteLength(body, "utf8"),
    ledgerVersion: over.ledgerVersion ?? 1, ledger: LEDGER_JSON, ledgerHash: over.ledgerHash ?? SHA("b"), author: "chatgpt", createdAtUnixMs: over.createdAtUnixMs ?? NOW - 60_000,
  };
};

export const detail = (over: Parameters<typeof readJson>[0] = {}, extra: Partial<PlanDetail> = {}): PlanDetail => {
  const read = parsePlanRead(readJson(over))!;
  return {
    read, history: { revisions: [{ revision: 1, bodyHash: SHA("a"), author: "chatgpt", createdAtUnixMs: NOW - 600_000 }], ledgerVersions: [{ version: 1, ledgerHash: SHA("b"), author: "chatgpt", createdAtUnixMs: NOW - 600_000 }], events: [{ kind: "created", at: NOW - 600_000, actor: "chatgpt", detail: "" }] },
    comments: [{ commentId: "c1", revision: 1, text: "please shorten", author: "user", createdAtUnixMs: NOW - 30_000, resolved: false }],
    lint: { errors: [], warnings: [{ code: "step_no_verification", message: "step s2 has no verification" }], ok: true },
    status: { locked: 2, open: 2, blocking: 1, next: "How many revisions?", line: "Locked: 2 | Open: 2 (blocking: 1) | Next: How many revisions?" },
    ...extra,
  };
};

export const session = (over: Partial<PlanSession> = {}): PlanSession => ({
  handle: "h-0123456789abcdef", principal: "chatgpt", transport: "openai-tunnel", workspace: "ws1:0123456789abcdef0123456789abcdef", state: "planning", main: true, stamped: true,
  enteredAtUnixMs: NOW - 120_000, lastSeenUnixMs: NOW - 10_000, idleExpiresAtUnixMs: NOW + 3_600_000, ...over,
});

/** A plan store with the compare-and-swap rules the editor relies on. `calls` records every call in order. */
export function fakeStore(initial: { body?: string; status?: PlanSummary["status"]; handle?: string | null } = {}) {
  let revision = 1;
  let body = initial.body ?? "# Plan\n\n## 1. Goal\nShip it.\n";
  let status = initial.status ?? "in_review";
  let at = NOW - 60_000;
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  const head = (): Record<string, unknown> => readJson({ revision, body, bodyHash: SHA(String(revision % 10)), createdAtUnixMs: at, summary: { status, submittedSessionHandle: status === "in_review" ? (initial.handle ?? null) : null } });
  const call = (method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    calls.push({ method, args });
    switch (method) {
      case "read": return Promise.resolve(head());
      case "user_edit":
        if (args["expectedRevision"] !== revision) return Promise.reject(new ProtocolError("Conflict", `stale: head is revision ${revision}`));
        revision += 1; body = String(args["body"]); at += 1000; status = "draft";
        return Promise.resolve(head());
      case "approve":
        if (args["bodyRevision"] !== revision || args["bodyHash"] !== SHA(String(revision % 10))) return Promise.reject(new ProtocolError("Conflict", "the plan changed since it was submitted; review again"));
        status = "approved";
        return Promise.resolve({ ok: true });
      case "reject": status = "draft"; return Promise.resolve({ ok: true });
      case "history": return Promise.resolve({ revisions: [], ledgerVersions: [], events: [] });
      case "comments": return Promise.resolve({ comments: [] });
      case "lint": return Promise.resolve({ errors: [], warnings: [], ok: true });
      case "status": return Promise.resolve({ locked: 1, open: 0, blocking: 0, next: "", line: "Locked: 1 | Open: 0 (blocking: 0) | Next: " });
      default: return Promise.resolve({});
    }
  };
  return {
    call, calls,
    /** An agent (or another editor) wrote a newer revision. */
    agentWrites(text: string): void { revision += 1; body = text; at += 1000; status = "draft"; },
    /** An agent submitted the plan again for review. */
    submit(): void { status = "in_review"; },
    status: () => status,
    revision: () => revision,
  };
}

export { parseLedger };
