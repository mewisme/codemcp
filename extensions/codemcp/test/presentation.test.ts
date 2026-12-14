import { describe, expect, it } from "vitest";
import { ACTIONS, ACTION_IDS, ROUTES, type Button } from "../src/ui/presentation/actions.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { ago, plain, truncate } from "../src/ui/presentation/copy.js";
import { freshView, pageOf, shellOf, topicsFor } from "../src/ui/presentation/pages.js";
import { agentSummaries, agentSummary, browserSummary, connectionSummaries, gatewaySummary, providerSummary, providerSummaries, readiness, workspaceSummary } from "../src/ui/presentation/selectors.js";
import { agentRows, providerRows, workspaceRows, MAX_TASK_ROWS, type Node } from "../src/ui/presentation/sidebar.js";
import { NOW, coord, hello, info, provider, snap, state, task } from "./support/ui-state.js";
import { traceCall, traceView } from "./support/trace.js";

const flat = (n: Node[]): Node[] => n.flatMap((x) => [x, ...flat(x.children ?? [])]);
const buttonsIn = (blocks: Block[]): Button[] => blocks.flatMap((b): Button[] => {
  switch (b.t) {
    case "banner": return b.actions ?? [];
    case "buttons": return b.items;
    case "list": return [...b.items.flatMap((i) => [...(i.actions ?? []), ...(i.select ? [i.select] : [])]), ...(b.empty?.actions ?? [])];
    case "disclosure": return buttonsIn(b.blocks);
    case "split": return [...buttonsIn(b.primary), ...buttonsIn(b.detail)];
    case "grid": return b.rows.flatMap((r) => [...(r.actions ?? []), ...(r.select ? [r.select] : [])]);
    default: return [];
  }
});

describe("workspace and gateway summaries say only what is true", () => {
  it("covers every coordination state with one short status and a real next step", () => {
    expect(workspaceSummary(snap({ coordination: coord() }))).toMatchObject({ title: "demo", status: "Active in this window", health: "connected" });
    expect(workspaceSummary(snap({ coordination: coord({ state: "none", role: "nobody" }) }))).toMatchObject({ status: "Not active", actions: [{ action: "workspace.activate" }] });
    expect(workspaceSummary(snap({ coordination: coord({ role: "other", holderLabel: "b" }) }))).toMatchObject({ status: "Active in another window", actions: [{ action: "workspace.activate" }] });
    expect(workspaceSummary(snap({ coordination: coord({ state: "blocked", role: "nobody", blockedReason: "unfinishedWrite" }) }))).toMatchObject({ status: "Needs attention", health: "blocked", actions: [{ action: "workspace.reconcile" }] });
    expect(workspaceSummary(snap({ coordination: coord({ state: "transferring" }) })).health).toBe("degraded");
    expect(workspaceSummary(snap({ coordination: coord({ state: "unknown" }) })).health).toBe("degraded");
  });
  it("gateway: ready, limited without the native module, and unavailable offers diagnostics before restart", () => {
    expect(gatewaySummary(snap())).toMatchObject({ status: "Ready", health: "connected" });
    expect(gatewaySummary(snap({ companion: { state: "connected", hello: hello({ state: "unavailable", reason: "no build" }) } }))).toMatchObject({ status: "Ready, limited", health: "degraded" });
    const down = gatewaySummary(snap({ link: { state: "failed", reason: "cannot start" } }));
    expect(down).toMatchObject({ status: "Unavailable", health: "blocked" });
    expect(down.actions.map((a) => a.route ?? a.action)).toEqual(["diagnostics", "gateway.restart"]);
    expect(down.actions[1]).toMatchObject({ danger: true });
    expect(gatewaySummary(snap({ link: { state: "reconnecting", attempt: 2, reason: "x" } })).status).toBe("Reconnecting…");
    expect(gatewaySummary(snap({ companion: { state: "missing", reason: "no host" } }))).toMatchObject({ status: "Unavailable", health: "blocked" });
  });
});

describe("provider state is never greener than the evidence", () => {
  it("maps the gateway's states to the wording and the next step the person needs", () => {
    const by = (over: object) => providerSummary(provider(over as never), NOW);
    expect(by({})).toMatchObject({ status: "Not connected", actions: [{ action: "provider.login", primary: true }] });
    expect(by({ status: "login_in_progress", loginTabOpen: true })).toMatchObject({ status: "Finish signing in", actions: [{ action: "provider.done" }] });
    expect(by({ status: "login_in_progress", loginTabOpen: false })).toMatchObject({ status: "Sign-in not finished", actions: [{ label: "Log in again" }] });
    expect(by({ status: "verifying" })).toMatchObject({ status: "Checking sign-in…", actions: [] });
    expect(by({ status: "unknown_stale" })).toMatchObject({ status: "Sign-in needs checking", actions: [{ action: "provider.verify", primary: true }, { action: "provider.login" }] });
    expect(by({ status: "expired" })).toMatchObject({ status: "Signed out", health: "blocked", actions: [{ label: "Log in again" }] });
    expect(by({ status: "connected_verified", lastVerifiedAt: NOW - 60_000 })).toMatchObject({ status: "Connected", health: "connected" });
  });
  it("a cached verified state older than its lifetime is shown as needing a check", () => {
    const s = providerSummary(provider({ status: "connected_verified", lastVerifiedAt: NOW - 2 * 3_600_000, ttlMs: 3_600_000 }), NOW);
    expect(s.status).toBe("Sign-in needs checking");
    expect(s.health).toBe("degraded");
  });
  it("without an attached gateway nothing is claimed about sign-in; with no answer yet it is only 'Checking'", () => {
    const down = providerSummaries(state({ snapshot: snap({ link: { state: "failed", reason: "x" } }) }));
    expect(down.map((p) => p.status)).toEqual(["Gateway unavailable", "Gateway unavailable"]);
    expect(down.every((p) => p.health !== "connected")).toBe(true);
    const waiting = providerSummaries(state({ providers: undefined }));
    expect(waiting.map((p) => p.status)).toEqual(["Checking…", "Checking…"]);
    expect(providerSummaries(state({ providers: undefined, providersError: "timed out" })).map((p) => p.status)).toEqual(["Unavailable", "Unavailable"]);
  });
  it("browser: integrated is the default, unavailable is stated plainly, external is never implied", () => {
    expect(browserSummary(state())).toMatchObject({ title: "Integrated Browser", status: "Available", health: "connected" });
    const unsupported = browserSummary(state({ browser: { backend: "integrated", externalEnabled: false, adapters: [{ adapter: "integrated", state: "unsupported", reason: "this editor has no browser debugger" }], sessions: [] } }));
    expect(unsupported).toMatchObject({ title: "Integrated Browser", status: "Unavailable", health: "unsupported" });
    expect(unsupported.detail).toContain("no browser debugger");
    expect(browserSummary(state({ browser: undefined }))).toMatchObject({ status: "Not tested in this window" });
    expect(browserSummary(state({ snapshot: snap({ link: { state: "stopped" } }) })).status).toBe("Not tested in this window");
    const ext = browserSummary(state({ browser: { backend: "external", externalEnabled: true, adapters: [{ adapter: "external", state: "unavailable", reason: "not found" }], sessions: [] } }));
    expect(ext).toMatchObject({ title: "Installed browser", health: "unsupported" });
  });
});

describe("chat tasks are work items with one clear next step", () => {
  it("who must act, in plain words, never as automatic progress", () => {
    const at = (over: object) => agentSummary(task(over as never), NOW);
    expect(at({})).toMatchObject({ group: "needs", status: "Waiting for your action", actions: [{ action: "agent.openChat", primary: true }, { action: "agent.cancel", danger: true }] });
    expect(at({ chatMode: "temporary-chat-unpersonalized" })).toMatchObject({ group: "needs", status: "Paste the reply to continue", actions: [{ action: "agent.pasteReply" }, { action: "agent.copyPrompt" }, { action: "agent.cancel" }] });
    expect(at({ state: "awaiting_login" })).toMatchObject({ group: "needs", status: "Sign in to ChatGPT Web first", actions: [{ action: "provider.login", target: "chatgpt-web" }, { action: "agent.cancel" }] });
    expect(at({ state: "working" })).toMatchObject({ group: "active", status: "In progress" });
    expect(at({ state: "completed", resultJson: { a: 1 } })).toMatchObject({ group: "finished", status: "Completed", hasResult: true });
    expect(at({ state: "failed", resumable: true }).actions[0]).toMatchObject({ action: "agent.revive" });
    expect(at({ state: "uncertain" })).toMatchObject({ group: "blocked", status: "Outcome unknown" });
    expect(at({ state: "provider_blocked" })).toMatchObject({ group: "blocked", status: "Unavailable for this provider" });
    for (const s of ["queued", "starting", "working", "needs_user_action", "idle", "provider_blocked"]) expect(at({ state: s }).status, s).not.toMatch(/automatic|running automatically|AI is working/i);
  });
  it("the title is the sanitized, bounded purpose, never the id alone; control characters and bidi marks are removed", () => {
    expect(agentSummary(task({ promptPreview: "  Fix\u0000 the\n\n bug\u202e evil " }), NOW).purpose).toBe("Fix the bug evil");
    expect(agentSummary(task({ promptPreview: "x".repeat(500) }), NOW).purpose).toBe("x".repeat(500));
    expect(agentSummary(task({ promptPreview: "y".repeat(5000) }), NOW).purpose.length).toBeLessThanOrEqual(4096);
    expect(agentSummary(task({ promptPreview: "", agentId: "agent-abcdef123456789" }), NOW).purpose).toBe("Chat task agent-abcdef123456789");
    expect(truncate("👩‍👩‍👧‍👦".repeat(10), 4)).toBe("👩‍👩‍👧‍👦👩‍👩‍👧‍👦👩‍👩‍👧‍👦…");
    expect(plain("a\u200fb", 10)).toBe("a b");
  });
  it("orders needs-you first, then in progress, blocked and finished, keeping the engine's recency inside each group", () => {
    const rows = [task({ agentId: "d", state: "completed" }), task({ agentId: "b", state: "working" }), task({ agentId: "a" }), task({ agentId: "c", state: "failed" }), task({ agentId: "a2", state: "awaiting_login" })];
    expect(agentSummaries(rows, NOW).map((s) => s.agentId)).toEqual(["a", "a2", "b", "c", "d"]);
  });
  it("relative time stays coarse so labels do not change every second", () => {
    expect(ago(1000)).toBe("just now");
    expect(ago(90_000)).toBe("2m ago");
    expect(ago(5 * 3_600_000)).toBe("5h ago");
  });
});

describe("connections tell absent, off, retrying and rejected apart", () => {
  const by = (s: ReturnType<typeof snap>, id: string) => connectionSummaries(s).find((c) => c.id === id)!;
  it("openai", () => {
    expect(by(snap(), "openai")).toMatchObject({ status: "Not set up", health: "notConfigured", actions: [{ action: "openai.setCredential" }] });
    expect(by(snap({ openai: { enabled: false, tunnelId: "t", hasCredential: true } }), "openai")).toMatchObject({ status: "Off", actions: [{ action: "openai.enable" }, { action: "openai.removeCredential", danger: true }] });
    expect(by(snap({ openai: { enabled: true, tunnelId: "t", hasCredential: true, state: "reconnecting", nextRetryMs: 1000 } }), "openai")).toMatchObject({ status: "Reconnecting…", health: "degraded" });
    expect(by(snap({ openai: { enabled: true, tunnelId: "t", hasCredential: true, state: "authFailed", rejectedStatus: 401 } }), "openai")).toMatchObject({ status: "Credentials rejected", health: "blocked" });
    expect(by(snap({ openai: { enabled: true, tunnelId: "t", hasCredential: true, state: "connected" } }), "openai")).toMatchObject({ status: "Connected", health: "connected" });
  });
  it("cloudflare named and quick; quick is flagged as development only and public while running", () => {
    expect(by(snap(), "cloudflare-named").status).toBe("Not set up");
    const running = snap({ cloudflare: { namedEnabled: false, hasNamedToken: true, named: { configured: false }, quick: { configured: true, state: "ready", routesReady: true, url: "https://x.trycloudflare.com/?token=SECRETSECRETSECRETSECRETSECRET" } } });
    expect(by(running, "cloudflare-named").status).toBe("Off");
    const q = by(running, "cloudflare-quick");
    expect(q.title).toContain("development only");
    expect(q.status).toBe("Running (public URL)");
    expect(q.tone).toBe("warn");
    expect(by(snap(), "cloudflare-quick").actions[0]).toMatchObject({ action: "cloudflare.startQuick" });
  });
  it("cloudflare named tells waiting for the route, connecting, error and ready apart", () => {
    const named = (n: object, extra: object = {}) => snap({ cloudflare: { namedEnabled: true, hasNamedToken: true, named: { configured: true, hostname: "mcp.example.com", ...n }, quick: { configured: false }, ...extra } });
    expect(by(named({ state: "ready", routesReady: true }), "cloudflare-named")).toMatchObject({ status: "Ready", health: "connected" });
    expect(by(named({ state: "waiting_for_remote_config" }), "cloudflare-named")).toMatchObject({ status: "Waiting for route", health: "degraded" });
    expect(by(named({ state: "connecting" }), "cloudflare-named")).toMatchObject({ status: "Connecting…", health: "degraded" });
    expect(by(named({ state: "retrying" }), "cloudflare-named")).toMatchObject({ status: "Reconnecting…", health: "degraded" });
    expect(by(named({ state: "auth_failed", lastError: "refused" }), "cloudflare-named")).toMatchObject({ status: "Token refused", health: "blocked", actions: [{ action: "cloudflare.setNamedToken" }, { action: "cloudflare.named.disable" }] });
    expect(by(named({ state: "failed" }), "cloudflare-named")).toMatchObject({ status: "Failed", health: "blocked" });
    expect(by(named({}, { blocker: "set codemcp.cloudflare.named.hostname" }), "cloudflare-named")).toMatchObject({ status: "Needs attention", health: "blocked" });
  });
  it("local MCP is Off by default and can be turned on; its copy is disabled with a reason", () => {
    const off = by(snap(), "local");
    expect(off).toMatchObject({ status: "Off", health: "inactive", actions: [{ action: "localHttp.enable", primary: true }, { action: "gateway.copyConnection", disabledReason: "Turn on Local MCP HTTP first." }] });
    expect(off.tone).toBe("neutral");
  });
  it("local MCP offers the guarded copy only while it is on and the gateway is ready", () => {
    const on = snap({ localHttp: { enabled: true, actual: { enabled: true, url: "http://127.0.0.1:5000/mcp", error: null }, descriptorPresent: true } });
    expect(by(on, "local")).toMatchObject({ status: "On (this machine only)", health: "connected", actions: [{ action: "gateway.copyConnection", primary: true }, { action: "localHttp.disable" }] });
    expect(by(on, "local").actions[0]!.disabledReason).toBeUndefined();
    expect(by(snap({ localHttp: { enabled: true, actual: { enabled: true, url: "u", error: null }, descriptorPresent: false } }), "local").actions[0]!.disabledReason).toBeTruthy();
    expect(by(snap({ localHttp: { enabled: true, actual: { enabled: false, url: null, error: "port busy" } } }), "local")).toMatchObject({ status: "Could not turn on", health: "blocked" });
    expect(by(snap({ localHttp: { enabled: true } }), "local")).toMatchObject({ status: "Turning on…" });
    expect(by({ ...on, link: { state: "failed", reason: "x" } }, "local").actions.some((a) => a.action === "gateway.copyConnection")).toBe(false);
  });
});

describe("the sidebar is short, readable and never acts on a click", () => {
  const rows = (st = state()) => [...workspaceRows(st), ...agentRows(st), ...providerRows(st)];
  it("exactly the information of the three views; no technical facts", () => {
    const text = JSON.stringify(rows(state({ agents: [task()] })));
    for (const banned of ["127.0.0.1", "streamable-http", "mcpVersions", "Bind address", "Native module", "Effective tools", "Transports", "loopback"]) expect(text, banned).not.toContain(banned);
    expect(workspaceRows(state()).map((n) => n.label)).toEqual(["demo", "MCP Gateway", "Permissions", "Operations", "Open Control Center"]);
    expect(providerRows(state()).map((n) => n.label)).toEqual(["ChatGPT Web", "Claude Chat", "Integrated Browser"]);
  });
  it("selecting a status row only navigates: no row's command can restart, cancel, disconnect, forget, delete or sign in", () => {
    const st = state({ agents: [task(), task({ agentId: "a2", state: "failed", resumable: true })], providers: [provider({ status: "connected_verified", lastVerifiedAt: NOW - 1000 }), provider({ id: "claude-chat", name: "Claude Chat" })] });
    const bad = /restart|cancel|disconnect|forget|delete|remove|revive|closeAll|stopQuick|disable|deactivate|reconcile|enable|startQuick/i;
    for (const n of flat(rows(st))) {
      if (!n.command) continue;
      const isActionRow = n.id.endsWith(".next") || n.id === "ws.open" || n.id === "ag.how" || n.id === "ag.more";
      if (!isActionRow) expect(n.command.command, `${n.id} (a status row)`).toBe("codemcp.controlCenter.open");
      expect(n.command.command, n.id).not.toMatch(bad);
    }
    expect(flat(workspaceRows(state({ snapshot: snap({ link: { state: "failed", reason: "x" } }) }))).find((n) => n.id === "ws.gateway")!.command).toEqual({ command: "codemcp.controlCenter.open", args: ["diagnostics"] });
  });
  it("short copy: no description over 80 characters, no repeated state words, unique ids", () => {
    const st = state({ agents: [task({ promptPreview: "y".repeat(400) }), task({ agentId: "b", state: "uncertain", statusMessage: "z".repeat(400) })], snapshot: snap({ link: { state: "failed", reason: "q".repeat(400) } }) });
    const all = flat(rows(st));
    for (const n of all) {
      expect((n.description ?? "").length, n.id).toBeLessThanOrEqual(80);
      expect(n.label.length, n.id).toBeLessThanOrEqual(61);
      expect(`${n.label} ${n.description ?? ""}`, n.id).not.toMatch(/(connected|degraded|blocked)\b.*\b\1\b/i);
    }
    const ids = all.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("what needs the person is visible without hovering: a verb row under the item", () => {
    const st = state({ agents: [task()] });
    const t = agentRows(st)[0]!;
    expect(t.expanded).toBe(true);
    expect(t.children![0]).toMatchObject({ label: "Open chat", command: { command: "codemcp.agent.openChat", args: ["agent-1"] } });
    const p = providerRows(st)[0]!;
    expect(p.children![0]).toMatchObject({ label: "Log in", command: { command: "codemcp.provider.login", args: ["chatgpt-web"] } });
    const verified = providerRows(state({ providers: [provider({ status: "connected_verified", lastVerifiedAt: NOW - 1000 }), provider({ id: "claude-chat", name: "Claude Chat" })] }))[0]!;
    expect(verified.children).toBeUndefined();
  });
  it("empty and unavailable states say why and offer the next step", () => {
    expect(agentRows(state({ agents: [] })).map((n) => n.label)).toEqual(["No chat tasks yet", "How chat tasks work"]);
    const bad = agentRows(state({ agents: undefined, agentsError: "the host is gone" }));
    expect(bad[0]).toMatchObject({ label: "Chat tasks unavailable" });
    expect(bad[0]!.description).toContain("host is gone");
  });
  it("a long list is capped and the rest is one click away", () => {
    const many = Array.from({ length: MAX_TASK_ROWS + 5 }, (_, i) => task({ agentId: `t${i}`, state: "completed" }));
    const out = agentRows(state({ agents: many }));
    expect(out).toHaveLength(MAX_TASK_ROWS + 1);
    expect(out.at(-1)!.label).toBe("5 more in the Control Center");
  });
  it("sidebar and Control Center read the same summaries", () => {
    const st = state({ snapshot: snap({ coordination: coord({ state: "none", role: "nobody" }) }), agents: [task()] });
    const shell = shellOf(st, "overview");
    expect(shell.chips[0]).toMatchObject({ label: "Workspace", status: workspaceRows(st)[0]!.description });
    expect(shell.chips[1]!.status).toBe(workspaceRows(st)[1]!.description);
    expect(shell.nav.flatMap((g) => g.items).find((n) => n.route === "agents")!.badge).toBe(1);
    expect(readiness(st).attention.map((a) => a.id)).toEqual(["workspace", "tasks-need-you"]);
  });
});

describe("every Control Center page is built from state, never from demo content", () => {
  it("renders all routes in a healthy and in a broken state, and is JSON-safe", () => {
    const healthy = state({ agents: [task(), task({ agentId: "b", state: "completed", resultJson: { ok: true } })], trace: traceView({ rows: [traceCall()], total: 1 }), memory: [{ id: "m", scope: "workspace", kind: "fact", text: "uses pnpm", source: "user", principal: "u", confidence: 1, verified: true, createdAtUnixMs: NOW - 1000 }], skills: { list: [{ name: "deploy", description: "d", scope: "project", location: "C:\\Users\\x\\.github\\skills\\deploy", shadows: [], userInvocable: true, disableModelInvocation: false }], problems: [] } });
    const broken = state({ snapshot: snap({ link: { state: "failed", reason: "cannot start" } }), info: undefined, infoError: "down", browser: undefined, providers: undefined, agents: undefined, agentsError: "no host", trace: undefined, work: undefined, workError: "no host", skills: undefined, skillsError: "no host", memory: undefined, memoryError: "no native" });
    for (const route of ROUTES) for (const st of [healthy, broken]) {
      const p = pageOf(route, st, freshView());
      expect(p.route).toBe(route);
      expect(p.blocks.length, route).toBeGreaterThan(0);
      expect(JSON.parse(JSON.stringify(p))).toEqual(p);
      // Settings is built from the editor's own settings, not from gateway facts, so it asks the gateway for nothing.
      if (route !== "settings") expect(topicsFor(route).length, route).toBeGreaterThan(0);
    }
    expect(JSON.stringify(pageOf("overview", healthy, freshView()))).toContain("Ready: this workspace is active");
    expect(JSON.stringify(pageOf("overview", broken, freshView()))).toContain("CodeMCP needs attention");
    expect(JSON.stringify(pageOf("agents", broken, freshView()))).toContain("Chat tasks are unavailable");
  });
  it("every button is a route or an allowlisted action, and actions that need a target carry one", () => {
    const st = state({ agents: [task(), task({ agentId: "b", state: "failed", resumable: true }), task({ agentId: "c", state: "completed", resultJson: 1 })], browser: { backend: "integrated", externalEnabled: false, adapters: [{ adapter: "integrated", state: "available" }], sessions: [{ id: "s", adapter: "integrated" }] }, snapshot: snap({ openai: { enabled: true, tunnelId: "t", hasCredential: true, state: "connected" } }) });
    for (const route of ROUTES) {
      for (const b of buttonsIn(pageOf(route, st, { ...freshView(), selectedAgent: "agent-1" }).blocks)) {
        expect(b.action !== undefined || b.route !== undefined, `${route}: ${b.label}`).toBe(true);
        if (b.action) {
          expect(ACTION_IDS, b.label).toContain(b.action);
          const spec = ACTIONS[b.action];
          if (spec.kind === "command" && "target" in spec) expect(b.target, `${route}: ${b.label}`).toBeTruthy();
        }
      }
    }
  });
  it("agents page: manual workflow is stated first, filters count, the selected task shows steps and never prints the reply", () => {
    const st = state({ agents: [task({ result: "SECRET-REPLY-TEXT", resultJson: { a: "SECRET-JSON" }, state: "completed" }), task({ agentId: "b" })] });
    const p = pageOf("agents", st, { ...freshView(), selectedAgent: "agent-1" });
    const json = JSON.stringify(p);
    expect(json).toContain("You send the messages");
    expect(json).toContain("does not send messages for you");
    expect(json).not.toContain("SECRET-REPLY-TEXT");
    expect(json).not.toContain("SECRET-JSON");
    const filters = p.blocks.find((b) => b.t === "filters");
    expect(filters && filters.t === "filters" && filters.items.map((i) => `${i.label}:${i.count}`)).toEqual(["All:2", "Needs you:1", "In progress:0", "Blocked or failed:0", "Finished:1"]);
    expect(json).toContain("How a chat task works");
    const split = pageOf("agents", st, { ...freshView(), agentFilter: "needs" }).blocks.find((b) => b.t === "split");
    const needs = split?.t === "split" ? split.primary.find((b) => b.t === "list") : undefined;
    expect(needs && needs.t === "list" && needs.items.map((i) => i.id)).toEqual(["agent.b"]);
  });
  it("providers page explains the five buttons and says login is the person's", () => {
    const json = JSON.stringify(pageOf("providers", state(), freshView()));
    for (const t of ["Log in", "Done signing in", "Check sign-in", "Disconnect", "Forget"]) expect(json).toContain(t);
    expect(json).toContain("never reads cookies");
    expect(json).toContain("Unattended use is blocked by the provider's terms");
  });
  it("browser page: external only after explicit steps; close-all only when sessions exist", () => {
    const none = JSON.stringify(pageOf("browser", state(), freshView()));
    expect(none).toContain("never a fallback");
    expect(none).not.toContain("browser.closeAll");
    const some = JSON.stringify(pageOf("browser", state({ browser: { backend: "integrated", externalEnabled: false, adapters: [], sessions: [{ id: "s", adapter: "integrated" }] } }), freshView()));
    expect(some).toContain("browser.closeAll");
  });
  it("no page carries a token, key, URL query, bearer string or local path", () => {
    const st = state({
      snapshot: snap({ link: { state: "failed", reason: "cannot start C:\\Users\\mew\\AppData\\x\\gateway.exe token=abcdefghijklmnopqrstuvwxyz0123456789ABCDEF https://x.example.com/p?secret=1" }, openai: { enabled: true, tunnelId: "tun_1", hasCredential: true, state: "connected" }, cloudflare: { namedEnabled: false, hasNamedToken: true, named: { configured: false }, quick: { configured: true, state: "ready", routesReady: true, url: "https://x.trycloudflare.com/?t=abcdefghijklmnopqrstuvwxyz0123456789ABCDEF" } } }),
      skills: { list: [{ name: "s", description: "d", scope: "personal", location: "C:\\Users\\mew\\skills\\s", shadows: [], userInvocable: true, disableModelInvocation: false }], problems: [{ location: "C:\\Users\\mew\\bad", reason: "cannot read C:\\Users\\mew\\bad\\SKILL.md" }] },
    });
    for (const route of ROUTES) {
      const json = JSON.stringify(pageOf(route, st, freshView()));
      expect(json, route).not.toMatch(/mew|AppData|secret=|abcdefghijklmnopqrstuvwxyz|Bearer [A-Za-z0-9._~+/=-]{16,}|sk-[A-Za-z0-9]/);
    }
  });
  it("hostile task and provider text stays text: it is plain, bounded and carries no markup the page could run", () => {
    const evil = `<img src=x onerror=alert(1)>${"A".repeat(300)}`;
    const st = state({ agents: [task({ promptPreview: evil, statusMessage: evil, agentId: "a-1" })], providers: [provider({ name: evil })] });
    const p = pageOf("agents", st, { ...freshView(), selectedAgent: "a-1" });
    const json = JSON.stringify(p);
    expect(json.length).toBeLessThan(12_000);
    // The page renders every string with textContent; the host side only has to keep strings bounded and flat.
    for (const m of json.matchAll(/"(?:title|text|subtitle)":"([^"]*)"/g)) expect((m[1] ?? "").length, m[1]).toBeLessThanOrEqual(400);
  });
  it("tools pages are unavailable-honest, bounded and filterable", () => {
    const rows = Array.from({ length: 250 }, (_, i) => traceCall({ firstSeq: 1000 - i, spanId: `sp-${String(i).padStart(32, "0")}`, tool: i % 2 ? "read_file" : "run_command", principal: i % 2 ? "alice" : "bob" }));
    // With nothing selected the list has the whole page (no split); with a selected call it sits beside its details.
    const grid = (st: ReturnType<typeof state>): { rows: unknown[] } | undefined => {
      const blocks = pageOf("tools.activity", st, freshView()).blocks;
      const split = blocks.find((b) => b.t === "split");
      return (split && split.t === "split" ? split.primary : blocks).find((b) => b.t === "grid") as { rows: unknown[] } | undefined;
    };
    // Every row the feed holds is drawn (the feed pages by cursor): the old fixed ceiling of 100 rows is gone.
    expect(grid(state({ trace: traceView({ rows, total: 600, hasMore: true }) }))?.rows.length).toBe(250);
    expect(JSON.stringify(pageOf("tools.activity", state({ trace: traceView({ rows, total: 600, hasMore: true }) }), freshView()))).toContain("Showing 250 of 600 matching calls.");
    expect(JSON.stringify(pageOf("tools.activity", state({ trace: undefined }), freshView()))).toContain("has not answered");
    expect(JSON.stringify(pageOf("tools.memory", state({ memory: undefined }), freshView()))).toContain("Memory unavailable");
    expect(JSON.stringify(pageOf("tools.skills", state({ skills: undefined, skillsError: "host gone" }), freshView()))).toContain("host gone");
  });
  it("every page opens with the destinations in the same groups and order, and exactly one is current", () => {
    for (const route of ROUTES) {
      const shell = shellOf(state(), route);
      expect(shell.nav.map((g) => [g.label, g.items.map((n) => n.route)])).toEqual([
        ["Core", ["overview", "operations", "permissions", "connections", "authentication"]],
        ["Integrations", ["agents", "managed", "providers", "browser", "telegram"]],
        ["Advanced", ["settings", "runtimes", "tools.activity", "diagnostics", "about"]],
      ]);
      expect(shell.nav.map((g) => g.items.map((n) => n.label))).toEqual([["Overview", "Operations", "Permissions", "Connections", "Authentication"], ["Chat Tasks", "Managed Agents", "Providers", "Browser", "Telegram"], ["Settings", "Runtimes & Assets", "Tools & Data", "Diagnostics", "About"]]);
      const current = shell.nav.flatMap((g) => g.items).filter((n) => n.active);
      expect(current, route).toHaveLength(1);
      expect(current[0]!.route).toBe(route.startsWith("tools.") ? "tools.activity" : route);
    }
  });
});

describe("info used by diagnostics still never leaks the bind token", () => {
  it("shows the bind address and never a token", () => {
    const json = JSON.stringify(pageOf("diagnostics", state({ info: info() }), freshView()));
    expect(json).toContain("127.0.0.1:5000");
    expect(json).not.toMatch(/bearer|token=|"token":/i);
  });
});

describe("the About page", () => {
  const about = { extensionId: "mewisme.codemcp", version: "0.1.0", commit: "abc12345", dirty: false, builtAt: "2026-12-10T00:00:00.000Z", repository: "https://github.com/mewisme/codemcp", license: "MIT", editorVersion: "1.150.0" };
  const withAbout = (extra: Record<string, unknown> = {}) => state({ features: { remoteName: undefined, appName: "Visual Studio Code", uiKind: "desktop", trusted: true, api: {}, about }, ...extra });
  it("shows the version, the short commit and the full repository address", () => {
    const json = JSON.stringify(pageOf("about", withAbout(), freshView()));
    expect(json).toContain("abc12345");
    expect(json).toContain("0.1.0");
    expect(json).toContain("https://github.com/mewisme/codemcp");
  });
  it("marks a build with uncommitted changes and warns when the gateway runs another version", () => {
    const json = JSON.stringify(pageOf("about", withAbout({ info: { ...info(), version: "9.9.9" } }), freshView()));
    expect(json).toContain("The gateway is a different version");
    expect(JSON.stringify(pageOf("about", state({ features: { remoteName: undefined, appName: "Visual Studio Code", uiKind: "desktop", trusted: true, api: {}, about: { ...about, dirty: true } } }), freshView()))).toContain("uncommitted");
  });
});
