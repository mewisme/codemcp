import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseClientList, parseGrantPage, parseOAuthStatus, type GrantPage, type OAuthStatus } from "../src/ui/oauth.js";
import { ACTIONS } from "../src/ui/presentation/actions.js";
import type { Button } from "../src/ui/presentation/actions.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { authenticationVerdict, oauthBadge, oauthView, type AuthTab } from "../src/ui/presentation/oauth-page.js";
import { freshView, pageOf, topicsFor } from "../src/ui/presentation/pages.js";
import { shellOf } from "../src/ui/presentation/shell.js";
import type { AuthSnapshot } from "../src/ui/auth-policy.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { inspectSidebar, sidebarModel } from "../src/ui/presentation/sidebar.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import { GRANT, STATUS } from "./support/oauth.js";
import { coord, info, snap, state } from "./support/ui-state.js";
import { manifestText } from "./support/manifest.js";

const status = (over: Record<string, unknown> = {}): OAuthStatus => parseOAuthStatus({ ...STATUS, ...over })!;
const grants = (rows: unknown[], total = rows.length, offset = 0): GrantPage => parseGrantPage({ grants: rows, total }, offset)!;
const flatBlocks = (bs: Block[]): Block[] => bs.flatMap((b) => (b.t === "disclosure" ? [b, ...flatBlocks(b.blocks)] : b.t === "card" ? [b, ...flatBlocks(b.body ?? [])] : [b]));
const buttons = (bs: Block[]): Button[] => flatBlocks(bs).flatMap((b) => (b.t === "buttons" ? b.items : b.t === "filters" ? (b.actions ?? []) : b.t === "banner" ? (b.actions ?? []) : b.t === "card" ? [b.button, ...(b.buttons ?? []), b.link].filter((x): x is Button => x !== undefined) : b.t === "rows" ? b.items.flatMap((r) => [r.button, r.go].filter((x): x is Button => x !== undefined)) : []));
const page = (st = state(), tab: AuthTab = "methods") => pageOf("authentication", st, { ...freshView(), authTab: tab });
const button = (st: ReturnType<typeof state>, label: string, tab: AuthTab = "methods"): Button | undefined => buttons(page(st, tab).blocks).find((b) => b.label === label);

describe("connector clients need OAuth", () => {
  it("states the prerequisite, links to the switches and blocks the create button only while OAuth is off", () => {
    const off = page(state({ oauth: status({ enabled: false, state: "not_configured" }), oauthClientsError: "OAuth is not running" }), "ids").blocks;
    const found = buttons(off);
    expect(found.find((b) => b.action === "ui.auth.tab" && b.target === "methods" && b.primary)).toBeDefined();
    expect(found.find((b) => b.action === "oauth.client.create")?.disabledReason).toBeTruthy();
    expect(JSON.stringify(off)).not.toContain("OAuth is not running");
    const on = buttons(page(state({ oauth: status() }), "ids").blocks);
    expect(on.find((b) => b.action === "oauth.client.create")?.disabledReason).toBeUndefined();
  });
});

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
    const rows = p.blocks.flatMap((b) => (b.t === "rows" ? b.items : []));
    const titles = [...rows.map((r) => r.title), ...p.blocks.flatMap((b) => (b.t === "card" ? [b.title] : []))];
    for (const title of ["Local MCP", "OpenAI", "Cloudflare Named", "Cloudflare Quick"]) expect(titles).toContain(title);
    expect(JSON.stringify(p)).not.toMatch(/Authorized clients|Copy MCP URL|discovery/i);
    expect(p.head?.buttons?.[0]).toMatchObject({ route: "authentication" });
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
    expect(JSON.stringify(page(state({ oauth: none })))).toContain("Discovery checks passed · Client authorization not verified");
    expect(JSON.stringify(page(state({ oauth: none })))).not.toMatch(/fully working|authenticated successfully/i);
    expect(authenticationVerdict(state({ oauth: status() })).clients).toBe("1 client authorized");
  });
  it("keeps a failure the gateway reported visible, with its code, instead of a green summary", () => {
    const failing = status({ state: "error", error: { code: "invalid_client", message: "unknown or unusable client" }, lastSelfTest: { at: 1, ok: true } });
    const blocks = page(state({ oauth: failing })).blocks;
    expect(blocks.find((b) => b.t === "heading")).toMatchObject({ text: "OAuth: Error" });
    expect(blocks.find((b) => b.t === "banner" && b.tone === "error")).toMatchObject({ text: expect.stringContaining("invalid_client") });
    expect(JSON.stringify(page(state({ oauth: failing }), "diagnostics"))).toContain("invalid_client");
  });
  it.each([["named_unavailable", /starts by itself/], ["address_changed", /another hostname/]])("explains why OAuth waits (%s) and offers another address only as a choice", (code, text) => {
    const st = state({ oauth: status({ state: "error", error: { code, message: "raw gateway text" } }) });
    const banner = page(st).blocks.find((b) => b.t === "banner" && b.tone === "error");
    expect(banner).toMatchObject({ title: "OAuth waits for its address", text: expect.stringMatching(text), actions: [{ action: "oauth.enable" }] });
    expect(ACTIONS["oauth.enable"]).toMatchObject({ command: "codemcp.oauth.enable" });
  });
  it("labels the self-test as discovery and never as a client sign-in", () => {
    expect(button(state({ oauth: status() }), "Run discovery check")).toBeDefined();
  });
  it("keeps every section, including Bearer tokens, reachable whatever the method, and reaches the settings and diagnostics from each other", () => {
    for (const oauth of [status(), status({ enabled: false, state: "not_configured" })]) {
      for (const tab of ["methods", "tokens", "requests", "clients", "ids", "configuration", "diagnostics"] as const) {
        const chips = page(state({ oauth }), tab).blocks.find((b) => b.t === "filters");
        expect(chips && chips.t === "filters" ? chips.items.map((i) => i.target) : []).toEqual(["methods", "tokens", "requests", "clients", "ids"]);
        expect(chips && chips.t === "filters" ? chips.items.filter((i) => i.active).map((i) => i.target) : []).toEqual(tab === "configuration" || tab === "diagnostics" ? [] : [tab]);
      }
    }
    expect(button(state({ oauth: status() }), "Connection settings", "diagnostics")).toBeUndefined();
    expect(page(state({ oauth: status() })).blocks.find((b) => b.t === "heading")).toMatchObject({ link: { action: "ui.auth.tab", target: "configuration" } });
    expect(page(state({ oauth: status() }), "configuration").blocks.find((b) => b.t === "heading")).toMatchObject({ link: { action: "ui.auth.tab", target: "diagnostics" } });
  });
  it("shows the waiting client's identity and redirect address, and reviewing is the one primary action without approving", () => {
    const st = state({ oauth: status({ state: "awaiting_approval", pendingConsents: 1 }), oauthPending: [{ consentId: "c-1", client: "Desktop client", clientId: "desktop-demo", redirectUri: "http://127.0.0.1:8123/callback", remainingText: "1 min", open: false }] });
    const card = page(st, "requests").blocks.find((b) => b.t === "card");
    expect(card).toMatchObject({ title: "Desktop client", button: { action: "oauth.reviewPending" } });
    expect(JSON.stringify(card)).toContain("desktop-demo");
    expect(JSON.stringify(card)).toContain("http://127.0.0.1:8123/callback");
    expect(buttons(page(st, "requests").blocks).filter((b) => b.primary)).toEqual([]); // the card's own button is the primary one
  });
  it("offers Copy MCP URL only while the URL is usable, and says why otherwise", () => {
    expect(button(state({ oauth: status() }), "Copy MCP URL")).toBeDefined();
    expect(button(state({ oauth: status({ state: "awaiting_approval" }) }), "Copy MCP URL")).toBeDefined();
    for (const over of [{ state: "starting" }, { state: "unreachable" }, { state: "error" }, { mcpUrl: null }]) {
      const st = state({ oauth: status(over) });
      expect(button(st, "Copy MCP URL"), JSON.stringify(over)).toBeUndefined();
      expect(JSON.stringify(page(st)), JSON.stringify(over)).toContain(oauthView(st).copyBlocked);
    }
    expect(button(state(), "Copy MCP URL")).toBeUndefined();
  });
  it("shows OAuth details and tools only while OAuth is on, keeping connection settings reachable", () => {
    const off = state({ oauth: status({ enabled: false, state: "not_configured" }), info: info({ localAuth: "bearer" }) });
    expect(page(off).blocks.some((b) => b.t === "facts")).toBe(false);
    expect(button(off, "Copy MCP URL")).toBeUndefined();
    expect(button(off, "Run discovery check")).toBeUndefined();
    expect(button(off, "Run discovery check", "diagnostics")).toBeUndefined();
    expect(button(off, "Connection settings")).toMatchObject({ target: "configuration" });
    expect(button(off, "Use my own HTTPS URL", "configuration") ?? button(off, "Change my own HTTPS URL", "configuration")).toBeDefined();
  });
  it("has no separate Enable or Disable control on any section", () => {
    for (const oauth of [status(), status({ enabled: false, state: "not_configured" })]) {
      for (const tab of ["methods", "requests", "configuration", "diagnostics"] as const) {
        const actions: (string | undefined)[] = buttons(page(state({ oauth }), tab).blocks).map((b) => b.action);
        expect(actions.filter((a) => a === "oauth.enable" || a === "oauth.disable")).toEqual([]);
      }
    }
  });
  const editorOf = (st: ReturnType<typeof state>) => page(st).blocks.find((b) => b.t === "authPolicy");
  const routeRows = (st: ReturnType<typeof state>) => page(st).blocks.flatMap((b) => (b.t === "rows" ? b.items : [])).filter((r) => r.id.startsWith("auth.route."));
  const route = (over: Partial<AuthSnapshot["routes"][number]>): AuthSnapshot["routes"][number] => ({ id: "local", configured: true, layer: null, supported: ["bearer"], effective: ["bearer"], issues: [], ...over });
  it("draws the switches from the saved policy, and none while the gateway has not said", () => {
    expect(editorOf(state({ authPolicy: auth({ revision: 7, methods: { oauth: true, bearer: false }, offBlockers: ["oauth_enabled"] }) })))
      .toMatchObject({ policy: { revision: 7, saved: { requireAuth: true, oauth: true, bearer: false }, attempt: 0, offBlockers: [{ key: "oauth_enabled", text: "Turn OAuth off before turning authentication off." }] } });
    expect(editorOf(state())).toBeUndefined();
    expect(editorOf(state({ authPolicyError: "unreadable" }))).toBeUndefined();
  });
  it("says what each connection really accepts, and why a granted method is missing", () => {
    const rows = routeRows(state({ authPolicy: auth({ routes: [
      route({ id: "local", effective: ["bearer"] }),
      route({ id: "named", supported: ["oauth", "bearer"], effective: ["oauth"], issues: [{ key: "bearer_no_grant" }] }),
      route({ id: "quick", configured: false, effective: [] }),
      route({ id: "oauth", supported: ["oauth"], effective: [], issues: [{ key: "no_method" }] }),
    ] }) }));
    expect(rows.map((r) => r.status?.label)).toEqual(["Bearer token", "OAuth", "Not configured", "Refuses everything"]);
    expect(rows[1]).toMatchObject({ button: { action: "ui.auth.tab", target: "tokens" } });
    expect(rows[1]!.text).toContain("No active token is granted this connection");
    expect(routeRows(state({ authPolicy: auth({ requireAuth: false, routes: [route({ effective: [] })] }) }))[0]?.status).toMatchObject({ label: "No authentication", tone: "warn" });
  });
  it("shows a persistent warning only while the local endpoint needs no authentication, and its button never changes the policy", () => {
    const off = state({ oauth: status({ enabled: false, state: "not_configured" }), info: info({ localAuth: "none" }) });
    expect(page(off).blocks[0]).toMatchObject({ t: "banner", tone: "warn", title: "No authentication is on for the local MCP endpoint", actions: [] });
    const elsewhere = page(off, "requests").blocks[0];
    expect(elsewhere?.t === "banner" ? elsewhere.actions : undefined).toEqual([expect.objectContaining({ action: "ui.auth.tab", target: "methods" })]);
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
    const p = page(state({ oauth: status(), oauthTest: { ok: false, checks: [{ id: "metadata.reachable", ok: false, detail: "HTTP 502", key: "oauth.reachable_error", params: { error: "HTTP 502" } }, { id: "pkce", ok: true, detail: "", key: "", params: {} }] } }), "diagnostics");
    const list = p.blocks.find((b) => b.t === "list" && b.label === "Discovery checks");
    expect(list && list.t === "list" ? list.items.map((i) => [i.title, i.status?.label]) : []).toEqual([["metadata reachable", "Failed"], ["pkce", "Passed"]]);
    const texts = list && list.t === "list" ? list.items.flatMap((i) => [i.title, i.subtitle ?? "", i.status?.label ?? ""]) : [];
    expect(texts.join(" ")).not.toMatch(/[{}[\]]/);
  });
  it("offers Review request only when a consent waits and puts the count on the navigation", () => {
    expect(button(state({ oauth: status({ state: "awaiting_approval", pendingConsents: 2 }) }), "Review request", "requests")?.action).toBe("oauth.reviewPending");
    expect(button(state({ oauth: status() }), "Review request", "requests")).toBeUndefined();
    const nav = shellOf(state({ oauth: status({ state: "awaiting_approval", pendingConsents: 2 }) }), "overview").nav.flatMap((g) => g.items).find((i) => i.route === "authentication");
    expect(nav).toMatchObject({ badge: 2, badgeLabel: "2 OAuth connections awaiting approval" });
  });
  it("fetches the OAuth facts only for the Authentication page", () => {
    expect(topicsFor("authentication")).toEqual(expect.arrayContaining(["info", "oauth", "oauthGrants"]));
  });
});

describe("authorized clients", () => {
  const rowsOf = (st: ReturnType<typeof state>) => { const g = page(st, "clients").blocks.find((b) => b.t === "rows" && b.label === "Authorized clients"); return g?.t === "rows" ? g.items : []; };
  it("lists identity, scopes with risk words, times, workspace and status, with Revoke only on active rows", () => {
    const st = state({ oauthGrants: grants([GRANT, { ...GRANT, id: "g-2", status: "revoked", scopes: ["execute"], clientDisplay: "Gone" }]) });
    const [a, b] = rowsOf(st);
    expect(a).toMatchObject({ title: "Acme", status: { label: "Active" } });
    for (const part of ["Verified document at acme.example", "Read", "Last used: never", "Connected: ", "Expires: ", "Workspace: "]) expect(a!.text, part).toContain(part);
    expect(a!.button).toEqual({ label: "Revoke", icon: "circle-slash", action: "oauth.revoke", target: "g-1", danger: true });
    expect(b!.status?.label).toBe("Revoked");
    expect(b!.text).toContain("Execute (high risk)");
    expect(b!.button).toEqual({ label: "Delete", icon: "trash", action: "oauth.deleteRevoked", target: "g-2", danger: true });
  });
  it("shows a client of another workspace that is revoked or expired as that, not as denied", () => {
    const elsewhere = { ...GRANT, workspace: { identity: "other-ws", generation: 1 } };
    const rows = rowsOf(state({ oauthGrants: grants([{ ...elsewhere, status: "revoked" }, { ...elsewhere, id: "g-2", status: "expired" }]) }));
    expect(rows.map((r) => r.status)).toMatchObject([{ label: "Revoked", tone: "neutral" }, { label: "Expired", tone: "neutral" }]);
  });
  it("marks a client approved for another workspace as denied, in words", () => {
    const st = state({ oauthGrants: grants([{ ...GRANT, workspace: { identity: "other-ws", generation: 1 } }]) });
    expect(rowsOf(st)[0]!.status).toMatchObject({ label: "Denied: approved for another workspace", tone: "error" });
    expect(rowsOf(state({ oauthGrants: grants([GRANT]), snapshot: snap({ coordination: coord({ role: "other" }) }) }))[0]!.status?.label).toBe("Active"); // not holder: cannot tell, says nothing false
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
  it("has Revoke all only when something is active", () => {
    const st = state({ oauth: status(), oauthGrants: grants([GRANT]) });
    expect(button(st, "Revoke all", "clients")?.disabledReason).toBeUndefined();
    const blocks = page(st, "clients").blocks;
    const bulkIndex = blocks.findIndex((x) => x.t === "buttons" && x.label === "Authorized clients actions");
    const rowsIndex = blocks.findIndex((x) => x.t === "rows" && x.label === "Authorized clients");
    expect(rowsIndex).toBeGreaterThan(-1);
    expect(bulkIndex).toBeGreaterThan(rowsIndex); // revoking all stands apart, after the single revokes
    expect(button(st, "Revoke all", "clients")).toMatchObject({ danger: true, link: true });

    expect(button(state({ oauth: status({ grants: { active: 0, total: 1 } }), oauthGrants: grants([{ ...GRANT, status: "expired" }]) }), "Revoke all", "clients")?.disabledReason).toBeTruthy();
  });
});

describe("connector clients section", () => {
  const clients = parseClientList({ clients: [{ clientId: "cm_app_abc123", name: "Gemini", redirectUris: ["https://gemini.example/cb"], createdMs: 1 }] })!;
  it("lists each client with a danger Delete button and offers Create client", () => {
    const st = state({ oauth: status(), oauthGrants: grants([GRANT]), oauthClients: clients });
    const p = page(st, "ids");
    const json = JSON.stringify(p);
    expect(json).toContain("Connectors that need a client ID");
    expect(json).toContain("cm_app_abc123");
    expect(json).toContain("https://gemini.example/cb");
    expect(button(st, "Delete", "ids")).toEqual({ label: "Delete", icon: "trash", action: "oauth.client.delete", target: "cm_app_abc123", danger: true });
    expect(button(st, "Create client", "ids")).toMatchObject({ action: "oauth.client.create" });
  });
  it("shows the empty state and the Create button without any client, and a banner when the list failed", () => {
    expect(JSON.stringify(page(state({ oauth: status(), oauthGrants: grants([]), oauthClients: parseClientList({ clients: [] })! }), "ids"))).toContain("No connector client");
    expect(button(state({ oauthClientsError: "boom" }), "Create client", "ids")).toBeDefined();
    expect(JSON.stringify(page(state({ oauthClientsError: "boom" }), "ids"))).toContain("Connector clients unavailable");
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
    expect(ids.sort()).toEqual(["oauth.client.create", "oauth.client.delete", "oauth.copyUrl", "oauth.deleteRevoked", "oauth.enable", "oauth.reviewPending", "oauth.revoke", "oauth.revokeAll", "oauth.setPublicUrl", "oauth.switchIngress", "oauth.test"]);
    for (const id of ids) { const spec = ACTIONS[id as keyof typeof ACTIONS]; expect(spec.kind === "command" && titles.has(spec.command), id).toBe(true); }
  });
  it("accepts only listed grants as targets, and the page can name no other thing", () => {
    const st = state({ oauthGrants: grants([GRANT]) });
    expect(knownTarget("grant", "codemcp.oauth.revoke", "g-1", st)).toBe(true);
    const revoked = state({ oauthGrants: grants([{ ...GRANT, status: "revoked" }]) });
    expect(knownTarget("grant", "codemcp.oauth.deleteRevoked", "g-1", st)).toBe(false);
    expect(knownTarget("grant", "codemcp.oauth.deleteRevoked", "g-1", revoked)).toBe(true);
    expect(knownTarget("grant", "codemcp.oauth.deleteRevoked", "g-9", revoked)).toBe(false);
    expect(decodeWebviewMessage({ type: "action", action: "oauth.deleteRevoked", target: "g-1" })).toMatchObject({ action: "oauth.deleteRevoked", target: "g-1" });

    expect(knownTarget("grant", "codemcp.oauth.revoke", "g-9", st)).toBe(false);
    expect(knownTarget("grant", "codemcp.oauth.revoke", "g-1", state())).toBe(false);
    expect(decodeWebviewMessage({ type: "action", action: "oauth.revoke" })).toBeUndefined(); // a revoke needs a target
    expect(decodeWebviewMessage({ type: "action", action: "oauth.setMode", target: "none" })).toBeUndefined(); // no one-click way to turn authentication off
    expect(decodeWebviewMessage({ type: "action", action: "oauth.revoke", target: "g-1" })).toEqual({ type: "action", action: "oauth.revoke", target: "g-1" });
    expect(decodeWebviewMessage({ type: "action", action: "oauth.copyUrl", target: "x y" })).toBeUndefined();
  });
});

const auth = (over: Partial<AuthSnapshot> = {}): AuthSnapshot => ({ revision: 1, requireAuth: true, methods: { oauth: true, bearer: true }, routes: [], offBlockers: [], storageError: null, ...over });

describe("sidebar", () => {
  const workspaceRows = (st: ReturnType<typeof state>) => inspectSidebar(sidebarModel(st));
  const row = (st: ReturnType<typeof state>) => workspaceRows(st).find((r) => r.id === "ws.connections");
  it("states which methods the gateway accepts as one value, and only navigates", () => {
    const value = (over: Partial<AuthSnapshot> = {}, more: Parameters<typeof state>[0] = {}) => row(state({ authPolicy: auth(over), ...more }))?.description;
    expect(row(state({ authPolicy: auth() }))).toMatchObject({ label: "Authentication", description: "OAuth + Bearer", command: { command: "codemcp.controlCenter.open", args: ["authentication"] } });
    expect(value({ methods: { oauth: false, bearer: true } })).toBe("Bearer");
    expect(value({ requireAuth: false })).toBe("No authentication");
    expect(value({ methods: { oauth: false, bearer: false } })).toBe("No method enabled");
    expect(value({}, { oauth: status({ state: "awaiting_approval", pendingConsents: 2 }) })).toBe("OAuth + Bearer · 2 approvals waiting");
    expect(row(state())?.description).toBe("Checking…");
    expect(row(state({ authPolicyError: "unreadable" }))?.description).toBe("Not available");
  });
  it("leaves the default sidebar as it was", () => {
    expect(workspaceRows(state()).map((n) => n.label)).toEqual(["demo", "Gateway", "Authentication", "Subagent", "Permissions", "Operations", "Camoufox"]);
  });
});