// Takes the screenshots that the presentation is judged by, from a real VS Code window running the real extension.
// usage: node integration-tests/visual/capture.mjs --out <dir> [--version 1.149.1|insiders] [--only <name-prefix>]
// Real: the editor, the extension, the gateway, the workspace host, the real workspace activation and a real chat task started
// through the real MCP endpoint. Fixtures (labelled "fx" in the file name) replace parts of the shown state for states that
// cannot be reached on demand without an account or a failing machine; they go through the same rendering code.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerApproval, close, launch, mcp, openActivity, pageSession, resize, root, runCommand, screenshot, setFixture, setSidebarWidth, setTheme, sleep, vscodeExePath, waitFor } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const only = arg("--only", "");
const version = arg("--version", "1.149.1");
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const log = [];
const note = (s) => { log.push(s); process.stdout.write(`${s}\n`); };
const want = (name) => only === "" || name.startsWith(only);

const NOW = Date.now();
const agents = [
  { agentId: "task-a1", state: "needs_user_action", provider: "chatgpt-web", promptPreview: "Summarise the open pull requests and list anything blocking the release", createdAtUnixMs: NOW - 540_000, updatedAtUnixMs: NOW - 120_000, attempt: 1 },
  { agentId: "task-a2", state: "needs_user_action", provider: "claude-chat", promptPreview: "Review the retry logic in the sync client", chatMode: "incognito-chat", createdAtUnixMs: NOW - 900_000, updatedAtUnixMs: NOW - 300_000, attempt: 1 },
  { agentId: "task-a3", state: "awaiting_login", provider: "chatgpt-web", promptPreview: "Draft release notes from the changelog", createdAtUnixMs: NOW - 60_000, updatedAtUnixMs: NOW - 60_000, attempt: 1 },
  { agentId: "task-a4", state: "completed", provider: "claude-chat", promptPreview: "Explain the failing integration test", chatMode: "incognito-chat", resultJson: { summary: "x" }, result: "x", createdAtUnixMs: NOW - 7_200_000, updatedAtUnixMs: NOW - 3_600_000, attempt: 1 },
  { agentId: "task-a5", state: "provider_blocked", provider: "chatgpt-web", promptPreview: "Run this unattended every night", automation: "unattended", createdAtUnixMs: NOW - 86_400_000, updatedAtUnixMs: NOW - 86_400_000, attempt: 1 },
  { agentId: "task-a6", state: "interrupted", provider: "claude-chat", promptPreview: "Compare the two caching strategies", resumable: true, createdAtUnixMs: NOW - 172_800_000, updatedAtUnixMs: NOW - 172_000_000, attempt: 2 },
];
const prov = (id, name, status, extra = {}) => ({ id, name, status, lastVerifiedAt: null, privacyMode: id === "chatgpt-web" ? "temporary-chat-unpersonalized" : "incognito-chat", ttlMs: 3_600_000, ...extra });
const browserOk = { backend: "integrated", externalEnabled: false, adapters: [{ adapter: "integrated", state: "available" }, { adapter: "external", state: "disabled", reason: "off until you choose a browser" }], sessions: [] };
const tcall = (i) => { const tool = ["read_file", "search_text", "run_command", "edit_file", "git_status"][i % 5]; const status = i === 2 ? "denied" : i === 7 ? "failed" : "completed"; return { firstSeq: 100 - i, spanId: `sp-${String(i).padStart(32, "0")}`, traceId: "tr-fx", parentOperationId: null, operationId: status === "denied" ? null : `op-${i}`, tool, category: ["read", "read", "execute", "write", "read"][i % 5], principal: ["chatgpt-connector", "claude-desktop"][i % 2], ingress: "local-http", workspace: status === "denied" ? null : "ws-fx", generation: 1, agentId: null, attempt: null, startedMs: NOW - i * 45_000, finishedMs: NOW - i * 45_000 + 120, status, outcome: status === "completed" ? "ok" : status === "denied" ? "ApprovalDenied" : "Conflict", approval: i % 5 === 2 || i % 5 === 3 ? "once" : "none", mode: null, durationMs: 120 + i * 7, summary: tool, input: { state: "redacted", bytes: 80 }, output: { state: status === "denied" ? "not_applicable" : "captured", bytes: 900 }, delivery: "not_tracked", lastSeq: 120 - i, epoch: 1 }; };
const trace = { stream: "live", paused: false, newCount: 0, scope: "workspace", text: "", status: "all", rows: Array.from({ length: 14 }, (_, i) => tcall(i)), total: 14, counts: { all: 14, running: 0, failed: 1, denied: 1 }, hasMore: false, loaded: true, tab: "overview", excerpts: {}, health: { available: true, state: "ok", calls: 14, events: 42, indexBytes: 65536, payloadBytes: 40960, policy: { mode: "safe_full", debugExpiresMs: null, ttlDays: 30, maxBytes: 268435456, maxCalls: 50000, maxPayloadBytes: 262144 } } };

const ed = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark" });
const shot = async (name, clip) => { if (!want(name)) return; await screenshot(ed, join(out, `${name}.png`), clip); note(`shot ${name}`); };
const ccWidth = async () => { const p = await pageSession(ed).catch(() => undefined); if (!p) return null; try { return await p.eval("window.innerWidth"); } finally { p.close(); } };
try {
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await sleep(2000);
  // ---- first run, real
  await shot("01-first-run-dark-1440x900");
  {
  // ---- activate the workspace for real, start a real chat task through the real MCP endpoint
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('Active in this window')`, 20000, "activation").catch(() => note("activation text not seen"));
  await sleep(1200);
  await shot("02-workspace-active-dark-1440x900");
  const spawn = mcp(ed, "agent_spawn", { provider: "chatgpt-web", prompt: "Summarise the open pull requests in this repository." });
  await answerApproval(ed, "allowOnce", 20000).catch((e) => note(`approval prompt: ${e.message}`));
  const spawned = await spawn;
  note(`real task spawn: ${JSON.stringify(spawned?.structuredContent ?? spawned).slice(0, 160)}`);
  await sleep(5000);
  await shot("03-real-task-waiting-dark-1440x900");
  await runCommand(ed, "CodeMCP: Open Control Center");
  await sleep(3000);
  await shot("04-cc-overview-real-dark-1440x900");

  // ---- fixtures: states a machine cannot reach on demand
  const fx = { agents, browser: browserOk, providers: [prov("chatgpt-web", "ChatGPT Web", "connected_verified", { lastVerifiedAt: NOW - 600_000 }), prov("claude-chat", "Claude Chat", "unknown_stale", { lastVerifiedAt: NOW - 7_200_000 })] };
  await setFixture(ed, fx);
  await shot("05-sidebar-fx-mixed-dark-1440x900");
  for (const w of [220, 280, 340, 480]) {
    const got = await setSidebarWidth(ed, w);
    await sleep(500);
    await shot(`06-sidebar-fx-width${w}-dark`, { x: 0, y: 0, width: 520, height: 900 });
    note(`sidebar width asked ${w} got ${got}`);
  }
  await setSidebarWidth(ed, 300);
  for (const h of [600, 900]) { await resize(ed, 1440, h); await sleep(600); await shot(`07-sidebar-fx-height${h}-dark`, { x: 0, y: 0, width: 520, height: h }); }
  await resize(ed, 1440, 900);

  // ---- Control Center, per destination
  const routes = ["overview", "agents", "providers", "browser", "connections", "diagnostics", "tools.activity", "tools.reviews", "tools.skills", "tools.memory"];
  await setFixture(ed, { ...fx, trace, memory: [{ id: "m1", scope: "workspace", kind: "fact", text: "The build uses pnpm and Rust 1.100; run the host suite before committing.", source: "user", principal: "u", confidence: 1, verified: true, createdAtUnixMs: NOW - 86_400_000 }, { id: "m2", scope: "workspace", kind: "preference", text: "Prefers small commits with a scope", source: "chatgpt-connector", principal: "p", confidence: 0.6, verified: false, createdAtUnixMs: NOW - 3_600_000 }], skills: { list: [{ name: "release-notes", description: "Writes release notes from the changelog and merged pull requests", scope: "project", location: "x", shadows: ["personal"], userInvocable: true, disableModelInvocation: false }, { name: "triage", description: "Sorts incoming issues by severity", scope: "personal", location: "y", shadows: [], userInvocable: false, disableModelInvocation: true }], problems: [{ location: "z", reason: "no frontmatter in SKILL.md" }] }, work: { reviews: [{ id: "review-1", description: "working tree against HEAD", head: "abc1234", mode: "static-only", counts: { P0: 0, P1: 1, P2: 2, P3: 0 }, reviewers: { started: 0, collected: 0, failed: 0 } }], experiments: [{ id: "exp-1", name: "parser speed", metric: { name: "ms", direction: "min" }, baseSha: "abc1234", environment: {}, labels: [{ label: "baseline", state: "complete", measured: 5, expected: 5, median: 102.3, cv: 0.02, patchFiles: 0 }] }] } });
  const navTo = async (route) => {
    // the way a user does: press the matching button in the page's navigation
    const label = { overview: "Overview", agents: "Chat Tasks", providers: "Providers", browser: "Browser", connections: "Connections", diagnostics: "Diagnostics", runtimes: "Runtimes & Assets", "tools.activity": "Tools & Data", "tools.reviews": "Reviews & Experiments", "tools.skills": "Skills", "tools.memory": "Memory" }[route];
    // "Tools & Data" is one entry in the navigation; its sections are the tabs on each of its pages.
    const selector = route.startsWith("tools.") && route !== "tools.activity" ? ".tab" : ".nav-item";
    const p = await pageSession(ed);
    if (!p) throw new Error("no Control Center page session");
    try {
      await p.eval(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.trim().startsWith(${JSON.stringify(label)})); if (!b) throw new Error('no nav item ${label}'); b.click(); })()`);
    } finally { p.close(); }
    await sleep(1200);
  };
  for (const route of routes) { await navTo(route); await shot(`10-cc-${route}-fx-dark-1440x900`); }
  note(`page width at 1440 window: ${await ccWidth()}`);

  // ---- error and edge states (fixtures)
  await navTo("overview");
  await setFixture(ed, { snapshot: { link: { state: "failed", reason: "the gateway process exited (code 3)" } }, providers: null, agents: null, agentsError: "this window is not attached to the gateway yet", browser: null, info: null });
  await shot("20-gateway-down-cc-overview-fx-dark-1440x900");
  await shot("21-gateway-down-sidebar-fx-dark", { x: 0, y: 0, width: 520, height: 900 });
  await setFixture(ed, { snapshot: { coordination: { state: "blocked", role: "nobody", holderLabel: null, generation: 3, blockedReason: "unfinishedWrite", youId: "x", windows: [] } }, agents: [], providers: fx.providers, browser: { backend: "integrated", externalEnabled: false, adapters: [{ adapter: "integrated", state: "unsupported", reason: "this editor has no browser debugger" }, { adapter: "external", state: "disabled" }], sessions: [] } });
  await shot("22-workspace-blocked-browser-unsupported-sidebar-fx-dark", { x: 0, y: 0, width: 520, height: 900 });
  await navTo("browser");
  await shot("23-browser-unsupported-cc-fx-dark-1440x900");
  await setFixture(ed, { ...fx, snapshot: { openai: { enabled: true, tunnelId: "tun_demo", hasCredential: true, state: "authFailed", rejectedStatus: 401 }, cloudflare: { namedEnabled: false, hasNamedToken: true, named: { configured: false }, quick: { configured: true, state: "running", url: "https://random-words.trycloudflare.com" } } } });
  await navTo("connections");
  await shot("24-connections-authfailed-quick-cc-fx-dark-1440x900");

  // ---- Runtimes & Assets (fixtures: the host's real answer depends on this machine)
  const bunReady = { id: "bun", state: "ready", channel: "latest", target: "windows-x64", active: { tag: "bun-v1.4.5", version: "1.4.5", size: 98_000_000, installedAt: NOW - 7_200_000 }, previous: { tag: "bun-v1.4.4", version: "1.4.4", size: 97_000_000, installedAt: NOW - 864_000_000 }, installedCount: 2, provenance: { level: "github-digest", signed: false, source: "github.com/oven-sh/bun", tag: "bun-v1.4.5", assetName: "bun-windows-x64.zip", archiveSha256: "ab".repeat(32), stale: false }, lastCheckedAt: NOW - 600_000, can: { retry: "alreadyReady", reinstall: null, rollback: null, cleanup: null } };
  const rtBase = { platform: "win32-x64", remote: null, trusted: true, activation: true, settings: { autoDownload: true, updateCheckIntervalHours: 24, maxCacheSizeMB: 600, bun: { enabled: true, channel: "latest", tag: "" }, python: { enabled: true, customInterpreter: false }, problems: [] }, assets: [bunReady], runtimes: [{ runtime: "python", state: "ready", version: "3.12.4", source: "project", venv: true }, { runtime: "bun", state: "ready", version: "1.4.5" }], kernels: [{ kernelId: "ek-0123456789abcdef", runtime: "python", state: "running", persistent: true, ageMs: 540_000, idleMs: 0, cellRunning: true, queued: 1 }, { kernelId: "ek-fedcba9876543210", runtime: "bun", state: "ready", persistent: true, ageMs: 3_600_000, idleMs: 120_000, cellRunning: false, queued: 0 }], pending: [], grammars: { release: "r1", total: 42, linked: 12, installed: 3, notInstalled: 27, invalid: 0, downloadsAllowed: true } };
  await setFixture(ed, { ...fx, runtimes: rtBase });
  await navTo("runtimes");
  await shot("25-runtimes-ready-kernels-fx-dark-1440x900");
  const busy = { can: { retry: "busy", reinstall: "busy", rollback: "busy", cleanup: "busy" } };
  await setFixture(ed, { ...fx, runtimes: { ...rtBase, kernels: [], assets: [{ ...bunReady, state: "downloading", active: undefined, previous: undefined, provenance: undefined, installedCount: 0, progress: { phase: "downloading", receivedBytes: 31_000_000, totalBytes: 98_000_000, bytesPerSecond: 4_200_000 }, ...busy }], runtimes: [rtBase.runtimes[0], { runtime: "bun", state: "provisioning", reason: "the JavaScript runtime is being installed" }], pending: [{ id: "bun", summary: "Installing bun", state: "running", startedAt: NOW - 8000 }] } });
  await shot("26-runtimes-provisioning-fx-dark-1440x900");
  await setFixture(ed, { ...fx, runtimes: { ...rtBase, kernels: [], assets: [{ ...bunReady, state: "failed", offline: true, active: undefined, previous: undefined, provenance: undefined, installedCount: 0, error: { code: "network", message: "GitHub could not be reached" }, can: { retry: null, reinstall: null, rollback: "noPrevious", cleanup: null } }], runtimes: [{ runtime: "python", state: "unavailable", reason: "no Python 3.9 or newer was found" , retryable: true }, { runtime: "bun", state: "unavailable", reason: "the JavaScript runtime is not installed and could not be downloaded (offline?)", retryable: true }] } });
  await shot("27-runtimes-offline-no-python-fx-dark-1440x900");
  await setFixture(ed, { ...fx, runtimes: null, runtimesError: null });
  await shot("28-runtimes-no-host-fx-dark-1440x900");
  await setTheme(ed, "hc");
  await setFixture(ed, { ...fx, runtimes: rtBase });
  await shot("29-runtimes-ready-fx-hc-1440x900");
  await setTheme(ed, "dark");

  // ---- themes and widths of the Control Center (overview + agents)
  await setFixture(ed, fx);
  for (const theme of ["light", "hc", "hcLight"]) {
    await setTheme(ed, theme);
    for (const route of ["overview", "agents", "providers"]) { await navTo(route); await shot(`30-cc-${route}-fx-${theme}-1440x900`); }
    await shot(`31-sidebar-fx-${theme}`, { x: 0, y: 0, width: 520, height: 900 });
  }
  await setTheme(ed, "dark");
  for (const w of [1070, 1430, 1790]) {
    await resize(ed, w, 900);
    await sleep(800);
    await navTo("agents");
    await shot(`40-cc-agents-fx-dark-window${w}`);
    note(`window ${w}: page width ${await ccWidth()}`);
  }
  await resize(ed, 760, 900);
  await sleep(800);
  await navTo("overview");
  await shot("41-cc-overview-narrow-window760-fx-dark");
  note(`narrow: page width ${await ccWidth()}`);
  }
} finally {
  writeFileSync(join(out, "capture-log.txt"), `${log.join("\n")}\n`);
  await close(ed);
}
