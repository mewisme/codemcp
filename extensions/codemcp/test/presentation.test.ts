import { describe, expect, it } from "vitest";
import { ACTIONS, ACTION_IDS, ROUTES, isDetailRoute, type Button } from "../src/ui/presentation/actions.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { ago, plain, truncate } from "../src/ui/presentation/copy.js";
import { freshView, pageOf, topicsFor } from "../src/ui/presentation/pages.js";
import { shellOf } from "../src/ui/presentation/shell.js";
import { agentSummaries, agentSummary, browserSummary, connectionSummaries, gatewaySummary, accountSummary, accountSummaries, readiness, workspaceSummary } from "../src/ui/presentation/selectors.js";
import { inspectSection, sidebarModel } from "../src/ui/presentation/sidebar.js";
import { NOW, coord, hello, info, operations, provider, snap, state, task } from "./support/ui-state.js";
import { traceCall, traceView } from "./support/trace.js";

const workspaceRows = (st: ReturnType<typeof state>) => inspectSection(sidebarModel(st), "workspace");
const buttonsIn = (blocks: Block[]): Button[] => blocks.flatMap((b): Button[] => {
  switch (b.t) {
    case "banner": return b.actions ?? [];
    case "buttons": return b.items;
    case "list": return [...b.items.flatMap((i) => [...(i.actions ?? []), ...(i.select ? [i.select] : [])]), ...(b.empty?.actions ?? [])];
    case "disclosure": return [...buttonsIn(b.blocks), ...(b.aside ? [b.aside] : [])];
    case "rows": return b.items.flatMap((r) => [...(r.button ? [r.button] : []), ...(r.go ? [r.go] : [])]);
    case "card": return [...(b.button ? [b.button] : []), ...(b.buttons ?? []), ...(b.link ? [b.link] : []), ...buttonsIn(b.body ?? [])];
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
    const by = (over: object) => accountSummary(provider(over as never), NOW);
    expect(by({})).toMatchObject({ status: "Not connected", actions: [{ action: "account.login", primary: true }] });
    expect(by({ status: "login_in_progress", loginTabOpen: true })).toMatchObject({ status: "Finish signing in", actions: [{ action: "account.done" }] });
    expect(by({ status: "login_in_progress", loginTabOpen: false })).toMatchObject({ status: "Sign-in not finished", actions: [{ label: "Sign in again" }] });
    expect(by({ status: "verifying" })).toMatchObject({ status: "Checking sign-in…", actions: [] });
    expect(by({ status: "unknown_stale" })).toMatchObject({ status: "Sign-in needs checking", actions: [{ action: "account.verify", primary: true }, { action: "account.login" }] });
    expect(by({ status: "expired" })).toMatchObject({ status: "Signed out", health: "blocked", actions: [{ label: "Sign in again" }] });
    expect(by({ status: "connected_verified", lastVerifiedAt: NOW - 60_000 })).toMatchObject({ status: "Connected", health: "connected" });
  });
  it("a cached verified state older than its lifetime is shown as needing a check", () => {
    const s = accountSummary(provider({ status: "connected_verified", lastVerifiedAt: NOW - 2 * 3_600_000, ttlMs: 3_600_000 }), NOW);
    expect(s.status).toBe("Sign-in needs checking");
    expect(s.health).toBe("degraded");
  });
  it("without an attached gateway nothing is claimed about sign-in; with no answer yet it is only 'Checking'", () => {
    const down = accountSummaries(state({ snapshot: snap({ link: { state: "failed", reason: "x" } }) }));
    expect(down.map((p) => p.status)).toEqual(["Gateway unavailable", "Gateway unavailable"]);
    expect(down.every((p) => p.health !== "connected")).toBe(true);
    const waiting = accountSummaries(state({ accounts: undefined }));
    expect(waiting.map((p) => p.status)).toEqual(["Checking…", "Checking…"]);
    expect(accountSummaries(state({ accounts: undefined, accountsError: "timed out" })).map((p) => p.status)).toEqual(["Unavailable", "Unavailable"]);
  });
  it("browser: Camoufox is the only engine, its state comes from the Asset Manager", () => {
    const fact = (state: string, extra = {}) => ({ id: "camoufox", state, ...extra }) as never;
    expect(browserSummary(state())).toMatchObject({ title: "Camoufox", status: "Not tested in this window" });
    expect(browserSummary(state({ browserHub: { profiles: [], sessions: [], limits: undefined, status: undefined, camoufox: fact("ready") } }))).toMatchObject({ title: "Camoufox", status: "Available", health: "connected" });
    expect(browserSummary(state({ browserHub: { profiles: [], sessions: [], limits: undefined, status: undefined, camoufox: fact("missing") } }))).toMatchObject({ status: "Needs your action", health: "degraded" });
    const unsupported = browserSummary(state({ browserHub: { profiles: [], sessions: [], limits: undefined, status: undefined, camoufox: fact("unsupported", { unsupportedReason: "no build for this platform" }) } }));
    expect(unsupported).toMatchObject({ status: "Unavailable", health: "unsupported" });
    expect(unsupported.detail).toContain("no build for this platform");
    expect(browserSummary(state({ snapshot: snap({ link: { state: "stopped" } }) })).status).toBe("Not tested in this window");
  });
});

describe("chat tasks are work items with one clear next step", () => {
  it("who must act, in plain words, never as automatic progress", () => {
    const at = (over: object) => agentSummary(task(over as never), NOW);
    expect(at({})).toMatchObject({ group: "needs", status: "Waiting for your action", actions: [{ action: "agent.openChat", primary: true }, { action: "agent.cancel", danger: true }] });
    expect(at({ chatMode: "temporary-chat-unpersonalized" })).toMatchObject({ group: "needs", status: "Paste the reply to continue", actions: [{ action: "agent.pasteReply" }, { action: "agent.copyPrompt" }, { action: "agent.cancel" }] });
    expect(at({ state: "awaiting_login" })).toMatchObject({ group: "needs", status: "Sign in to ChatGPT Web first", actions: [{ action: "account.login", target: "chatgpt-web" }, { action: "agent.cancel" }] });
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
  it("cloudflare named and quick; quick is public while running", () => {
    expect(by(snap(), "cloudflare-named").status).toBe("Not set up");
    const running = snap({ cloudflare: { namedEnabled: false, hasNamedToken: true, named: { configured: false }, quick: { configured: true, state: "ready", routesReady: true, url: "https://x.trycloudflare.com/?token=SECRETSECRETSECRETSECRETSECRET" } } });
    expect(by(running, "cloudflare-named").status).toBe("Off");
    const q = by(running, "cloudflare-quick");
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

describe("the sidebar and the Control Center", () => {
  it("sidebar and Control Center read the same summaries", () => {
    const st = state({ snapshot: snap({ coordination: coord({ state: "none", role: "nobody" }) }), agents: [task()] });
    const shell = shellOf(st, "overview");
    expect(shell.workspace.status).toBe(workspaceRows(st)[0]!.description);
    expect(shell.activity.rows.find((r) => r.id === "gateway")!.value).toBe(workspaceRows(st)[1]!.description);
    expect(shell.nav.flatMap((g) => g.items).find((n) => n.route === "agents")!.badge).toBe(1);
    expect(readiness(st).attention.map((a) => a.id)).toEqual(["workspace", "tasks-need-you"]);
  });
});

describe("every Control Center page is built from state, never from demo content", () => {
  it("renders all routes in a healthy and in a broken state, and is JSON-safe", () => {
    const healthy = state({ agents: [task(), task({ agentId: "b", state: "completed", resultJson: { ok: true } })], trace: traceView({ rows: [traceCall()], total: 1 }), memory: [{ id: "m", scope: "workspace", kind: "fact", text: "uses pnpm", source: "user", principal: "u", confidence: 1, verified: true, createdAtUnixMs: NOW - 1000 }], skills: { list: [{ name: "deploy", description: "d", scope: "project", location: "C:\\Users\\x\\.github\\skills\\deploy", shadows: [], userInvocable: true, disableModelInvocation: false }], problems: [] } });
    const broken = state({ snapshot: snap({ link: { state: "failed", reason: "cannot start" } }), info: undefined, infoError: "down", accounts: undefined, agents: undefined, agentsError: "no host", trace: undefined, work: undefined, workError: "no host", skills: undefined, skillsError: "no host", memory: undefined, memoryError: "no native" });
    for (const route of ROUTES) for (const st of [healthy, broken]) {
      const p = pageOf(route, st, freshView());
      expect(p.route).toBe(route);
      expect(p.blocks.length, route).toBeGreaterThan(0);
      expect(JSON.parse(JSON.stringify(p))).toEqual(p);
      // What's New is built from the editor's own facts, not from gateway topics, so it asks for none.
      if (route !== "whatsNew") expect(topicsFor(route).length, route).toBeGreaterThan(0);
    }
    // Nothing needs the reader: no attention panel, the page starts with what is running.
    const quiet = state({ agents: [task({ state: "completed", resultJson: { ok: true } })] });
    expect(pageOf("overview", quiet, freshView()).blocks.some((b) => b.t === "card")).toBe(false);
    expect(JSON.stringify(pageOf("overview", broken, freshView()))).toContain("CodeMCP needs attention");
    expect(JSON.stringify(pageOf("agents", broken, freshView()))).toContain("Chat tasks are unavailable");
  });
  it("the overview offers activation once, without a state badge, and tells idle from healthy", () => {
    const st = state({ snapshot: snap({ coordination: coord({ state: "none", role: "nobody", holderLabel: null }) }), operations: operations([]) });
    const blocks = pageOf("overview", st, freshView()).blocks;
    const card = blocks.find((b) => b.t === "card")!;
    expect(card).toMatchObject({ icon: "folder", button: { action: "workspace.activate", primary: true } });
    expect(card).not.toHaveProperty("status");
    const items = blocks.flatMap((b) => (b.t === "rows" ? b.items : []));
    expect(items.filter((r) => r.aside === "Connections")).toEqual([]);
    expect(items.find((r) => r.id === "operations")?.status).toMatchObject({ label: "Nothing running", tone: "neutral", icon: "circle-outline" });
  });
  it("every button is a route or an allowlisted action, and actions that need a target carry one", () => {
    const st = state({ agents: [task(), task({ agentId: "b", state: "failed", resumable: true }), task({ agentId: "c", state: "completed", resultJson: 1 })], snapshot: snap({ openai: { enabled: true, tunnelId: "t", hasCredential: true, state: "connected" } }) });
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
  it("agents page: the manual workflow is explained, filters count, the selected task has one primary step and never prints the reply", () => {
    const st = state({ agents: [task({ result: "SECRET-REPLY-TEXT", resultJson: { a: "SECRET-JSON" }, state: "completed" }), task({ agentId: "b" })] });
    const p = pageOf("agents", st, { ...freshView(), selectedAgent: "agent-1" });
    const json = JSON.stringify(p);
    expect(json).toContain("How chat tasks work");
    expect(json).toContain("does not send messages for you");
    expect(json).not.toContain("SECRET-REPLY-TEXT");
    expect(json).not.toContain("SECRET-JSON");
    const split = p.blocks.find((b) => b.t === "split");
    const toolbar = split?.t === "split" ? split.primary.find((b) => b.t === "toolbar") : undefined;
    expect(toolbar?.t === "toolbar" && toolbar.pickers?.[0]?.options.map((o) => o.label)).toEqual(["All tasks (2)", "Needs you (1)", "In progress (0)", "Blocked or failed (0)", "Finished (1)"]);
    const filtered = pageOf("agents", st, { ...freshView(), agentFilter: "needs" }).blocks.find((b) => b.t === "split");
    const needs = filtered?.t === "split" ? filtered.primary.flatMap((b) => (b.t === "rows" ? b.items : [])) : [];
    expect(needs.map((i) => i.id)).toEqual(["agent.b"]);
    const card = filtered?.t === "split" ? filtered.detail.find((b) => b.t === "card") : undefined;
    expect(card?.t === "card" && card.button).toMatchObject({ action: "agent.openChat", target: "b" });
    expect(card?.t === "card" && card.buttons?.map((b) => [b.action, b.primary])).toEqual([["agent.copyPrompt", undefined]]);
    const state_ = filtered?.t === "split" ? filtered.detail.find((b) => b.t === "status") : undefined;
    expect(state_?.t === "status" && state_.menu?.[0]).toMatchObject({ action: "agent.cancel", target: "b", danger: true });
    expect(split?.t === "split" && split.detailKey).toBe("agent-1");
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
    const st = state({ agents: [task({ promptPreview: evil, statusMessage: evil, agentId: "a-1" })], accounts: [provider({ name: evil })] });
    const p = pageOf("agents", st, { ...freshView(), selectedAgent: "a-1" });
    const json = JSON.stringify(p);
    expect(json.length).toBeLessThan(12_000);
    // The page renders every string with textContent; the host side only has to keep strings bounded and flat.
    for (const m of json.matchAll(/"(?:title|text|subtitle)":"([^"]*)"/g)) expect((m[1] ?? "").length, m[1]).toBeLessThanOrEqual(400);
  });
  it("tools pages are unavailable-honest, bounded and filterable", () => {
    const rows = Array.from({ length: 250 }, (_, i) => traceCall({ firstSeq: 1000 - i, spanId: `sp-${String(i).padStart(32, "0")}`, tool: i % 2 ? "read_file" : "run_command", principal: i % 2 ? "alice" : "bob" }));
    // Every row the feed holds is drawn (the feed pages by cursor), and older calls can still be asked for.
    const page = pageOf("tools.activity", state({ trace: traceView({ rows, total: 600, hasMore: true }) }), freshView()).blocks;
    expect(page.flatMap((b) => (b.t === "rows" ? b.items : []))).toHaveLength(250);
    expect(JSON.stringify(page)).toContain("Showing 250 of 600.");
    expect(page.flatMap((b) => (b.t === "buttons" ? b.items : [])).map((b) => b.action)).toContain("ui.trace.more");
    expect(JSON.stringify(pageOf("tools.activity", state({ trace: undefined }), freshView()))).toContain("has not answered");
    expect(JSON.stringify(pageOf("tools.memory", state({ memory: undefined }), freshView()))).toContain("Memory unavailable");
    expect(JSON.stringify(pageOf("tools.skills", state({ skills: undefined, skillsError: "host gone" }), freshView()))).toContain("host gone");
  });
  it("every page opens with the destinations in the same groups and order, and exactly one is current", () => {
    for (const route of ROUTES.filter((r) => !isDetailRoute(r))) {
      const shell = shellOf(state(), route);
      expect(shell.nav.map((g) => [g.label, g.items.map((n) => n.route)])).toEqual([
        ["Overview", ["overview"]],
        ["Work", ["operations", "agents", "plans", "tools.activity"]],
        ["Access", ["connections", "authentication", "permissions"]],
        ["Integrations", ["capabilities", "backends", "browser", "telegram"]],
        ["System", ["runtimes", "diagnostics", "settings", "whatsNew", "about"]],
      ]);
      const current = shell.nav.flatMap((g) => g.items).filter((n) => n.active);
      expect(current, route).toHaveLength(1);
      expect(current[0]!.route).toBe(route.startsWith("tools.") ? "tools.activity" : route === "managed" ? "agents" : route);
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
  const withAbout = (extra: Record<string, unknown> = {}) => state({ features: { remoteName: undefined, appName: "Visual Studio Code", uiKind: "desktop", trusted: true, about }, ...extra });
  it("shows the version, the short commit and the full repository address", () => {
    const json = JSON.stringify(pageOf("about", withAbout(), freshView()));
    expect(json).toContain("abc12345");
    expect(json).toContain("0.1.0");
    expect(json).toContain("https://github.com/mewisme/codemcp");
  });
  it("marks a build with uncommitted changes and warns when the gateway runs another version", () => {
    const json = JSON.stringify(pageOf("about", withAbout({ info: { ...info(), version: "9.9.9" } }), freshView()));
    expect(json).toContain("The gateway is a different version");
    expect(JSON.stringify(pageOf("about", state({ features: { remoteName: undefined, appName: "Visual Studio Code", uiKind: "desktop", trusted: true, about: { ...about, dirty: true } } }), freshView()))).toContain("uncommitted");
  });
});
