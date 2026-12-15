import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseClientList, parseGrantPage, parseOAuthStatus, type GrantPage, type OAuthStatus } from "../src/ui/oauth.js";
import { ACTIONS } from "../src/ui/presentation/actions.js";
import type { Button } from "../src/ui/presentation/actions.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { authenticationVerdict, oauthBadge, oauthRow, oauthView, type AuthTab } from "../src/ui/presentation/oauth-page.js";
import { freshView, pageOf, shellOf, topicsFor } from "../src/ui/presentation/pages.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { workspaceRows } from "../src/ui/presentation/sidebar.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import { GRANT, STATUS } from "./support/oauth.js";
import { coord, info, snap, state } from "./support/ui-state.js";
import { manifestText } from "./support/manifest.js";

const status = (over: Record<string, unknown> = {}): OAuthStatus => parseOAuthStatus({ ...STATUS, ...over })!;
const grants = (rows: unknown[], total = rows.length, offset = 0): GrantPage => parseGrantPage({ grants: rows, total }, offset)!;
const flatBlocks = (bs: Block[]): Block[] => bs.flatMap((b) => (b.t === "disclosure" ? [b, ...flatBlocks(b.blocks)] : [b]));
const buttons = (bs: Block[]): Button[] => flatBlocks(bs).flatMap((b) => (b.t === "buttons" ? b.items : b.t === "banner" ? (b.actions ?? []) : b.t === "list" ? b.items.flatMap((i) => i.actions ?? []) : b.t === "grid" ? b.rows.flatMap((r) => r.actions ?? []) : []));
const page = (st = state(), tab: AuthTab = "overview") => pageOf("authentication", st, { ...freshView(), authTab: tab });
const button = (st: ReturnType<typeof state>, label: string, tab: AuthTab = "overview"): Button | undefined => buttons(page(st, tab).blocks).find((b) => b.label === label);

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
    [{ enabled: true, state: "not_configured" }, "Starting…", "warn"],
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
  it("lists the four transports and leaves OAuth to the Authentication page", () => {
    const p = pageOf("connections", state({ oauth: status() }), freshView());
    const grid = p.blocks.find((b) => b.t === "grid" && b.label === "Connections");
    expect(grid?.t === "grid" ? grid.rows.map((r) => r.cells[0]!.text) : []).toEqual(["Local MCP", "OpenAI Secure Tunnel", "Cloudflare Named Tunnel", "Cloudflare Quick Tunnel (development only)"]);
    expect(grid?.t === "grid" ? grid.rows.every((r) => r.actions?.[0]?.action === "ui.connections.tab") : false).toBe(true);
    expect(JSON.stringify(p)).not.toMatch(/Authorized clients|Copy MCP URL|discovery/i);
    expect(buttons(p.blocks).some((b) => b.route === "authentication")).toBe(true);
  });
  it("does not fetch OAuth facts, which the Authentication page owns", () => {
    expect(topicsFor("connections")).not.toContain("oauth");
    expect(topicsFor("connections")).not.toContain("oauthGrants");
  });
});

describe("Authentication page", () => {
  it("says discovery passed but client authorization is not verified, until a client has been approved", () => {
    const none = status({ lastSelfTest: { at: 1, ok: true }, grants: { active: 0, total: 0 } });
    expect(authenticationVerdict(state({ oauth: none }))).toEqual({ discovery: "Discovery checks passed", clients: "Client authorization not verified (no client has signed in and been approved)" });
    const banner = page(state({ oauth: none })).blocks.find((b) => b.t === "banner" && b.title.startsWith("OAuth:"));
    expect(banner && banner.t === "banner" ? banner.text : "").toContain("Discovery checks passed · Client authorization not verified");
    expect(JSON.stringify(page(state({ oauth: none })))).not.toMatch(/fully working|authenticated successfully/i);
    expect(authenticationVerdict(state({ oauth: status() })).clients).toBe("1 client authorized");
  });
  it("keeps a failure the gateway reported visible, with its code, instead of a green summary", () => {
    const failing = status({ state: "error", error: { code: "invalid_client", message: "unknown or unusable client" }, lastSelfTest: { at: 1, ok: true } });
    const banner = page(state({ oauth: failing })).blocks.find((b) => b.t === "banner" && b.title.startsWith("OAuth:"));
    expect(banner).toMatchObject({ tone: "error", title: "OAuth: Error" });
    expect(banner && banner.t === "banner" ? banner.text : "").toContain("invalid_client");
    expect(JSON.stringify(page(state({ oauth: failing }), "diagnostics"))).toContain("invalid_client");
  });
  it("labels the self-test as discovery and never as a client sign-in", () => {
    expect(button(state({ oauth: status() }), "Run discovery check")).toBeDefined();
    expect(JSON.stringify(page(state({ oauth: status() })))).toContain("does not prove that a client");
  });
  it("shows one section at a time, always with the section chips first after any warning", () => {
    for (const tab of ["overview", "clients", "configuration", "diagnostics"] as const) {
      const chips = page(state({ oauth: status() }), tab).blocks.find((b) => b.t === "filters");
      expect(chips && chips.t === "filters" ? chips.items.filter((i) => i.active).map((i) => i.target) : []).toEqual([tab]);
    }
  });
  it("disables Copy MCP URL with a reason until the gateway says ready or awaiting approval", () => {
    expect(button(state({ oauth: status() }), "Copy MCP URL")?.disabledReason).toBeUndefined();
    expect(button(state({ oauth: status({ state: "awaiting_approval" }) }), "Copy MCP URL")?.disabledReason).toBeUndefined();
    for (const over of [{ state: "starting" }, { state: "unreachable" }, { state: "error" }, { enabled: false, state: "not_configured" }]) expect(button(state({ oauth: status(over) }), "Copy MCP URL")?.disabledReason, JSON.stringify(over)).toBeTruthy();
    expect(button(state(), "Copy MCP URL")?.disabledReason).toBeTruthy();
  });
  it("offers Enable when off and Disable when on, own-URL button, a discovery check that needs OAuth on, and the three modes", () => {
    const off = state({ oauth: status({ enabled: false, state: "not_configured", ingress: "auto", issuer: null, mcpUrl: null }), info: info({ localAuth: "bearer" }) });
    expect(button(off, "Enable")?.primary).toBe(true);
    expect(button(off, "Use my own HTTPS URL", "configuration")).toBeDefined();
    expect(button(off, "Run discovery check")?.disabledReason).toBeTruthy();
    const on = state({ oauth: status(), info: info({ localAuth: "bearer" }) });
    expect(button(on, "Disable")).toBeDefined();
    expect(button(on, "Change my own HTTPS URL", "configuration")).toBeDefined();
    expect(button(on, "Run discovery check")?.disabledReason).toBeUndefined();
    const radios = page(on, "configuration").blocks.find((b) => b.t === "radios");
    expect(radios && radios.t === "radios" ? radios.items.map((i) => [i.id, i.label, i.checked]) : []).toEqual([
      ["oauth", "OAuth (recommended for remote clients)", true], ["bearer", "Bearer token (all connections)", false], ["none", "No authentication (local dev only — loopback only)", false],
    ]);
  });
  it("selects Bearer token when OAuth is off and the gateway says so, and none while the gateway has not said", () => {
    const sel = (st: ReturnType<typeof state>): string[] => { const r = page(st, "configuration").blocks.find((b) => b.t === "radios"); return r && r.t === "radios" ? r.items.filter((i) => i.checked).map((i) => i.id) : []; };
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
    const text = JSON.stringify(page(state({ oauth: status() }), "configuration"));
    expect(text).toContain("does not publish a tunnel");
    expect(text).toContain("http://127.0.0.1:8790");
    const diag = JSON.stringify(page(state({ oauth: status() }), "diagnostics"));
    for (const w of ["HTTPS URL does not match", "Metadata is not reachable", "dynamic registration", "PKCE", "Authorization was refused", "refresh token expired"]) expect(diag, w).toContain(w);
    expect(flatBlocks(page(state({ oauth: status() }), "diagnostics").blocks).some((b) => b.t === "disclosure" && b.summary === "Troubleshooting")).toBe(true);
  });
  it("renders the self-test as pass and fail words with no raw JSON", () => {
    const p = page(state({ oauth: status(), oauthTest: { ok: false, checks: [{ id: "metadata.reachable", ok: false, detail: "HTTP 502" }, { id: "pkce", ok: true, detail: "" }] } }), "diagnostics");
    const list = p.blocks.find((b) => b.t === "list" && b.label === "Discovery checks");
    expect(list && list.t === "list" ? list.items.map((i) => [i.title, i.status?.label]) : []).toEqual([["metadata reachable", "Failed"], ["pkce", "Passed"]]);
    const texts = list && list.t === "list" ? list.items.flatMap((i) => [i.title, i.subtitle ?? "", i.status?.label ?? ""]) : [];
    expect(texts.join(" ")).not.toMatch(/[{}[\]]/);
  });
  it("offers Review pending only when a consent waits and puts the count on the navigation", () => {
    expect(button(state({ oauth: status({ state: "awaiting_approval", pendingConsents: 2 }) }), "Review pending connection")?.action).toBe("oauth.reviewPending");
    expect(button(state({ oauth: status() }), "Review pending connection")).toBeUndefined();
    const nav = shellOf(state({ oauth: status({ state: "awaiting_approval", pendingConsents: 2 }) }), "overview").nav[0]!.items.find((i) => i.route === "authentication");
    expect(nav).toMatchObject({ badge: 2, badgeLabel: "2 OAuth connections awaiting approval" });
  });
  it("fetches the OAuth facts only for the Authentication page", () => {
    expect(topicsFor("authentication")).toEqual(expect.arrayContaining(["info", "oauth", "oauthGrants"]));
    expect(topicsFor("providers")).not.toContain("oauth");
  });
});

describe("authorized clients", () => {
  const rowsOf = (st: ReturnType<typeof state>) => { const g = page(st, "clients").blocks.find((b) => b.t === "grid" && b.label === "Authorized clients"); return g?.t === "grid" ? g.rows : []; };
  it("lists identity, scopes with risk words, times, workspace and status, with Revoke only on active rows", () => {
    const st = state({ oauthGrants: grants([GRANT, { ...GRANT, id: "g-2", status: "revoked", scopes: ["execute"], clientDisplay: "Gone" }]) });
    const [a, b] = rowsOf(st);
    expect(a?.cells.map((c) => c.text).slice(0, 4)).toEqual(["Acme", "Verified document at acme.example", "Read", "Active"]);
    expect(a!.cells[2]!.text).toContain("Read");
    expect(a!.cells[5]!.text).toBe("never");
    expect(a!.actions).toEqual([{ label: "Revoke", icon: "trash", action: "oauth.revoke", target: "g-1", danger: true }]);
    expect(b!.cells[3]!.text).toBe("Revoked");
    expect(b!.cells[2]!.text).toContain("Execute (high risk)");
    expect(b!.actions).toEqual([{ label: "Delete", icon: "trash", action: "oauth.deleteRevoked", target: "g-2", danger: true }]);
  });
  it("marks a client approved for another workspace as denied, in words", () => {
    const st = state({ oauthGrants: grants([{ ...GRANT, workspace: { identity: "other-ws", generation: 1 } }]) });
    expect(rowsOf(st)[0]!.cells[3]).toMatchObject({ text: "Denied: approved for another workspace", tone: "error" });
    expect(rowsOf(state({ oauthGrants: grants([GRANT]), snapshot: snap({ coordination: coord({ role: "other" }) }) }))[0]!.cells[3]!.text).toBe("Active"); // not holder: cannot tell, says nothing false
  });
  it("neutralises a hostile client name (markup and bidi) and never carries a secret field", () => {
    const hostile = "<script>alert(1)</script>\u202eevil";
    const st = state({ oauthGrants: grants([{ ...GRANT, clientDisplay: hostile, accessToken: "SECRET_ACCESS", refreshToken: "SECRET_REFRESH", clientSecret: "SECRET_CLIENT" }]) });
    const json = JSON.stringify(page(st, "clients"));
    expect(json).not.toMatch(/SECRET_/);
    expect(json).not.toContain("\u202e");
    expect(json).toContain("⟦U+202E⟧");
  });
  it("pages by 20 with Next and Previous that say why they are disabled, and states the total", () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ ...GRANT, id: `g-${i}` }));
    const first = page(state({ oauthGrants: grants(rows, 45, 0) }), "clients");
    const [prev, next] = flatBlocks(first.blocks).flatMap((b) => (b.t === "buttons" && b.label === "Authorized clients pages" ? b.items : []));
    expect(prev).toMatchObject({ label: "Previous", disabledReason: "This is the first page." });
    expect(next?.disabledReason).toBeUndefined();
    expect(JSON.stringify(first)).toContain("Showing 1–20 of 45.");
    const last = flatBlocks(page(state({ oauthGrants: grants(rows.slice(0, 5), 45, 40) }), "clients").blocks).flatMap((b) => (b.t === "buttons" && b.label === "Authorized clients pages" ? b.items : []));
    expect(last[1]!.disabledReason).toBe("This is the last page.");
    expect(last[0]!.disabledReason).toBeUndefined();
    expect(flatBlocks(page(state({ oauthGrants: grants(rows.slice(0, 3), 3) }), "clients").blocks).some((b) => b.t === "buttons" && b.label === "Authorized clients pages")).toBe(false);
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
    expect(JSON.stringify(page(st, "clients"))).toContain("run its own connect flow again");
    expect(button(st, "Revoke all", "clients")?.disabledReason).toBeUndefined();
    const blocks = page(st, "clients").blocks;
    const bulkIndex = blocks.findIndex((b) => b.t === "buttons" && b.label === "Authorized clients actions");
    const gridIndex = blocks.findIndex((b) => b.t === "grid" && b.label === "Authorized clients");
    expect(bulkIndex).toBeGreaterThan(-1);
    expect(gridIndex).toBeGreaterThan(bulkIndex);
    const grid = blocks[gridIndex];
    expect(grid?.t === "grid" ? grid.head : []).toEqual(["Client", "Identity", "Permissions", "Status", "Connected", "Last used", "Expires", "Workspace"]);
    expect(grid?.t === "grid" ? grid.pagination : undefined).toBe(false);

    expect(button(state({ oauth: status({ grants: { active: 0, total: 1 } }), oauthGrants: grants([{ ...GRANT, status: "expired" }]) }), "Revoke all", "clients")?.disabledReason).toBeTruthy();
  });
});

describe("connector clients section", () => {
  const clients = parseClientList({ clients: [{ clientId: "cm_app_abc123", name: "Gemini", redirectUris: ["https://gemini.example/cb"], createdMs: 1 }] })!;
  it("lists each client with a danger Delete button and offers Create client", () => {
    const st = state({ oauth: status(), oauthGrants: grants([GRANT]), oauthClients: clients });
    const p = page(st, "clients");
    const json = JSON.stringify(p);
    expect(json).toContain("Connectors that need a client ID");
    expect(json).toContain("cm_app_abc123");
    expect(json).toContain("https://gemini.example/cb");
    expect(button(st, "Delete", "clients")).toEqual({ label: "Delete", icon: "trash", action: "oauth.client.delete", target: "cm_app_abc123", danger: true });
    expect(button(st, "Create client", "clients")).toMatchObject({ action: "oauth.client.create" });
  });
  it("shows the empty state and the Create button without any client, and a banner when the list failed", () => {
    expect(JSON.stringify(page(state({ oauth: status(), oauthGrants: grants([]), oauthClients: parseClientList({ clients: [] })! }), "clients"))).toContain("No connector client");
    expect(button(state({ oauthClientsError: "boom" }), "Create client", "clients")).toBeDefined();
    expect(JSON.stringify(page(state({ oauthClientsError: "boom" }), "clients"))).toContain("Connector clients unavailable");
  });
  it("is fetched with the authentication page and accepts only listed ids as a delete target", () => {
    expect(topicsFor("authentication")).toContain("oauthClients");
    const st = state({ oauthClients: clients });
    expect(knownTarget("oauthClient", "codemcp.oauth.client.delete", "cm_app_abc123", st)).toBe(true);
    expect(knownTarget("oauthClient", "codemcp.oauth.client.delete", "cm_app_other", st)).toBe(false);
    expect(knownTarget("oauthClient", "codemcp.oauth.client.delete", "cm_app_abc123", state())).toBe(false);
    expect(decodeWebviewMessage({ type: "action", action: "oauth.client.delete" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "action", action: "oauth.client.create" })).toEqual({ type: "action", action: "oauth.client.create" });
  });
});

describe("what a page button can reach", () => {
  const manifest = JSON.parse(manifestText(join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "package.json"))) as { contributes: { commands: { command: string; title: string; category: string }[] } };
  const titles = new Map(manifest.contributes.commands.map((c) => [c.command, c]));

  it("contributes the three commands the product asks for, with their exact titles", () => {
    expect(titles.get("codemcp.oauth.reviewPending")).toMatchObject({ title: "Review Pending OAuth Connection", category: "CodeMCP" });
    expect(titles.get("codemcp.oauth.showClients")).toMatchObject({ title: "Show Authorized MCP Clients", category: "CodeMCP" });
    expect(titles.get("codemcp.oauth.copyUrl")).toMatchObject({ title: "Copy OAuth MCP URL", category: "CodeMCP" });
  });
  it("maps every OAuth action onto a contributed command and nothing else", () => {
    const ids = Object.keys(ACTIONS).filter((k) => k.startsWith("oauth."));
    expect(ids.sort()).toEqual(["oauth.client.create", "oauth.client.delete", "oauth.copyUrl", "oauth.deleteRevoked", "oauth.disable", "oauth.enable", "oauth.reviewPending", "oauth.revoke", "oauth.revokeAll", "oauth.setMode", "oauth.setPublicUrl", "oauth.switchIngress", "oauth.test"]);
    for (const id of ids) { const spec = ACTIONS[id as keyof typeof ACTIONS]; expect(spec.kind === "command" && titles.has(spec.command), id).toBe(true); }
  });
  it("accepts only known modes and listed grants as targets, and the page can name no other thing", () => {
    const st = state({ oauthGrants: grants([GRANT]) });
    expect(knownTarget("authMode", "codemcp.oauth.setMode", "none", st)).toBe(true);
    expect(knownTarget("authMode", "codemcp.oauth.setMode", "anything", st)).toBe(false);
    expect(knownTarget("grant", "codemcp.oauth.revoke", "g-1", st)).toBe(true);
    const revoked = state({ oauthGrants: grants([{ ...GRANT, status: "revoked" }]) });
    expect(knownTarget("grant", "codemcp.oauth.deleteRevoked", "g-1", st)).toBe(false);
    expect(knownTarget("grant", "codemcp.oauth.deleteRevoked", "g-1", revoked)).toBe(true);
    expect(knownTarget("grant", "codemcp.oauth.deleteRevoked", "g-9", revoked)).toBe(false);
    expect(decodeWebviewMessage({ type: "action", action: "oauth.deleteRevoked", target: "g-1" })).toMatchObject({ action: "oauth.deleteRevoked", target: "g-1" });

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
  it("adds an Authentication row only when OAuth is on, a consent waits, or authentication is off, and it only navigates", () => {
    expect(row(state())).toBeUndefined();
    expect(row(state({ oauth: status({ enabled: false, state: "not_configured" }) }))).toBeUndefined();
    expect(row(state({ oauth: status() }))).toMatchObject({ label: "Authentication", description: "OAuth: ready", command: { command: "codemcp.controlCenter.open", args: ["authentication"] } });
    expect(row(state({ oauth: status({ state: "awaiting_approval", pendingConsents: 2 }) }))?.description).toBe("OAuth: 2 awaiting approval");
    expect(row(state({ oauth: status({ lastSelfTest: { at: 1, ok: false } }) }))?.description).toBe("OAuth: ready, but the last test failed");
    expect(oauthRow(state({ oauth: status({ enabled: false, state: "not_configured" }), info: info({ localAuth: "none" }) }))).toMatchObject({ description: "No authentication (loopback only)", tone: "warn", icon: "warning" });
  });
  it("leaves the default sidebar as it was", () => {
    expect(workspaceRows(state()).map((n) => n.label)).toEqual(["demo", "MCP Gateway", "Permissions", "Operations", "Open Control Center"]);
  });
});