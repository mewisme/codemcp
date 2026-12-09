import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseGrantPage, parseOAuthStatus, type GrantPage, type OAuthStatus } from "../src/ui/oauth.js";
import { ACTIONS } from "../src/ui/presentation/actions.js";
import type { Button } from "../src/ui/presentation/actions.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { oauthBadge, oauthRow, oauthView } from "../src/ui/presentation/oauth-page.js";
import { freshView, pageOf, shellOf, topicsFor } from "../src/ui/presentation/pages.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { workspaceRows } from "../src/ui/presentation/sidebar.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import { GRANT, STATUS } from "./support/oauth.js";
import { coord, info, snap, state } from "./support/ui-state.js";

const status = (over: Record<string, unknown> = {}): OAuthStatus => parseOAuthStatus({ ...STATUS, ...over })!;
const grants = (rows: unknown[], total = rows.length, offset = 0): GrantPage => parseGrantPage({ grants: rows, total }, offset)!;
const flatBlocks = (bs: Block[]): Block[] => bs.flatMap((b) => (b.t === "disclosure" ? [b, ...flatBlocks(b.blocks)] : [b]));
const buttons = (bs: Block[]): Button[] => flatBlocks(bs).flatMap((b) => (b.t === "buttons" ? b.items : b.t === "banner" ? (b.actions ?? []) : b.t === "list" ? b.items.flatMap((i) => i.actions ?? []) : []));
const page = (st = state()) => pageOf("connections", st, freshView());
const button = (st: ReturnType<typeof state>, label: string): Button | undefined => buttons(page(st).blocks).find((b) => b.label === label);

describe("the OAuth badge never claims more than the gateway said", () => {
  it.each([
    [{}, "Ready", "ok"],
    [{ lastSelfTest: { at: 1, ok: true } }, "Ready", "ok"],
    [{ lastSelfTest: { at: 1, ok: false } }, "Ready, but the last test failed", "warn"],
    [{ state: "unreachable" }, "Unreachable", "error"],
    [{ state: "starting" }, "Starting…", "warn"],
    [{ state: "error" }, "Error", "error"],
    [{ state: "awaiting_approval", pendingConsents: 2 }, "2 awaiting approval", "warn"],
    [{ enabled: false, state: "not_configured", publicHost: "" }, "Not configured", "neutral"],
    [{ enabled: false, state: "not_configured", publicHost: "mcp.example.com" }, "Off", "neutral"],
    [{ enabled: true, state: "not_configured" }, "Needs an HTTPS URL", "warn"],
  ])("%j → %s", (over, label, tone) => {
    expect(oauthBadge(status(over))).toMatchObject({ label, tone });
  });
  it("is unknown, not ready, while detached or before the first answer", () => {
    expect(oauthView(state({ snapshot: snap({ link: { state: "stopped" } }), oauth: status() })).badge.label).toMatch(/^Unknown/);
    expect(oauthView(state()).badge.label).toBe("Checking…");
    expect(oauthView(state({ oauthError: "unreadable" })).badge.label).toBe("Unavailable");
  });
});

describe("Connections page", () => {
  it("keeps OAuth, OpenAI, Cloudflare and chat providers as four separate labels", () => {
    const facts = page(state({ oauth: status() })).blocks.find((b) => b.t === "facts" && b.items.some((i) => i.k.startsWith("OAuth connection")));
    expect(facts && facts.t === "facts" ? facts.items.map((i) => i.k) : []).toEqual(["OAuth connection (MCP clients)", "OpenAI Secure Tunnel", "Cloudflare ingress", "Chat providers (ChatGPT Web, Claude Chat)"]);
  });
  it("keeps the earlier connections list and its authentication notes", () => {
    const p = page(state({ oauth: status() }));
    const list = p.blocks.find((b) => b.t === "list" && b.label === "Connections");
    expect(list && list.t === "list" ? list.items.map((i) => i.title) : []).toEqual(["Local MCP", "OpenAI Secure Tunnel", "Cloudflare Named Tunnel", "Cloudflare Quick Tunnel (development only)"]);
    expect(JSON.stringify(p)).toContain("Advanced: how each connection is authenticated");
  });
  it("disables Copy MCP URL with a reason until the gateway says ready or awaiting approval", () => {
    expect(button(state({ oauth: status() }), "Copy MCP URL")?.disabledReason).toBeUndefined();
    expect(button(state({ oauth: status({ state: "awaiting_approval" }) }), "Copy MCP URL")?.disabledReason).toBeUndefined();
    for (const over of [{ state: "starting" }, { state: "unreachable" }, { state: "error" }, { enabled: false, state: "not_configured" }]) expect(button(state({ oauth: status(over) }), "Copy MCP URL")?.disabledReason, JSON.stringify(over)).toBeTruthy();
    expect(button(state(), "Copy MCP URL")?.disabledReason).toBeTruthy();
  });
  it("offers Enable when off and Disable when on, Set or Change URL, a Test that needs OAuth on, and the three modes", () => {
    const off = state({ oauth: status({ enabled: false, state: "not_configured", issuer: null, mcpUrl: null }), info: info({ localAuth: "bearer" }) });
    expect(button(off, "Enable")?.primary).toBe(true);
    expect(button(off, "Set HTTPS URL…")).toBeDefined();
    expect(button(off, "Test connection")?.disabledReason).toBeTruthy();
    const on = state({ oauth: status(), info: info({ localAuth: "bearer" }) });
    expect(button(on, "Disable")).toBeDefined();
    expect(button(on, "Change HTTPS URL…")).toBeDefined();
    expect(button(on, "Test connection")?.disabledReason).toBeUndefined();
    const radios = page(on).blocks.find((b) => b.t === "radios");
    expect(radios && radios.t === "radios" ? radios.items.map((i) => [i.id, i.label, i.checked]) : []).toEqual([
      ["oauth", "OAuth (recommended for remote clients)", true], ["bearer", "Bearer token (local)", false], ["none", "No authentication (local dev only — loopback only)", false],
    ]);
  });
  it("selects Bearer token when OAuth is off and the gateway says so, and none while the gateway has not said", () => {
    const sel = (st: ReturnType<typeof state>): string[] => { const r = page(st).blocks.find((b) => b.t === "radios"); return r && r.t === "radios" ? r.items.filter((i) => i.checked).map((i) => i.id) : []; };
    expect(sel(state({ oauth: status({ enabled: false, state: "not_configured" }), info: info({ localAuth: "bearer" }) }))).toEqual(["bearer"]);
    expect(sel(state({ oauth: status({ enabled: false, state: "not_configured" }), info: info({ localAuth: "none" }) }))).toEqual(["none"]);
    expect(sel(state())).toEqual([]);
  });
  it("shows a persistent warning, with a way back, only while the local endpoint needs no authentication", () => {
    const none = page(state({ oauth: status({ enabled: false, state: "not_configured" }), info: info({ localAuth: "none" }) }));
    const banner = none.blocks[0];
    expect(banner).toMatchObject({ t: "banner", tone: "warn", title: "No authentication is on for the local MCP endpoint" });
    expect(banner?.t === "banner" ? banner.actions?.[0] : undefined).toMatchObject({ action: "oauth.setMode", target: "bearer" });
    expect(page(state({ oauth: status(), info: info({ localAuth: "bearer" }) })).blocks.some((b) => b.t === "banner" && b.title.startsWith("No authentication"))).toBe(false);
  });
  it("says that choosing OAuth does not publish a tunnel, shows the local address to route, and the troubleshooting list in plain words", () => {
    const text = JSON.stringify(page(state({ oauth: status() })));
    expect(text).toContain("does not publish a tunnel");
    expect(text).toContain("http://127.0.0.1:8790");
    for (const w of ["HTTPS URL does not match", "Metadata is not reachable", "dynamic registration", "PKCE", "Authorization was refused", "refresh token expired"]) expect(text, w).toContain(w);
    expect(flatBlocks(page(state({ oauth: status() })).blocks).some((b) => b.t === "disclosure" && b.summary === "Advanced")).toBe(true);
  });
  it("renders the self-test as pass and fail words with no raw JSON", () => {
    const p = page(state({ oauth: status(), oauthTest: { ok: false, checks: [{ id: "metadata.reachable", ok: false, detail: "HTTP 502" }, { id: "pkce", ok: true, detail: "" }] } }));
    const list = p.blocks.find((b) => b.t === "list" && b.label === "Connection test");
    expect(list && list.t === "list" ? list.items.map((i) => [i.title, i.status?.label]) : []).toEqual([["metadata reachable", "Failed"], ["pkce", "Passed"]]);
    const texts = list && list.t === "list" ? list.items.flatMap((i) => [i.title, i.subtitle ?? "", i.status?.label ?? ""]) : [];
    expect(texts.join(" ")).not.toMatch(/[{}[\]]/);
  });
  it("offers Review pending only when a consent waits and puts the count on the navigation", () => {
    expect(button(state({ oauth: status({ state: "awaiting_approval", pendingConsents: 2 }) }), "Review pending connection…")?.action).toBe("oauth.reviewPending");
    expect(button(state({ oauth: status() }), "Review pending connection…")).toBeUndefined();
    const nav = shellOf(state({ oauth: status({ state: "awaiting_approval", pendingConsents: 2 }) }), "overview").nav[0]!.items.find((i) => i.route === "connections");
    expect(nav).toMatchObject({ badge: 2, badgeLabel: "2 OAuth connections awaiting approval" });
  });
  it("fetches the OAuth facts only for the Connections page", () => {
    expect(topicsFor("connections")).toEqual(expect.arrayContaining(["info", "oauth", "oauthGrants"]));
    expect(topicsFor("providers")).not.toContain("oauth");
  });
});

describe("authorized clients", () => {
  const rowsOf = (st: ReturnType<typeof state>) => { const l = page(st).blocks.find((b) => b.t === "list" && b.label === "Authorized clients"); return l && l.t === "list" ? l.items : []; };
  it("lists identity, scopes with risk words, times, workspace and status, with Revoke only on active rows", () => {
    const st = state({ oauthGrants: grants([GRANT, { ...GRANT, id: "g-2", status: "revoked", scopes: ["execute"], clientDisplay: "Gone" }]) });
    const [a, b] = rowsOf(st);
    expect(a).toMatchObject({ title: "Acme", subtitle: "Verified document at acme.example", status: { label: "Active" } });
    expect(a!.meta!.join(" ")).toContain("Permissions: Read");
    expect(a!.meta!.join(" ")).toMatch(/last used never/);
    expect(a!.actions).toEqual([{ label: "Revoke…", icon: "trash", action: "oauth.revoke", target: "g-1", danger: true }]);
    expect(b!.status?.label).toBe("Revoked");
    expect(b!.meta![0]).toContain("Execute (high risk)");
    expect(b!.actions).toBeUndefined();
  });
  it("marks a client approved for another workspace as denied, in words", () => {
    const st = state({ oauthGrants: grants([{ ...GRANT, workspace: { identity: "other-ws", generation: 1 } }]) });
    expect(rowsOf(st)[0]!.status).toMatchObject({ label: "Denied: approved for another workspace", tone: "error" });
    expect(rowsOf(state({ oauthGrants: grants([GRANT]), snapshot: snap({ coordination: coord({ role: "other" }) }) }))[0]!.status?.label).toBe("Active"); // not holder: cannot tell, says nothing false
  });
  it("neutralises a hostile client name (markup and bidi) and never carries a secret field", () => {
    const hostile = "<script>alert(1)</script>\u202eevil";
    const st = state({ oauthGrants: grants([{ ...GRANT, clientDisplay: hostile, accessToken: "SECRET_ACCESS", refreshToken: "SECRET_REFRESH", clientSecret: "SECRET_CLIENT" }]) });
    const json = JSON.stringify(page(st));
    expect(json).not.toMatch(/SECRET_/);
    expect(json).not.toContain("\u202e");
    expect(json).toContain("⟦U+202E⟧");
  });
  it("pages by 20 with Next and Previous that say why they are disabled, and states the total", () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ ...GRANT, id: `g-${i}` }));
    const first = page(state({ oauthGrants: grants(rows, 45, 0) }));
    const [prev, next] = flatBlocks(first.blocks).flatMap((b) => (b.t === "buttons" && b.label === "Authorized clients pages" ? b.items : []));
    expect(prev).toMatchObject({ label: "Previous", disabledReason: "This is the first page." });
    expect(next?.disabledReason).toBeUndefined();
    expect(JSON.stringify(first)).toContain("Showing 1–20 of 45.");
    const last = flatBlocks(page(state({ oauthGrants: grants(rows.slice(0, 5), 45, 40) })).blocks).flatMap((b) => (b.t === "buttons" && b.label === "Authorized clients pages" ? b.items : []));
    expect(last[1]!.disabledReason).toBe("This is the last page.");
    expect(last[0]!.disabledReason).toBeUndefined();
    expect(flatBlocks(page(state({ oauthGrants: grants(rows.slice(0, 3), 3) })).blocks).some((b) => b.t === "buttons" && b.label === "Authorized clients pages")).toBe(false);
  });
  it("moves the page offset only to pages that exist", () => {
    const st = state({ oauthGrants: grants([GRANT], 45, 20) });
    expect(applyUi("oauth-page", "next", st, freshView())?.oauthOffset).toBe(40);
    expect(applyUi("oauth-page", "prev", st, freshView())?.oauthOffset).toBe(0);
    expect(applyUi("oauth-page", "prev", state({ oauthGrants: grants([GRANT], 45, 0) }), freshView())).toBeUndefined();
    expect(applyUi("oauth-page", "next", state({ oauthGrants: grants([GRANT], 45, 40) }), freshView())).toBeUndefined();
    expect(applyUi("oauth-page", "sideways", st, freshView())).toBeUndefined();
    expect(applyUi("oauth-page", undefined, st, freshView())).toBeUndefined();
  });
  it("explains Reconnect and has Revoke all only when something is active", () => {
    const st = state({ oauth: status(), oauthGrants: grants([GRANT]) });
    expect(JSON.stringify(page(st))).toContain("run its own connect flow again");
    expect(button(st, "Revoke all…")?.disabledReason).toBeUndefined();
    expect(button(state({ oauth: status({ grants: { active: 0, total: 1 } }), oauthGrants: grants([{ ...GRANT, status: "expired" }]) }), "Revoke all…")?.disabledReason).toBeTruthy();
  });
});

describe("what a page button can reach", () => {
  const manifest = JSON.parse(readFileSync(join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "package.json"), "utf8")) as { contributes: { commands: { command: string; title: string; category: string }[] } };
  const titles = new Map(manifest.contributes.commands.map((c) => [c.command, c]));

  it("contributes the three commands the product asks for, with their exact titles", () => {
    expect(titles.get("codemcp.oauth.reviewPending")).toMatchObject({ title: "Review Pending OAuth Connection…", category: "CodeMCP" });
    expect(titles.get("codemcp.oauth.showClients")).toMatchObject({ title: "Show Authorized MCP Clients…", category: "CodeMCP" });
    expect(titles.get("codemcp.oauth.copyUrl")).toMatchObject({ title: "Copy OAuth MCP URL", category: "CodeMCP" });
  });
  it("maps every OAuth action onto a contributed command and nothing else", () => {
    const ids = Object.keys(ACTIONS).filter((k) => k.startsWith("oauth."));
    expect(ids.sort()).toEqual(["oauth.copyUrl", "oauth.disable", "oauth.enable", "oauth.reviewPending", "oauth.revoke", "oauth.revokeAll", "oauth.setMode", "oauth.setPublicUrl", "oauth.test"]);
    for (const id of ids) { const spec = ACTIONS[id as keyof typeof ACTIONS]; expect(spec.kind === "command" && titles.has(spec.command), id).toBe(true); }
  });
  it("accepts only known modes and listed grants as targets, and the page can name no other thing", () => {
    const st = state({ oauthGrants: grants([GRANT]) });
    expect(knownTarget("authMode", "codemcp.oauth.setMode", "none", st)).toBe(true);
    expect(knownTarget("authMode", "codemcp.oauth.setMode", "anything", st)).toBe(false);
    expect(knownTarget("grant", "codemcp.oauth.revoke", "g-1", st)).toBe(true);
    expect(knownTarget("grant", "codemcp.oauth.revoke", "g-9", st)).toBe(false);
    expect(knownTarget("grant", "codemcp.oauth.revoke", "g-1", state())).toBe(false);
    expect(decodeWebviewMessage({ type: "action", action: "oauth.revoke" })).toBeUndefined(); // a revoke needs a target
    expect(decodeWebviewMessage({ type: "action", action: "oauth.setMode" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "action", action: "oauth.revoke", target: "g-1" })).toEqual({ type: "action", action: "oauth.revoke", target: "g-1" });
    expect(decodeWebviewMessage({ type: "action", action: "oauth.copyUrl", target: "x y" })).toBeUndefined();
  });
});

describe("sidebar", () => {
  const row = (st: ReturnType<typeof state>) => workspaceRows(st).find((r) => r.id === "ws.connections");
  it("adds a Connections row only when OAuth is on, a consent waits, or authentication is off, and it only navigates", () => {
    expect(row(state())).toBeUndefined();
    expect(row(state({ oauth: status({ enabled: false, state: "not_configured" }) }))).toBeUndefined();
    expect(row(state({ oauth: status() }))).toMatchObject({ label: "Connections", description: "OAuth: ready", command: { command: "codemcp.controlCenter.open", args: ["connections"] } });
    expect(row(state({ oauth: status({ state: "awaiting_approval", pendingConsents: 2 }) }))?.description).toBe("OAuth: 2 awaiting approval");
    expect(row(state({ oauth: status({ lastSelfTest: { at: 1, ok: false } }) }))?.description).toBe("OAuth: ready, but the last test failed");
    expect(oauthRow(state({ oauth: status({ enabled: false, state: "not_configured" }), info: info({ localAuth: "none" }) }))).toMatchObject({ description: "No authentication (loopback only)", tone: "warn", icon: "warning" });
  });
  it("leaves the default sidebar as it was", () => {
    expect(workspaceRows(state()).map((n) => n.label)).toEqual(["demo", "MCP Gateway", "Permissions", "Operations", "Open Control Center"]);
  });
});
