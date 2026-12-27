// Shared state fixtures for the visual scripts: parts of the shown state that cannot be reached on demand (a failed run, a failing
// machine, a long call history). They are passed to harness.setFixture and go through the same rendering code as real data.
import planData from "./plans-fixture.json" with { type: "json" };

export const NOW = Date.now();
export const tcall = (i) => { const tool = ["read_file", "search_text", "run_command", "edit_file", "git_status"][i % 5]; const status = i === 2 ? "denied" : i === 7 ? "failed" : "completed"; return { firstSeq: 100 - i, spanId: `sp-${String(i).padStart(32, "0")}`, traceId: "tr-fx", parentOperationId: null, operationId: status === "denied" ? null : `op-${i}`, tool, category: ["read", "read", "execute", "write", "read"][i % 5], principal: ["chatgpt-connector", "claude-desktop"][i % 2], clientName: null, ingress: "local-http", workspace: status === "denied" ? null : "ws-fx", generation: 1, agentId: null, attempt: null, startedMs: NOW - i * 45_000, finishedMs: NOW - i * 45_000 + 120, status, outcome: status === "completed" ? "ok" : status === "denied" ? "ApprovalDenied" : "Conflict", approval: i % 5 === 2 || i % 5 === 3 ? "once" : "none", mode: null, durationMs: 120 + i * 7, summary: tool, input: { state: "redacted", bytes: 80 }, output: { state: status === "denied" ? "not_applicable" : "captured", bytes: 900 }, delivery: "not_tracked", lastSeq: 120 - i, epoch: 1 }; };
export const trace = { stream: "live", paused: false, newCount: 0, scope: "workspace", text: "", status: "all", rows: Array.from({ length: 14 }, (_, i) => tcall(i)), total: 14, counts: { all: 14, running: 0, failed: 1, denied: 1 }, hasMore: false, loaded: true, tab: "overview", excerpts: {}, health: { available: true, state: "ok", calls: 14, events: 42, indexBytes: 65536, payloadBytes: 40960, policy: { mode: "safe_full", debugExpiresMs: null, ttlDays: 30, maxBytes: 268435456, maxCalls: 50000, maxPayloadBytes: 262144 } } };

// ---- subagent runs and model endpoints: the parsed shapes of src/ui/subagent.ts and src/ui/model-api.ts ----------------------
const BUDGET = { maxTurns: 30, maxToolCalls: 100, maxTokens: 1_000_000, maxWallSeconds: 1200 };
export const runId = (i) => `sub-${String(i + 1).padStart(32, "0")}`;
const RUN_ROUTE = { endpoint: "fixture-anthropic", account: "main", model: "fixture-model-a", effort: "high" };
const mkRun = (i, state, title, extra = {}) => {
  const createdAtMs = NOW - (i + 1) * 7 * 60_000;
  const started = state !== "queued";
  return {
    runId: runId(i), title, state, principal: ["chatgpt-connector", "claude-desktop", "cursor-agent"][i % 3], workload: ["coding", "light", "reasoning", "multimodal"][i % 4], scopes: i % 3 === 1 ? ["read", "write"] : ["read"],
    route: started ? RUN_ROUTE : null, budget: BUDGET,
    usage: started ? { requests: 3 + i, inputTokens: 18_400 + i * 2_100, outputTokens: 2_300 + i * 90, cacheReadTokens: 9_000, cacheWriteTokens: 0, reasoningTokens: 640, toolCalls: 5 + i * 2 } : { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, toolCalls: 0 },
    progress: "", reason: "", createdAtMs, startedAtMs: started ? createdAtMs + 4_000 : null, finishedAtMs: state === "queued" || state === "running" ? null : createdAtMs + 95_000, ...extra,
  };
};
/** One run in every state, an approval waiting for the second one (see richGatewayApprovals), and titles that must wrap or are missing. */
export const richRuns = {
  runs: [
    mkRun(0, "running", "Review the retry logic in the sync client", { progress: "Reading retry.ts and its two callers" }),
    mkRun(1, "running", "Cập nhật tài liệu hướng dẫn cài đặt, giữ nguyên các mục “Fixed” và “Security”"),
    mkRun(2, "queued", "Compare the two caching strategies"),
    mkRun(3, "completed", "List what blocks the release"),
    mkRun(4, "failed", "Triage the flaky macOS test and propose the smallest fix, with the file and line", { reason: "provider_auth" }),
    mkRun(5, "failed", "Summarise every module of the repository", { reason: "budget_exhausted" }),
    mkRun(6, "cancelled", "Draft release notes", { reason: "cancelled" }),
    mkRun(7, "interrupted", "Rename the config loader", { reason: "workspace_changed" }),
    mkRun(8, "unknown", "Apply the formatter to the generated files", { reason: "tool_fate_unknown" }),
    mkRun(9, "completed", ""),
  ],
  dropped: 0,
};
/** The details of one run; `text` is what a model would have reported. */
export const runDetail = (run, text = null) => ({
  ...run, result: text === null ? null : { text, truncated: false }, detail: run.state === "failed" ? "The provider refused the key (401)." : "",
  events: [{ atMs: run.createdAtMs, kind: "queued", note: "" }, ...(run.startedAtMs === null ? [] : [{ atMs: run.startedAtMs, kind: "started", note: "fixture-anthropic / fixture-model-a" }, { atMs: run.startedAtMs + 20_000, kind: "tool_call", note: "read_file" }])],
});
/** `subagent.status` as the page gets it. */
export const subagentStatus = (readiness, extra = {}) => ({
  enabled: readiness !== "off" && readiness !== "fault", fault: null, readiness, running: 0, queued: 0, maxQueued: 16,
  limits: { budget: { maxTurns: 500, maxToolCalls: 2000, maxTokens: 50_000_000, maxWallSeconds: 21_600 }, maxRunning: 4 }, ...extra,
  config: { enabled: readiness !== "off" && readiness !== "fault", scopeCeiling: ["read"], budget: BUDGET, maxRunning: 4, pathDeny: [], ...extra.config },
});
export const richSubagent = subagentStatus("ready", { running: 2, queued: 1, config: { scopeCeiling: ["read", "write"], pathDeny: ["secrets/**", "**/.env*"] } });

const discovery = (state, extra = {}) => ({ state, fetchedAtMs: state === "never" ? null : NOW - 40 * 60_000, expiresAtMs: null, refreshing: false, errorClass: "", message: "", modelCount: state === "never" ? null : 2, ...extra });
const account = (label, state, extra = {}) => ({ label, maxConcurrent: 2, hasKey: true, health: { state, untilMs: null, reason: "", inFlight: 0 }, discovery: discovery("fresh"), ...extra });
const model = (id, extra = {}) => ({ id, source: "discovered", contextWindow: 200_000, maxOutput: 64_000, capabilities: { tools: true, images: true, thinking: true }, effort: { support: "levels", levels: ["low", "medium", "high"], from: "provider" }, accounts: ["main"], ...extra });
const endpoint = (id, label, state, extra = {}) => ({ id, revision: "r1", creationId: `c-${id}`, label, family: "anthropic", baseUrl: `https://${id}.example.invalid/v1`, anthropicVersion: "2023-06-01", template: null, state, headers: [], accounts: [], models: [], timeoutMs: 120_000, ...extra });
const routes = (coding = []) => ({ light: [], coding, reasoning: [], multimodal: [] });
/** `model.endpoint.list` with nothing configured. */
export const noEndpoints = { endpoints: [], templates: [], routing: { revision: 0, maxRefs: 8, workloads: routes(), defaultEffortIncompatible: [] }, workloads: routes(), defaultEffort: null, fault: null };
export const richEndpoints = {
  ...noEndpoints, defaultEffort: "medium",
  endpoints: [
    endpoint("fixture-anthropic", "Fixture Anthropic", "ready", { headers: [{ name: "x-team", hasSecret: true }], accounts: [account("main", "healthy", { health: { state: "healthy", untilMs: null, reason: "", inFlight: 1 } }), account("spare", "cooling", { health: { state: "cooling", untilMs: NOW + 90_000, reason: "", inFlight: 0 } })], models: [model("fixture-model-a"), model("fixture-model-with-a-rather-long-identifier-2028-12", { source: "manual", contextWindow: null, maxOutput: null, capabilities: { tools: null, images: null, thinking: null }, effort: { support: "unknown", levels: [], from: null } })] }),
    endpoint("fixture-openai", "Cổng OpenAI thử nghiệm (nội bộ)", "delivered", { family: "openai-chat", accounts: [account("main", "disabled", { health: { state: "disabled", untilMs: null, reason: "invalid key", inFlight: 0 }, discovery: discovery("failed", { errorClass: "auth", message: "invalid fixture key", modelCount: null }) })] }),
    endpoint("fixture-nokey", "No key yet", "noKey", { family: "openai-responses", accounts: [account("main", "nokey", { hasKey: false, discovery: discovery("never") })] }),
  ],
  workloads: routes([{ endpoint: "fixture-anthropic", model: "fixture-model-a", effort: "high" }, { endpoint: "fixture-openai", model: "fixture-gone", effort: null }]),
  routing: { revision: 3, maxRefs: 8, defaultEffortIncompatible: [], workloads: routes([
    { endpoint: "fixture-anthropic", model: "fixture-model-a", effort: "high", effectiveEffort: "high", effortStatus: "ok", routeStatus: "ok" },
    { endpoint: "fixture-openai", model: "fixture-gone", effort: null, effectiveEffort: null, effortStatus: "auto", routeStatus: "noAccess" },
  ]) },
};
export const fx = { subagent: richSubagent, subagentRuns: richRuns };

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Rich fixtures: enough rows on every page for the tables to show sorting, filters, pages and row actions. Every list is built by a
// deterministic generator (no Math.random; times are fixed offsets from NOW), every name is made up and every path is a project-relative
// example. Shapes follow UiState in extensions/codemcp/src/ui/models.ts and the types it imports.
// ---------------------------------------------------------------------------------------------------------------------------------------------
const at = (a, i) => a[i % a.length];
const pad = (n, w = 3) => String(n).padStart(w, "0");
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const CALLERS = ["chatgpt-connector", "claude-desktop", "cursor-agent", "gemini-cli", "local-script", "Trợ lý mã nguồn (Claude)"];
const TOOLS = [
  ["read_file", "read"], ["search_text", "read"], ["run_command", "execute"], ["edit_file", "write"], ["git_status", "read"], ["git_commit", "write"],
  ["list_directory", "read"], ["run_tests", "execute"], ["browser_navigate", "network"], ["web_fetch", "network"], ["execute", "execute"], ["subagent_start", "control"],
];
const SUMMARIES = [
  "read src/ui/presentation/pages.ts",
  "search “TODO” in crates/gateway/src (214 matches)",
  "pnpm run build:ts",
  "edit extensions/codemcp/src/webview/control-center/tables/grid-block.tsx: +18 −4",
  "git status",
  "commit: fix(ui): keep the selected row when the table reloads",
  "list docs/development",
  "cargo test -p codemcp-gateway --test ingress telegram:: -- --nocapture",
  "navigate https://example.com/docs/getting-started",
  "fetch https://example.org/changelog.json",
  "tính tổng số dòng trong thư mục tests/",
  "start subagent run: kiểm tra lại logic thử lại trong ứng dụng đồng bộ",
];
const STATUSES = ["completed", "completed", "completed", "completed", "failed", "completed", "denied", "completed", "cancelled", "completed", "completed", "unknown", "running"];
const CAPTURE_IN = ["captured", "redacted", "captured", "omitted_sensitive", "captured", "disabled_by_policy"];

/** One trace call. `i` = 0 is the newest. */
export const bigCall = (i) => {
  const [tool, category] = at(TOOLS, i * 5 + (i >> 2));
  const status = i === 0 ? "running" : at(STATUSES, i + (i >> 3));
  const open = status === "running" || status === "awaiting_approval";
  const startedMs = NOW - i * 41_000 - (i % 7) * 9_000;
  const duration = open ? null : 40 + ((i * 197) % 9_000) + (i % 13 === 0 ? 120_000 : 0);
  const inState = at(CAPTURE_IN, i);
  const outcome = status === "completed" ? "ok" : status === "failed" ? at(["Conflict", "Timeout", "InvalidParams"], i) : status === "denied" ? "ApprovalDenied" : status === "cancelled" ? "Cancelled" : status === "unknown" ? "Unknown" : null;
  return {
    firstSeq: 900 - i, spanId: `sp-${pad(i, 32)}`, traceId: `tr-rich-${pad(i >> 3, 4)}`, parentOperationId: i % 9 === 3 ? `op-call-${pad(i + 1)}` : null,
    operationId: status === "denied" ? null : `op-call-${pad(i)}`, tool, category, principal: at(CALLERS, i * 3 + (i >> 1)), clientName: null, ingress: at(["local-http", "openai-tunnel", "cloudflare-named", "local"], i),
    workspace: status === "denied" ? null : "ws-main", generation: 1, agentId: i % 11 === 4 ? runId(i % 5) : null, attempt: i % 11 === 4 ? 1 : null,
    startedMs, finishedMs: duration === null ? null : startedMs + duration, status, outcome,
    approval: category === "execute" || category === "write" ? at(["once", "session", "none"], i) : "none", mode: null, durationMs: duration,
    summary: at(SUMMARIES, i * 5 + (i >> 2)),
    input: { state: inState, bytes: inState === "disabled_by_policy" ? null : 80 + (i * 53) % 4_000 },
    output: { state: open ? "unavailable" : status === "denied" ? "not_applicable" : status === "failed" ? "partially_captured" : "captured", bytes: open || status === "denied" ? null : 300 + (i * 311) % 60_000 },
    delivery: "not_tracked", lastSeq: 920 - i, epoch: 1, resourceId: tool === "run_command" && i % 4 === 0 ? `proc-${pad(i)}` : null,
  };
};

const traceCounts = (rows, total) => ({ all: total, running: rows.filter((r) => r.status === "running" || r.status === "awaiting_approval").length, failed: rows.filter((r) => r.status === "failed").length, denied: rows.filter((r) => r.status === "denied").length });
const bigRows = Array.from({ length: 72 }, (_, i) => bigCall(i));
const bigHealth = { available: true, state: "ok", calls: 1284, events: 5130, indexBytes: 6_400_000, payloadBytes: 31_000_000, head: 1284, epoch: 1, aclVerified: true, policy: { mode: "safe_full", debugExpiresMs: null, ttlDays: 30, maxBytes: 268_435_456, maxCalls: 50_000, maxPayloadBytes: 262_144 } };
export const bigTrace = { stream: "live", paused: false, newCount: 0, scope: "workspace", text: "", status: "all", rows: bigRows, total: 1284, counts: traceCounts(bigRows, 1284), hasMore: true, loaded: true, tab: "overview", excerpts: {}, health: bigHealth };

/** The same history with one call chosen: its details (overview tab) and stored input/output. */
export const bigTraceSelected = (() => {
  const call = bigRows[4];
  const child = bigCall(5);
  return {
    ...bigTrace, selected: call.spanId, tab: "input",
    detail: {
      call,
      events: [
        { seq: 1, type: "received", atMs: call.startedMs, status: "received", detail: null },
        { seq: 2, type: "approval", atMs: call.startedMs + 400, status: "awaiting_approval", detail: { result: "allowOnce" } },
        { seq: 3, type: "dispatched", atMs: call.startedMs + 900, status: "dispatched", detail: null },
        { seq: 4, type: "finished", atMs: call.finishedMs, status: call.status, detail: { outcome: call.outcome } },
      ],
      payloads: [{ kind: "input", state: "redacted", bytes: 412, originalBytes: 430, redactions: 2 }, { kind: "output", state: "captured", bytes: 5_120, originalBytes: 5_120, redactions: 0 }],
      children: [child],
    },
    excerpts: {
      input: { text: JSON.stringify({ command: "pnpm run build:ts", cwd: "extensions/codemcp", timeoutMs: 120000, env: { TOKEN: "[masked]" } }, null, 2), truncated: false, state: "redacted", totalBytes: 412, originalBytes: 430, redactions: 2 },
      output: { text: "tsc -b\nesbuild bundle: dist/extension.js 1.9 MB\nDone in 7.4 s\n".repeat(6), truncated: true, state: "captured", totalBytes: 5_120, originalBytes: 5_120, redactions: 0 },
    },
  };
})();

// ---- operations and logs ---------------------------------------------------------------------------------------------------------------------
const OP_KINDS = ["call", "process", "test", "debug", "browser", "subagent", "eval_kernel", "eval_cell", "asset"];
const OP_STATES = ["running", "completed", "completed", "failed", "pending", "completed", "cancelled", "cancel_requested", "completed", "terminating", "unknown", "reconciled", "completed", "running"];
const OP_SUMMARY = {
  call: ["read_file src/ui/models.ts", "edit_file crates/gateway/src/hub.rs", "git_status", "search_text “AccountRow”"],
  process: ["pnpm run build", "cargo clippy --workspace -- -D warnings", "node scripts/verify-vsix.mjs"],
  test: ["vitest extensions/codemcp/test/presentation-store.test.ts", "cargo test -p codemcp-oauth"],
  debug: ["Debug session: attach to the gateway (port 9229)"],
  browser: ["Camoufox: https://example.com/login"],
  subagent: ["Tóm tắt các pull request đang mở và liệt kê điều gì chặn bản phát hành", "Review the retry logic in the sync client and propose a fix"],
  eval_kernel: ["Python kernel ek-0123456789abcdef"],
  eval_cell: ["import pandas as pd; df.describe()"],
  asset: ["Download bun 1.4.5 (windows-x64)"],
};
export const opView = (i) => {
  const kind = at(OP_KINDS, i * 3 + (i >> 2));
  const state = at(OP_STATES, i + (i >> 3));
  const terminal = ["completed", "failed", "cancelled", "reconciled"].includes(state);
  const startedAt = NOW - (i + 1) * 3 * MIN - (i % 5) * 20_000;
  const durationMs = terminal ? 900 + ((i * 7919) % 400_000) : (NOW - startedAt);
  const list = OP_SUMMARY[kind];
  return {
    id: `op-${kind.replace("_", "-")}-${pad(i)}`, kind, tool: kind === "call" ? at(["read_file", "edit_file", "git_status", "search_text"], i) : kind === "process" ? "run_command" : kind === "test" ? "run_tests" : kind === "subagent" ? "subagent_start" : kind,
    summary: at(list, i), principal: at(CALLERS, i + 1), ingress: at(["http", "openai-tunnel", "cloudflare-named", "cloudflare-quick", "local"], i), workspace: "ws-main", generation: 1,
    parentId: kind === "process" && i % 2 === 0 ? `op-call-${pad(i)}` : null, startedAt, updatedAt: startedAt + durationMs, durationMs, state,
    effectful: kind === "process" || kind === "call" && i % 4 === 1, blocking: !terminal && state !== "unknown" ? kind !== "browser" : state === "unknown",
    cancellable: !terminal && kind !== "asset", terminable: kind === "process" && !terminal, stopDisabledReason: kind === "asset" ? "Downloads finish on their own." : null,
    output: kind === "process" || kind === "test" ? { bytes: 4_000 + i * 9_100, complete: terminal, capped: i % 7 === 0, state: terminal ? "complete" : "writing" } : null,
    owner: kind === "debug" || kind === "browser" && i % 2 === 0 ? "user" : "gateway", outcome: terminal ? (state === "completed" ? "completed" : state) : null, confirmed: terminal || state === "cancel_requested" ? state !== "failed" : null,
  };
};
const opItems = Array.from({ length: 36 }, (_, i) => opView(i));
export const richOperations = {
  items: opItems,
  counts: { running: opItems.filter((o) => o.state === "running" || o.state === "cancel_requested" || o.state === "terminating").length, blocking: opItems.filter((o) => o.blocking).length, unknown: opItems.filter((o) => o.state === "unknown").length, total: 41 },
  quiescing: false, hostAnswered: true, blockers: opItems.filter((o) => o.blocking).slice(0, 6), canDeactivate: false,
};

const LOG_TITLES = ["pnpm run build", "cargo test --workspace", "node scripts/verify-vsix.mjs", "python analyse.py --input data/sample.csv", "vitest run extensions/codemcp/test", "git log --oneline -n 50", "Cell 3: df.describe()", "npm audit --omit=dev", "cargo clippy -D warnings"];
const LOG_STATUS = ["exit code 0", "exit code 0", "exit code 1", "timed out", "exit code 0", "stopped by CodeMCP", "exit code 101"];
export const richLogs = {
  enabled: true, currentWorkspace: "ws-main", autoCleanup: true, retentionMs: 24 * HOUR, storage: { ok: true },
  logs: Array.from({ length: 30 }, (_, i) => {
    const source = at(["command", "process", "test", "eval", "command", "process"], i);
    const running = i === 0 || i === 7;
    const startedAt = NOW - (i + 1) * 17 * MIN;
    const endedAt = running ? undefined : startedAt + 2_000 + (i * 6_113) % 300_000;
    const op = opItems.find((o, k) => k === i && (o.kind === "process" || o.kind === "test"));
    return {
      id: `evc-${pad(i)}`, source, title: at(LOG_TITLES, i * 2 + (i >> 2)), ref: op ? op.id : undefined, operationId: `op-call-${pad(i)}`, generation: 1,
      workspace: i % 4 === 3 ? "ws-other-1" : i % 9 === 8 ? "ws-other-2" : "ws-main", state: running ? "running" : "ended", status: running ? undefined : at(LOG_STATUS, i),
      startedAt, endedAt, expiresAt: running ? undefined : endedAt + 24 * HOUR, bytes: 800 + (i * 48_271) % 3_900_000, capped: i % 8 === 5, droppedBytes: i % 8 === 5 ? 1_048_576 : 0, failed: i === 11,
    };
  }),
};

// ---- approvals, permissions ------------------------------------------------------------------------------------------------------------------
export const richApprovals = {
  pending: [{ tool: "run_command", principal: "cursor-agent", sinceUnixMs: NOW - 95_000 }, { tool: "edit_file", principal: "chatgpt-connector", sinceUnixMs: NOW - 40_000 }, { tool: "git_commit", principal: "Trợ lý mã nguồn (Claude)", sinceUnixMs: NOW - 12_000 }],
  history: Array.from({ length: 16 }, (_, i) => ({ atUnixMs: NOW - (i + 1) * 4 * MIN, tool: at(["run_command", "edit_file", "git_commit", "web_fetch", "browser_navigate"], i * 2), category: at(["execute", "write", "write", "network", "network"], i * 2), principal: at(CALLERS, i), result: at(["allowOnce", "allowSession", "deny", "expired", "refused", "allowOnce"], i) })),
};
export const richGatewayApprovals = Array.from({ length: 4 }, (_, i) => ({ approvalId: `ap-${pad(i + 1)}`, tool: at(["run_command", "edit_file", "git_commit", "web_fetch"], i), principal: at(CALLERS, i), ingress: at(["local-http", "openai-tunnel"], i), createdAt: NOW - (i + 1) * 20_000, expiresAt: NOW + 4 * MIN - i * 30_000, ...(i === 1 ? { agentId: runId(1) } : {}) }));

// ---- tools and data pages --------------------------------------------------------------------------------------------------------------------
const MEM_TEXT = [
  "The build uses pnpm and Rust 1.100; run the host suite before committing.",
  "Prefers small commits with a scope",
  "Tests that open a real window must run on display 1 only.",
  "Release notes are written in the user's words, never in terms of implementation. They are reviewed by Linh before the tag is pushed, and the changelog entry must be in the same commit as the version bump.",
  "Nhắn tin cho người dùng bằng tiếng Việt, ngắn gọn.",
  "The staging gateway listens on 127.0.0.1:8790 and uses a bearer token.",
  "Never change the permission mode from Telegram.",
  "Use `pnpm exec eslint integration-tests` before sending visual-test changes.",
];
export const richMemory = Array.from({ length: 20 }, (_, i) => ({
  id: `m${pad(i + 1, 2)}`, scope: i % 5 === 4 ? "user" : "workspace", kind: at(["fact", "preference", "decision", "reference"], i), text: at(MEM_TEXT, i * 3 + (i >> 1)), source: at(["user", "chatgpt-connector", "claude-desktop", "cursor-agent"], i),
  principal: at(["u", "p", "c"], i), confidence: at([1, 0.6, 0.85, 0.4], i), verified: i % 3 === 0, createdAtUnixMs: NOW - (i + 1) * 5 * HOUR,
}));
const SKILL_NAMES = ["release", "review-bugbot", "frontend-design", "shadcn", "measure-ci-speedups", "split-to-prs", "autopilot", "canvas", "wsl-docker-cleanup-compact", "create-rule", "statusline", "loop"];
export const richSkills = {
  list: SKILL_NAMES.map((name, i) => ({
    name, description: i % 3 === 0 ? "Cut a release: bump the version, write the changelog, run the gates, tag and verify the published build, then summarise what changed for the person who asked." : i % 3 === 1 ? "Review code changes and report findings by severity." : "Dùng khi cần tạo hoặc chỉnh sửa giao diện; giữ nguyên phong cách hiện có.",
    scope: i % 4 === 3 ? "personal" : "workspace", location: `${i % 4 === 3 ? "~/.agents" : ".github"}/skills/${name}/SKILL.md`, shadows: i === 4 ? [".claude/skills/measure-ci-speedups/SKILL.md"] : [], userInvocable: i % 5 !== 2, disableModelInvocation: i % 6 === 5,
  })),
  problems: [{ location: ".github/skills/broken/SKILL.md", reason: "the front matter has no description" }, { location: "~/.agents/skills/old/SKILL.md", reason: "the file is larger than 256 KiB" }],
};
const FILES = [["src/ui/presentation/pages.ts", "modify", 18, 4], ["crates/gateway/src/hub.rs", "modify", 42, 11], ["docs/guide/telegram.md", "create", 96, 0], ["src/old/legacy-page.ts", "delete", 0, 210], ["extensions/codemcp/package.json", "modify", 2, 2], ["integration-tests/visual/fixtures.mjs", "modify", 130, 6], ["README.md", "modify", 5, 1]];
export const richChanges = {
  records: 38, trackedFiles: 21, trackedLines: 4_380,
  recent: Array.from({ length: 16 }, (_, i) => ({
    id: `ch-${pad(i + 1)}`, operationId: `op-call-${pad(i)}`, tool: at(["edit_file", "write_file", "apply_patch", "rename_file"], i), at: NOW - (i + 1) * 6 * MIN, evidence: i % 4 === 3 ? "observed" : "verified", state: i % 7 === 6 ? "partial" : "applied", caller: at(CALLERS, i), ...(i % 5 === 2 ? { agentId: runId(1) } : {}),
    files: Array.from({ length: 1 + (i % 4) }, (_, k) => { const [path, kind, added, removed] = at(FILES, i + k * 2); return { root: 0, path, kind, added, removed, dirty: k === 0 && i % 3 === 0 ? true : false, saved: i % 3 !== 0, verified: i % 4 !== 3, tracked: k !== 1 }; }), ...(i % 6 === 5 ? { filesOmitted: 9 } : {}),
  })),
  drafts: Array.from({ length: 4 }, (_, i) => ({ id: `dr-${pad(i + 1)}`, caller: at(CALLERS, i), agent: i === 2 ? { agentId: runId(1), attempt: 1 } : null, root: 0, expiresInMs: (40 - i * 9) * MIN, files: 5 + i, selectedFiles: i === 1 ? 0 : 3 + i, own: 6 + i, other: i, review: i % 2, unattributed: i === 3 ? 4 : 0 })),
};
export const richWork = {
  reviews: Array.from({ length: 5 }, (_, i) => ({ id: `rv-${pad(i + 1)}`, description: at(["Review of the grid toolbar change", "Static checks of the Telegram i18n catalog", "Xem lại thay đổi cấu hình OAuth trước khi phát hành"], i), head: `a1b2c3d${i}`, counts: { P0: i === 2 ? 1 : 0, P1: i % 3, P2: 2 + i, P3: 5 } })),
  experiments: Array.from({ length: 3 }, (_, i) => ({ id: `ex-${pad(i + 1)}`, name: at(["bundle size", "cold start", "table render"], i), metric: { name: at(["bytes", "ms", "ms"], i), direction: "min" }, baseSha: `0f1e2d3c${i}`, environment: { platform: "win32-x64", cpus: 16 }, labels: [{ label: "base", state: "measured", measured: 5, expected: 5, median: 1840 + i * 10, cv: 0.02, patchFiles: 0 }, { label: "candidate", state: i === 2 ? "running" : "measured", measured: i === 2 ? 2 : 5, expected: 5, median: i === 2 ? null : 1712 + i * 10, cv: 0.03, patchFiles: 4 }] })),
};
export const richCapabilities = {
  rows: [
    ["files.read", "Read files and search", "workspace-host", "available"], ["files.write", "Edit and create files", "workspace-host", "available"], ["shell.embedded", "Embedded shell", "native-module", "available"], ["shell.system", "System shell", "workspace-host", "degraded", "The configured shell was not found; the embedded one is used."],
    ["ast.search", "Syntax-aware search", "native-module", "available"], ["git", "Git state and commits", "editor", "available"], ["diagnostics", "Editor diagnostics", "editor", "available"], ["debug", "Debug sessions", "editor", "unavailable", "This editor has no debug adapter for the active file."],
    ["tests", "Test explorer", "editor", "degraded", "Only some test controllers answered."], ["eval.python", "Python cells", "workspace-host", "available"], ["eval.bun", "JavaScript cells", "workspace-host", "disabled", "Off until the runtime is installed."], ["memory", "Workspace memory", "native-module", "available"], ["telegram", "Telegram", "workspace-host", "available"],
  ].map(([id, label, source, state, reason]) => ({ id, label, source, state, ...(reason ? { reason } : {}) })),
  parseCache: { hits: 4821, misses: 190, parses: 205, incremental: 61, evictions: 12, entries: 88, retainedBytes: 7_340_032 },
};

// ---- authentication, runtimes ------------------------------------------------------------------------------------------------
export const richGrants = {
  grants: Array.from({ length: 12 }, (_, i) => ({
    id: `grant-${pad(i + 1)}`, clientId: i % 3 === 0 ? `https://client${i}.example.com/oauth/client-metadata` : `client-${pad(i)}`, clientDisplay: at(["Claude connector", "ChatGPT connector", "Trình khách thử nghiệm", "Cursor MCP", "Local script (dev)", "An unusually long client name that keeps going to see how a long title wraps in the list"], i),
    identity: at(["cimd", "dynamic", "known"], i), scopes: at([["read"], ["read", "write"], ["read", "write", "execute"], ["read", "network"], ["read", "write", "execute", "network", "control"]], i), createdMs: NOW - (i + 1) * DAY, lastUsedMs: i % 4 === 3 ? null : NOW - (i + 1) * 2 * HOUR,
    expiresMs: i % 5 === 0 ? null : NOW + (30 - i) * DAY, status: i % 6 === 4 ? "revoked" : i % 6 === 5 ? "expired" : "active",
  })),
  total: 12, offset: 0, dropped: 0,
};
export const richKernels = [
  { kernelId: "ek-0123456789abcdef", runtime: "python", state: "running", persistent: true, ageMs: 540_000, idleMs: 0, cellRunning: true, queued: 1 },
  { kernelId: "ek-fedcba9876543210", runtime: "bun", state: "ready", persistent: true, ageMs: 3_600_000, idleMs: 120_000, cellRunning: false, queued: 0 },
  { kernelId: "ek-1111222233334444", runtime: "python", state: "ready", persistent: false, ageMs: 7_200_000, idleMs: 1_800_000, cellRunning: false, queued: 0 },
  { kernelId: "ek-5555666677778888", runtime: "python", state: "starting", persistent: true, ageMs: 4_000, idleMs: 4_000, cellRunning: false, queued: 2 },
  { kernelId: "ek-9999aaaabbbbcccc", runtime: "bun", state: "running", persistent: false, ageMs: 90_000, idleMs: 0, cellRunning: true, queued: 0 },
];
export const richPending = [{ id: "bun", summary: "Checking for a newer bun", state: "running", startedAt: NOW - 8_000 }, { id: "uv", summary: "Installing uv", state: "running", startedAt: NOW - 21_000, progress: { phase: "downloading", receivedBytes: 12_000_000, totalBytes: 41_000_000, bytesPerSecond: 3_100_000 } }];

// ---- Telegram --------------------------------------------------------------------------------------------------------------------------------
const FEATURE_DEFS = [
  ["telegram.help", "basic", "/help", "safe"], ["telegram.me", "basic", "/me", "safe"], ["telegram.ping", "basic", "/ping", "safe"], ["telegram.notify", "basic", "/notify", "safe"], ["telegram.accounts", "basic", "/accounts", "sensitive"],
  ["monitoring.status", "monitoring", "/status", "safe"], ["monitoring.workspace", "monitoring", "/workspace", "safe"], ["monitoring.agents", "monitoring", "/subagents", "safe"], ["monitoring.operations", "monitoring", "/operations", "safe"],
  ["monitoring.connections", "monitoring", "/connections", "safe"], ["monitoring.recent", "monitoring", "/recent", "sensitive"], ["monitoring.usage", "monitoring", "/usage", "safe"], ["monitoring.health", "monitoring", "/health", "safe"],
  ["monitoring.logs", "monitoring", "/logs", "sensitive"], ["monitoring.permissions", "monitoring", "/permissions", "safe"], ["monitoring.browser", "monitoring", "/browser", "safe"],
  ["approvals.list", "monitoring", "/approvals", "sensitive"], ["operations.stop", "remote", "/stop", "effectful"], ["browser.control", "remote", "/browser_control", "effectful"], ["agents.cancel", "remote", undefined, "effectful"],
  ["workspace.release", "remote", "/release", "effectful"], ["approvals.decide", "remote", "/decide", "effectful"], ["agents.start", "future", undefined, "effectful"], ["tools.execute", "future", "/execute", "effectful"],
];
const FEATURE_REASON = { "agents.start": "Starting a subagent needs a review of its full task that a chat message cannot show.", "tools.execute": "Remote tool execution needs a full-subject review that a chat message cannot show." };
export const richTelegramFeatures = {
  features: FEATURE_DEFS.map(([id, group, command, risk], i) => ({ id, group, command, risk, supported: group !== "future", ...(group === "future" ? { unsupportedReason: FEATURE_REASON[id] } : {}), enabled: group !== "future" && (risk !== "effectful" || i % 2 === 0) })),
  roles: {
    owner: FEATURE_DEFS.filter((f) => f[1] !== "future").map((f) => f[0]),
    operator: FEATURE_DEFS.filter((f) => f[1] === "basic" || f[1] === "monitoring" || f[0] === "operations.stop").map((f) => f[0]),
    viewer: FEATURE_DEFS.filter((f) => f[1] === "basic" || f[1] === "monitoring").map((f) => f[0]),
  },
};
const PEOPLE = [["Nguyễn Văn An", "an_nguyen"], ["Trần Thị Bích Ngọc", undefined], ["Alex Morgan", "alexm"], ["Lê Quang Huy", "huy_le"], ["Priya Raman", "priya_r"], ["José Álvarez-Fernández de la Vega", "jose_av"]];
export const richTelegramAccounts = PEOPLE.map(([name, username], i) => {
  const [firstName, ...rest] = name.split(" ");
  const role = i === 0 ? "owner" : i % 2 === 1 ? "operator" : "viewer";
  const allowed = new Set(richTelegramFeatures.roles[role]);
  const capabilities = Object.fromEntries(FEATURE_DEFS.map(([id]) => [id, allowed.has(id) && !(i === 3 && id === "monitoring.logs")]));
  return {
    userId: String(5_100_000_000 + i * 7_919), chatId: String(5_100_000_000 + i * 7_919), ...(username ? { username } : {}), firstName, lastName: rest.join(" ") || undefined, languageCode: i % 2 === 0 ? "vi" : "en",
    role, status: i === 4 ? "disabled" : "paired", pairedAtMs: NOW - (i + 2) * DAY, ...(i === 5 ? {} : { lastSeenAtMs: NOW - (i + 1) * 37 * MIN }), capabilities, overrides: i === 3 ? { "monitoring.logs": false } : i === 1 ? { "operations.stop": true } : {},
  };
});
const NOTIFY_CATALOG = [["approval.pending", true, false], ["operation.failed", true, false], ["workspace.changed", true, false], ["gateway.connection", true, false], ["agent.task", true, false], ["security.notice", true, true], ["ci.result", false, false]];
export const richTelegramNotifications = {
  enabled: true,
  catalog: NOTIFY_CATALOG.map(([id, supported, security]) => ({ id, supported, security, ...(supported ? {} : { unsupportedReason: "CodeMCP has no CI event source." }) })),
  accounts: richTelegramAccounts.slice(0, 4).map((a, i) => ({ userId: a.userId, prefs: { events: Object.fromEntries(NOTIFY_CATALOG.map(([id], k) => [id, (i + k) % 3 !== 0])), level: at(["standard", "detailed", "minimal", "standard"], i), mode: at(["immediate", "batched", "muted", "immediate"], i), quietHours: i === 1 ? { enabled: true, startMin: 22 * 60, endMin: 7 * 60 } : null } })),
};
const ACT = [
  ["bot", "enabled", "Telegram turned on"], ["pairing", "code_created", "A pairing code was created"], ["pairing", "requested", "Alex Morgan asked to pair"], ["pairing", "approved", "Pairing approved as viewer"], ["account", "updated", "Role changed to operator"],
  ["feature", "enabled", "monitoring.logs turned on"], ["command", "ok", "/status answered"], ["command", "denied", "/stop refused: not allowed for this account"], ["notification", "sent", "Notification operation.failed"], ["notification", "failed", "Telegram could not be reached"],
  ["notification", "queued", "Notification approval.pending queued"], ["account", "revoked", "Account removed"], ["bot", "auth_failed", "Token rejected by Telegram"], ["command", "unknown", "/recent: outcome unknown"], ["notification", "dropped", "Dropped during quiet hours: tóm tắt tác vụ"],
];
export const richTelegramActivity = {
  entries: Array.from({ length: 40 }, (_, i) => { const [type, result, summary] = at(ACT, i * 4 + (i >> 2)); return { id: `act-${pad(i)}`, atMs: NOW - (i + 1) * 11 * MIN, type, result, ...(i % 5 === 4 ? {} : { userId: at(richTelegramAccounts, i).userId }), summary: i % 9 === 0 ? `${summary} — ${"a long explanation that keeps going and going so the column has to wrap or be cut ".repeat(2)}` : summary }; }),
  nextBefore: NOW - 41 * 11 * MIN,
};
export const richTelegram = {
  revision: 12, enabled: true, pairingAllowed: true, language: "en", state: "connected", hasCredential: true, bot: { id: "7000000001", username: "codemcp_demo_bot", name: "CodeMCP Demo" },
  polling: { lastSuccessAtMs: NOW - 4_000 }, counts: { accounts: 6, pending: 2 }, queue: { depth: 1, sent: 128, failed: 3, unknown: 1 }, storage: "ok", webhookActive: false,
};
export const richTelegramPending = [
  { requestId: "rq-0001", sessionId: "ps-0001", identity: { userId: "5200000001", chatId: "5200000001", username: "new_user", firstName: "Hoàng", lastName: "Minh" }, state: "pending", createdAtMs: NOW - 90_000, expiresAtMs: NOW + 4 * MIN },
  { requestId: "rq-0002", sessionId: "ps-0001", identity: { userId: "5200000002", chatId: "5200000002", firstName: "Sam" }, state: "pending", createdAtMs: NOW - 30_000, expiresAtMs: NOW + 4 * MIN },
];

/** Every list above in the UiState shape: the base for the whole capture, so every table shows rows. */
export const rich = {
  ...fx, ...planData, plans: planData.plans.map((p, i) => ({ ...p, updatedAtUnixMs: NOW - (i + 1) * 300_000 })), subagentRun: runDetail(richRuns.runs[0]), endpoints: richEndpoints, trace: bigTrace, operations: richOperations, logs: richLogs, approvals: richApprovals, gatewayApprovals: richGatewayApprovals,
  memory: richMemory, skills: richSkills, changes: richChanges, work: richWork, capabilities: richCapabilities, oauthGrants: richGrants,
  telegram: richTelegram, telegramPending: richTelegramPending, telegramAccounts: richTelegramAccounts, telegramFeatures: richTelegramFeatures, telegramNotifications: richTelegramNotifications, telegramActivity: richTelegramActivity,
};

// A workspace host with the provisioned Bun and a project Python (the Runtimes & Assets page).
export const bunReady = { id: "bun", state: "ready", channel: "latest", target: "windows-x64", active: { tag: "bun-v1.4.5", version: "1.4.5", size: 98_000_000, installedAt: NOW - 7_200_000 }, previous: { tag: "bun-v1.4.4", version: "1.4.4", size: 97_000_000, installedAt: NOW - 864_000_000 }, installedCount: 2, provenance: { level: "github-digest", signed: false, source: "github.com/oven-sh/bun", tag: "bun-v1.4.5", assetName: "bun-windows-x64.zip", archiveSha256: "ab".repeat(32), stale: false }, lastCheckedAt: NOW - 600_000, can: { retry: "alreadyReady", reinstall: null, cleanup: null } };
export const rtBase = { platform: "win32-x64", remote: null, trusted: true, activation: true, settings: { autoDownload: true, updateCheckIntervalHours: 24, bun: { enabled: true, channel: "latest", tag: "" }, python: { enabled: true, customInterpreter: false }, problems: [] }, assets: [bunReady], runtimes: [{ runtime: "python", state: "ready", version: "3.12.4", source: "project", venv: true }, { runtime: "bun", state: "ready", version: "1.4.5" }], kernels: [{ kernelId: "ek-0123456789abcdef", runtime: "python", state: "running", persistent: true, ageMs: 540_000, idleMs: 0, cellRunning: true, queued: 1 }, { kernelId: "ek-fedcba9876543210", runtime: "bun", state: "ready", persistent: true, ageMs: 3_600_000, idleMs: 120_000, cellRunning: false, queued: 0 }], pending: [], grammars: { release: "r1", total: 42, linked: 12, installed: 3, notInstalled: 27, invalid: 0, downloadsAllowed: true } };
