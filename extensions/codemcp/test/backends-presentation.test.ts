import { describe, expect, it } from "vitest";
import { parseBackends, parseEndpoints, validateBaseUrl, validateEndpointId, validateSecret } from "../src/ui/backends.js";
import { parseManagedAgent, parseManagedAgentPage, parseManagedStatus } from "../src/ui/managed.js";
import { ACTIONS, ROUTES } from "../src/ui/presentation/actions.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { backendsBlocks as tabBlocks, BACKENDS_TABS, orderedBackends } from "../src/ui/presentation/backends-page.js";
import { attemptBlocks, childBlocks } from "../src/ui/presentation/managed-page.js";
import { freshView, pageOf, topicsFor } from "../src/ui/presentation/pages.js";
import { titleOf } from "../src/ui/presentation/titles.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { PresentationStore, type StoreDeps } from "../src/ui/presentation/store.js";
import { knownTarget, targetArg } from "../src/ui/presentation/targets.js";
import { applyEndpointsNav, endpointsBlocks, profileBadge } from "../src/ui/presentation/endpoints-page.js";
import { AGENT, STATUS } from "./support/managed.js";
import { API_BACKEND, CHILD_AGENT, GEMINI_BACKEND, ENDPOINT, ENDPOINTS, FAILOVER_AGENT, HEALTHY, MULTI, NO_ENDPOINTS, WEB_BACKEND } from "./support/backends.js";
import { NOW, provider, snap, state } from "./support/ui-state.js";

const status = (raw: Record<string, unknown> = MULTI) => parseManagedStatus(raw)!;
const endpoints = (raw: Record<string, unknown> = ENDPOINTS) => parseEndpoints(raw)!;
const flat = (bs: Block[]): Block[] => bs.flatMap((b) => (b.t === "disclosure" ? [b, ...flat(b.blocks)] : b.t === "card" ? [b, ...flat(b.body ?? [])] : b.t === "split" ? [b, ...flat(b.primary), ...flat(b.detail)] : [b]));
const buttons = (bs: Block[]) => flat(bs).flatMap((b) => (b.t === "buttons" ? b.items : b.t === "filters" ? (b.actions ?? []) : b.t === "card" ? [...(b.button ? [{ ...b.button, primary: true }] : []), ...(b.buttons ?? [])] : b.t === "rows" ? b.items.flatMap((r) => (r.button ? [r.button] : [])) : b.t === "grid" ? b.rows.flatMap((r) => r.actions ?? []) : []));
const rowsNamed = (bs: Block[], label: string) => flat(bs).flatMap((b) => (b.t === "rows" && b.label === label ? b.items : []));
/** One backend: its row and the card it opens. */
const entry = (bs: Block[], name: string) => {
  const d = flat(bs).find((b) => b.t === "disclosure" && b.summary === name);
  if (d?.t !== "disclosure") throw new Error(`no backend ${name}`);
  const card = d.blocks[0]!;
  if (card.t !== "card") throw new Error("no card");
  return { row: d, card, actions: buttons(d.blocks) };
};
const grid = (bs: Block[], label: string) => { const g = flat(bs).find((b) => b.t === "grid" && b.label === label); return g?.t === "grid" ? g : undefined; };
/** Every tab of the page in one list: most checks are about a block, not about the tab that shows it. */
const backendsBlocks = (st: ReturnType<typeof state>) => BACKENDS_TABS.flatMap((tab) => tabBlocks(st, tab, undefined, { id: "openai" }));
const page = (over: Parameters<typeof state>[0] = {}) => backendsBlocks(state({ managed: status(), endpoints: endpoints(), ...over }));

describe("what the gateway says is read strictly", () => {
  it("keeps an earlier gateway's status readable: no backends, no routing", () => {
    const s = parseManagedStatus(STATUS)!;
    expect(s.backends).toEqual([]);
    expect(s.config).toMatchObject({ routingOrder: [], routingSpillover: false, claimGuard: true, pathDeny: [], fanoutMode: "auto" });
  });
  it("reads the backends and the routing of the core", () => {
    const s = status();
    expect(s.backends.map((b) => [b.id, b.kind, b.ready])).toEqual([["chatgpt-web", "web", true], ["model-api", "native", false]]);
    expect(s.config.routingOrder).toEqual(["model-api", "chatgpt-web"]);
  });
  it("drops a duplicated backend and refuses a wrong kind or an unreadable id", () => {
    expect(parseBackends([WEB_BACKEND, WEB_BACKEND])).toHaveLength(1);
    expect(parseManagedStatus({ ...MULTI, backends: [{ ...WEB_BACKEND, kind: "remote" }] })).toBeUndefined();
    expect(parseManagedStatus({ ...MULTI, backends: [{ ...WEB_BACKEND, id: "../x" }] })).toBeUndefined();
  });
  it("reads endpoints and never a secret field", () => {
    const e = endpoints();
    expect(e.endpoints[0]!.accounts.map((a) => [a.label, a.health.state, a.hasKey])).toEqual([["main", "healthy", true], ["spare", "cooling", true]]);
    expect(e.endpoints[0]!.accounts[1]!.health.untilMs).toBe(10_120_000);
    expect(e.workloads.coding.map((r) => [r.model, r.effort])).toEqual([["gpt-x", "high"], ["local-7b", null]]);
    expect(JSON.stringify(e)).not.toMatch(/apiKey|"secret"|"key"|"value"/);
    expect(parseEndpoints({ ...ENDPOINTS, endpoints: [{ ...ENDPOINT, family: "gemini" }] })).toBeUndefined();
    expect(parseEndpoints({ ...ENDPOINTS, endpoints: [{ ...ENDPOINT, accounts: [{ ...HEALTHY, label: "" }] }] })).toBeUndefined();
  });
  it("reads attempts with their route and usage", () => {
    const a = parseManagedAgent(FAILOVER_AGENT)!;
    expect(a.candidates).toEqual(["model-api", "chatgpt-web"]);
    expect(a.attempts.map((x) => [x.attempt, x.backend, x.state])).toEqual([[1, "model-api", "failed"], [2, "chatgpt-web", "working"]]);
    expect(a.attempts[0]!.route).toEqual({ endpoint: "openai", account: "main", model: "gpt-x", effort: "high" });
    expect(a.attempts[0]!.usage?.inputTokens).toBe(12_000);
    expect(parseManagedAgent({ ...FAILOVER_AGENT, attempts: [{ attempt: 1, backend: "x", state: "Failed Hard", route: null, usage: null }] })).toBeUndefined();
    expect(parseManagedAgent(AGENT)!.attempts).toEqual([]);
  });
});

describe("what a person types is checked before it goes anywhere", () => {
  it.each([["https://api.example.com/v1", undefined], ["http://localhost:8080/v1", undefined], ["http://api.example.com", "https"], ["https://u:p@api.example.com", "user name"], ["https://api.example.com/?k=1", "query"], ["not a url", "web address"], ["", "address"]])("address %s", (input, problem) => {
    const r = validateBaseUrl(input);
    if (problem === undefined) expect(r).toBeUndefined(); else expect(r).toContain(problem);
  });
  it("accepts ids and secrets of the right shape only", () => {
    expect(validateEndpointId("my-api-2")).toBeUndefined();
    expect(validateEndpointId("My-Api")).toBeDefined();
    expect(validateEndpointId("a:b")).toBeDefined();
    expect(validateEndpointId("-x")).toBeDefined();
    expect(validateSecret("sk-abc")).toBeUndefined();
    expect(validateSecret("two\nlines")).toBeDefined();
    expect(validateSecret("   ")).toBeDefined();
  });
});

describe("the Agent backends page", () => {
  it("splits the page into tabs, each holding only its own section", () => {
    const st = state({ managed: status(), endpoints: endpoints() });
    const has = (tab: (typeof BACKENDS_TABS)[number], text: string) => JSON.stringify(tabBlocks(st, tab)).includes(text);
    expect(has("backends", "Failover order")).toBe(false);
    expect(has("routing", "Failover order")).toBe(true);
    expect(has("routing", "Default models")).toBe(true);
    expect(has("endpoints", "Default models")).toBe(false);
    expect(has("endpoints", "Failover order")).toBe(false);
  });

  it("is a route of its own that fetches the status and the endpoints", () => {
    expect(ROUTES).toContain("backends");
    expect(topicsFor("backends")).toEqual(["managed", "endpoints", "accounts", "browserHub"]);
    expect(titleOf("backends")).toBe("Agent backends");
    expect(pageOf("backends", state({ managed: status(), endpoints: endpoints() }), freshView()).route).toBe("backends");
  });
  it("with no backend and no endpoint says so and offers to add an endpoint", () => {
    const bs = page({ managed: status({ ...STATUS, backends: [] }), endpoints: endpoints(NO_ENDPOINTS) });
    const text = JSON.stringify(bs);
    expect(text).toContain("No model endpoint yet");
    expect(text).toContain("Every backend is optional");
    expect(buttons(bs).find((b) => b.action === "backends.endpoint.add")).toMatchObject({ primary: true });
    expect(flat(bs).some((b) => b.t === "rows" && b.items.length === 0 && b.empty !== undefined)).toBe(true);
  });
  it("says there is nothing to show while the gateway has not answered, and why when it failed", () => {
    expect(JSON.stringify(backendsBlocks(state({ managed: undefined })))).toContain("Checking");
    expect(JSON.stringify(backendsBlocks(state({ managed: undefined, managedError: "gateway gone" })))).toContain("gateway gone");
    expect(JSON.stringify(page({ endpoints: undefined, endpointsError: "list failed" }))).toContain("list failed");
  });
  it("shows each backend as one row, opens the one needing a step and gives only it a primary", () => {
    const bs = page();
    const web = entry(bs, "ChatGPT Web");
    const api = entry(bs, "Model API");
    expect([web.row.status?.label, api.row.status?.label]).toEqual(["Ready", "Not ready"]);
    expect([web.row.open, api.row.open]).toEqual([undefined, true]);
    expect(api.card.text).toContain("no endpoint has a usable account");
    expect(api.card.button).toMatchObject({ action: "backends.check", target: "model-api" });
    expect(web.card.button).toBeUndefined();
    expect(api.actions.map((a) => a.action).filter((a) => a !== "ui.endpoints.nav" && a !== "backends.endpoint.addForBackend")).toEqual(["backends.check", "backends.disable", "backends.setScopeCeiling", "backends.setBudget"]);
    // The Model API row says how much is configured and leads to the endpoints, the profile and the routing, naming where it came from.
    expect(api.row).toMatchObject({ text: "1 profile(s) · 2 model(s)", aside: { action: "ui.endpoints.nav", target: "from:model-api:list" } });
    expect(rowsNamed(bs, "Profiles").map((r) => r.go?.target)).toContain("from:model-api:open:openai");
    expect(api.actions.filter((a) => a.action === "ui.endpoints.nav").map((a) => a.target)).toEqual(["from:model-api:templates", "from:model-api:routing"]);
  });
  it("offers Add profile on the Model API row when none is configured, and says it cannot tell when the list failed", () => {
    expect(entry(page({ endpoints: endpoints(NO_ENDPOINTS) }), "Model API").row).toMatchObject({ text: "No profile yet", aside: { action: "backends.endpoint.addForBackend", target: "model-api" } });
    expect(entry(page({ endpoints: undefined, endpointsError: "list failed" }), "Model API").row).toMatchObject({ text: "Model endpoints unavailable" });
  });
  it.each(["anthropic/claude-sonnet-4.5", "vendor@v1+preview", `vendor/${"m".repeat(120)}`])("edits and removes the model %s", (id) => {
    const st = state({ managed: status(), endpoints: endpoints({ ...ENDPOINTS, endpoints: [{ ...ENDPOINT, models: [{ ...ENDPOINT.models[0]!, id }] }] }) });
    const actions = grid(backendsBlocks(st), "Models of openai")!.rows[0]!.actions!;
    expect(actions.map((a) => a.action)).toEqual(["backends.model.edit", "backends.model.remove"]);
    for (const { action, target } of actions) {
      expect(decodeWebviewMessage({ type: "action", action, target })).toEqual({ type: "action", action, target });
      expect(targetArg("endpointModel", "codemcp.backends.model.edit", target!, st)).toBe(`openai:${id}`);
    }
  });
  it("leads back to the backend it came from with that row open, and refuses a link to something gone", () => {
    const st = state({ managed: status(), endpoints: endpoints() });
    const there = applyEndpointsNav("from:model-api:open:openai", st, {})!;
    expect(there).toEqual({ backendsTab: "endpoints", endpointsView: { from: "model-api", id: "openai" } });
    const back = applyEndpointsNav("back", st, there.endpointsView)!;
    expect(back).toEqual({ backendsTab: "backends", endpointsView: { from: "model-api" } });
    expect(entry(tabBlocks(st, "backends", undefined, back.endpointsView), "Model API").row.open).toBe(true);
    expect(applyEndpointsNav("open:gone", st, {})).toBeUndefined();
    expect(applyEndpointsNav("from:ghost:list", st, {})).toBeUndefined();
    // A built-in provider is not an editable template.
    expect(applyEndpointsNav("templates:openai", st, {})).toBeUndefined();
  });
  it("says where a profile is between saved, delivered, discovered and ready, and offers the key when it has none", () => {
    const profile = (over: Record<string, unknown>) => ({ ...ENDPOINTS, endpoints: [{ ...ENDPOINT, ...over }] });
    const label = (raw: Record<string, unknown>, saved: string[] = []) => profileBadge(state({ endpoints: endpoints(raw), endpointSecrets: { saved, issues: [] } }), endpoints(raw).endpoints[0]!).label;
    expect(label(profile({ state: "noKey" }))).toBe("Needs a key");
    expect(label(profile({ state: "noKey" }), ["codemcp.endpoint.openai.account.main"])).toBe("Saved, not sent");
    expect(label(profile({ state: "delivered" }))).toBe("Key delivered");
    expect(label(profile({ state: "discovered" }))).toBe("No usable model");
    expect(label(profile({ state: "ready" }))).toBe("Ready");
    expect(label(profile({ state: "ready", accounts: [{ ...HEALTHY, discovery: { state: "stale", fetchedAt: 1, modelCount: 2 } }] }))).toBe("Ready, list out of date");
  });
  it("opens the editors from the profiles list, and shows leftover secrets with a retry", () => {
    const st = state({ endpoints: endpoints(), endpointSecrets: { saved: [], issues: [], orphans: ["codemcp.endpoint.gone.account.main"] } });
    const actions = (blocks: Block[]) => flat(blocks).flatMap((b) => (b.t === "buttons" ? b.items : b.t === "banner" ? (b.actions ?? []) : [])).map((x) => x.action);
    expect(actions(endpointsBlocks(st, { id: "openai" }))).toEqual(expect.arrayContaining(["backends.endpoint.add", "backends.endpoint.edit", "backends.endpoint.headers", "backends.cleanup.retry"]));
    expect(actions(endpointsBlocks(st, { panel: "templates" }))).toContain("backends.template.add");
  });
  it("never offers Enable as the next step before the connector is named, and never turns a backend on by itself", () => {
    const off = { ...WEB_BACKEND, enabled: false, ready: false };
    const unnamed = entry(page({ managed: status({ ...MULTI, backends: [{ ...off, config: { ...off.config, connectorName: "" } }] }), accounts: [provider({ id: "chatgpt-web", status: "connected_verified", lastVerifiedAt: NOW - 1000 })] }), "ChatGPT Web");
    expect(unnamed.card.button).toMatchObject({ action: "backends.setConnector", target: "chatgpt-web" });
    expect(unnamed.actions.find((a) => a.action === "backends.enable")?.primary).toBeUndefined();
    expect(unnamed.actions.find((a) => a.action === "backends.check")?.disabledReason).toBeDefined();
    const named = entry(page({ managed: status({ ...MULTI, backends: [off] }), accounts: [provider({ id: "chatgpt-web", status: "connected_verified", lastVerifiedAt: NOW - 1000 })] }), "ChatGPT Web");
    expect(named.card.button).toMatchObject({ action: "backends.enable", target: "chatgpt-web" });
  });
  it("carries the sign-in account on the card of every web backend, and none on a model API", () => {
    const gemini = { ...WEB_BACKEND, id: "gemini-web", family: "gemini-web", enabled: false, ready: false };
    const blocks = page({ managed: status({ ...MULTI, backends: [WEB_BACKEND, gemini, API_BACKEND] }), accounts: [provider({ id: "chatgpt-web", status: "connected_verified", lastVerifiedAt: NOW - 1000 }), provider({ id: "gemini-web", chat: false, privacyMode: "none" })] });
    const chatgpt = entry(blocks, "ChatGPT Web");
    expect(chatgpt.row.text).toBe("Account: Connected");
    expect(chatgpt.actions.filter((a) => a.action?.startsWith("account.")).map((a) => `${a.action}:${a.target}`)).toEqual(["account.verify:chatgpt-web", "account.disconnect:chatgpt-web", "account.forget:chatgpt-web"]);
    expect(chatgpt.actions.find((a) => a.action === "account.forget")?.danger).toBe(true);
    expect(JSON.stringify(chatgpt.row)).toContain("Temporary Chat");
    // Gemini has an account like the others, but no chat task can run on it: no chat privacy line.
    const g = entry(blocks, "Gemini Web");
    expect(g.row.text).toBe("Account: Not connected");
    expect(g.actions.filter((a) => a.action?.startsWith("account.")).map((a) => a.action)).toEqual(["account.login"]);
    expect(JSON.stringify(g.row)).not.toContain("privacy");
    expect(entry(blocks, "Model API").actions.some((a) => a.action?.startsWith("account."))).toBe(false);
  });
  it("shows a Camoufox backend with a link to Runtimes & Assets until the program is installed, and no second install control", () => {
    const card = (hub?: unknown) => entry(page({ managed: status({ ...MULTI, backends: [WEB_BACKEND, API_BACKEND] }), ...(hub === undefined ? {} : { browserHub: hub as never }) }), "ChatGPT Web");
    const links = (e: ReturnType<typeof card>) => e.actions.filter((a) => a.route !== undefined).map((a) => [a.label, a.route]);
    expect(links(card())).toContainEqual(["Install Camoufox in Runtimes & Assets", "runtimes"]);
    const hub = { profiles: [], sessions: [], limits: { maxSessions: 8, maxPerOwner: 2, maxTabs: 10 } };
    const missing = card({ ...hub, camoufox: { id: "camoufox", state: "missing" } });
    expect(missing.card.text).toContain("Camoufox is not installed yet");
    expect(missing.card.button).toBeUndefined();
    expect(links(card({ ...hub, camoufox: { id: "camoufox", state: "ready" } }))).toEqual([]);
  });
  it("shows the connector name of every browser backend with its own value, and the other settings folded under it", () => {
    const blocks = page({ managed: status({ ...MULTI, backends: [WEB_BACKEND, GEMINI_BACKEND, API_BACKEND] }), browserHub: { profiles: [], sessions: [], limits: undefined, status: undefined, camoufox: { id: "camoufox", state: "ready" } } as never });
    const more = (name: string) => flat(entry(blocks, name).card.body!).find((b) => b.t === "disclosure" && b.summary === "More settings") as Extract<Block, { t: "disclosure" }>;
    const facts = (name: string) => more(name).blocks.flatMap((b) => (b.t === "facts" ? b.items : []));
    expect(facts("ChatGPT Web")[0]).toEqual({ k: "Connector name", v: "My ChatGPT connector" });
    expect(facts("Gemini Web")).toEqual([{ k: "Connector name", v: "Not set" }, { k: "Agents running at once", v: "1" }, { k: "Model ceiling (tier)", v: "3" }, { k: "Effort ceiling", v: "high" }]);
    for (const [name, id] of [["ChatGPT Web", "chatgpt-web"], ["Gemini Web", "gemini-web"]] as const) {
      const all = entry(blocks, name).actions.filter((a) => a.action?.startsWith("backends.set"));
      expect(new Set(all.map((a) => `${a.action}:${a.target}`))).toEqual(new Set(["backends.setConnector", "backends.setConcurrency", "backends.setModelCeiling", "backends.setEffortCeiling"].map((x) => `${x}:${id}`)));
    }
  });
  it("has no flat managed-agents form on any page", () => {
    for (const route of ["backends", "managed", "settings", "overview"] as const) expect(JSON.stringify(pageOf(route, state({ managed: status() }), freshView())), route).not.toContain("managed.config");
  });
  it("has one Agents home with the two tabs, and no Providers page", () => {
    expect((ROUTES as readonly string[]).includes("providers")).toBe(false);
    for (const [route, active] of [["agents", "agents"], ["managed", "managed"]] as const) {
      const tabs = pageOf(route, state({ managed: status() }), freshView()).blocks.find((b) => b.t === "tabs");
      expect(tabs?.t === "tabs" && tabs.items.map((i) => [i.label, i.route, i.active])).toEqual([["Chat Tasks", "agents", active === "agents"], ["Managed Agents", "managed", active === "managed"]]);
    }
    expect(topicsFor("backends")).toContain("accounts");
  });
  it("sends a failed sign-in readiness check to the same card's sign in", () => {
    const failing = { ...WEB_BACKEND, ready: false, readiness: [{ id: "signedIn", ok: false, detail: "not signed in" }] };
    const r = rowsNamed(page({ managed: status({ ...MULTI, backends: [failing, API_BACKEND] }) }), "Readiness checklist");
    expect(r.find((x) => x.id === "backend.chatgpt-web.signedIn")!.button).toMatchObject({ action: "account.login", target: "chatgpt-web" });
  });
  it("lists the failover order with the ends disabled and a backend outside the order marked", () => {
    const g = grid(page(), "Failover order")!;
    expect(g.rows.map((r) => [r.cells[0]!.text, r.cells[1]!.text])).toEqual([["1", "Model API"], ["2", "ChatGPT Web"]]);
    expect(g.rows[0]!.actions?.[0]).toMatchObject({ action: "backends.moveUp", target: "model-api", disabledReason: expect.any(String) });
    expect(g.rows[1]!.actions?.[1]!.disabledReason).toBeDefined();
    const partial = page({ managed: status({ ...MULTI, config: { ...MULTI.config, routingOrder: ["model-api"] } }) });
    const rows = grid(partial, "Failover order")!.rows;
    expect(rows[1]).toMatchObject({ id: "order.chatgpt-web" });
    expect(rows[1]!.cells[2]!.text).toBe("Not in the order");
    expect(orderedBackends(status().backends, ["ghost", "chatgpt-web"]).inOrder.map((b) => b.id)).toEqual(["chatgpt-web"]);
  });
  it("shows the placement settings with their explanations", () => {
    const text = JSON.stringify(page());
    expect(text).toContain("Agents that name a backend may fall back");
    expect(text).toContain("An empty order means every backend");
    expect(text).toContain("An agent that names no backend always follows the order");
    expect(text).toContain("secrets/**");
    expect(buttons(page()).map((b) => b.action)).toEqual(expect.arrayContaining(["backends.setMaxAgents", "backends.setFanout", "backends.toggleSpillover", "backends.toggleClaimGuard", "backends.addPathDeny", "backends.removePathDeny"]));
  });
  it("shows an endpoint with accounts, models and the default models, and a cooling account with its time left", () => {
    const bs = page();
    const accounts = grid(bs, "Accounts of openai")!;
    expect(accounts.rows.map((r) => r.cells.slice(0, 3).map((c) => c.text))).toEqual([
      ["main · up to 4", "Saved and sent", "Healthy · 1 running"],
      ["spare · up to 2", "Saved and sent", "Cooling down for 2m"],
    ]);
    expect(accounts.rows[1]!.cells[2]!.tone).toBe("warn");
    const models = grid(bs, "Models of openai")!;
    expect(models.rows.map((r) => [r.cells[0]!.text, r.cells[1]!.text, r.cells[2]!.text, r.cells[3]!.text])).toEqual([["gpt-x", "Endpoint", "Provider default", "200,000 / 8,000"], ["local-7b", "Added", "Provider default", ""]]);
  });
  it("summarises each kind of work on the routing tab, with its own editor, and the default effort", () => {
    const bs = tabBlocks(state({ managed: status(), endpoints: endpoints() }), "routing");
    const work = bs.find((b) => b.t === "rows");
    const rows = work?.t === "rows" ? work.items : [];
    expect(rows.map((r) => [r.button?.action, r.button?.target])).toEqual(["light", "coding", "reasoning", "multimodal"].map((w) => ["ui.editor.routing", w]));
    expect(rows[1]!.text).toBe("1. gpt-x · high → 2. local-7b · Auto");
    expect(rows[0]!.text).toBe("Automatic choice");
    expect(JSON.stringify(bs)).toContain("medium");
  });
  it("marks an account with no key, and one whose key is saved here but not sent", () => {
    const noKey = { ...ENDPOINTS, endpoints: [{ ...ENDPOINT, accounts: [{ ...HEALTHY, hasKey: false }], headers: [] }] };
    const bare = grid(page({ endpoints: endpoints(noKey) }), "Accounts of openai")!;
    expect(bare.rows[0]!.cells[1]).toMatchObject({ text: "No key", tone: "warn" });
    expect(bare.rows[0]!.cells[2]!.text).toMatch(/^Unusable without a key/);
    expect(bare.rows[0]!.actions?.find((a) => a.action === "backends.account.removeKey")?.disabledReason).toBeDefined();
    const pending = grid(page({ endpoints: endpoints(noKey), endpointSecrets: { saved: ["codemcp.endpoint.openai.account.main"], issues: [] } }), "Accounts of openai")!;
    expect(pending.rows[0]!.cells[1]!.text).toBe("Saved, not sent yet");
    expect(pending.rows[0]!.actions?.find((a) => a.action === "backends.account.removeKey")?.disabledReason).toBeUndefined();
  });
  it("reports a key that could not be sent, without the value", () => {
    const bs = page({ endpointSecrets: { saved: [], issues: [{ what: "the API key of account main on endpoint openai", why: "gateway said no" }] } });
    const banner = bs.find((b) => b.t === "banner" && b.title.startsWith("A key or header value was not sent"));
    expect(banner?.t === "banner" && banner.text).toBe("the API key of account main on endpoint openai: gateway said no");
  });
  it("destructive and secret-holding buttons carry the target of the exact thing", () => {
    const all = buttons(page());
    expect(all.find((b) => b.action === "backends.account.setKey")).toMatchObject({ target: "openai:main" });
    expect(all.filter((b) => b.danger).map((b) => b.action)).toEqual(expect.arrayContaining(["backends.account.removeKey", "backends.account.remove", "backends.endpoint.remove"]));
    expect(all.find((b) => b.action === "backends.endpoint.remove")).toMatchObject({ target: "openai", danger: true });
  });
  it("never puts a key, a header value or a local path into a block", () => {
    const st = state({ managed: status(), endpoints: endpoints(), endpointSecrets: { saved: ["codemcp.endpoint.openai.account.main", "codemcp.endpoint.openai.header.X-Org"], issues: [] } });
    const text = JSON.stringify(backendsBlocks(st));
    expect(text).not.toMatch(/sk-|Bearer|secret_value/);
    expect(text).toContain("X-Org");
    expect(text).not.toContain("codemcp.endpoint.");
  });
});

describe("targets and forged messages", () => {
  const st = state({ managed: status(), endpoints: endpoints() });
  it("accepts a target only when it exists right now", () => {
    expect(knownTarget("backend", "c", "model-api", st)).toBe(true);
    expect(knownTarget("backend", "c", "ghost", st)).toBe(false);
    expect(knownTarget("endpoint", "c", "openai", st)).toBe(true);
    expect(knownTarget("endpoint", "c", "other", st)).toBe(false);
    expect(knownTarget("endpointAccount", "c", "openai:spare", st)).toBe(true);
    expect(knownTarget("endpointAccount", "c", "openai:gone", st)).toBe(false);
    expect(knownTarget("endpointAccount", "c", "openai", st)).toBe(false);
    expect(knownTarget("backend", "c", "model-api", state())).toBe(false);
  });
  it("maps every backends action onto a backends command and decodes only known ones", () => {
    for (const [id, spec] of Object.entries(ACTIONS)) if (id.startsWith("backends.")) expect(spec).toMatchObject({ kind: "command", command: `codemcp.${id}` });
    expect(decodeWebviewMessage({ type: "action", action: "backends.account.setKey", target: "openai:main" })).toEqual({ type: "action", action: "backends.account.setKey", target: "openai:main" });
    expect(decodeWebviewMessage({ type: "action", action: "backends.account.setKey", target: "openai:main", secret: "sk-x" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "navigate", route: "backends" })).toEqual({ type: "navigate", route: "backends" });
  });
});

describe("the managed agents page shows the execution tree and the attempts", () => {
  const fo = parseManagedAgent(FAILOVER_AGENT)!;
  const child = parseManagedAgent(CHILD_AGENT)!;
  const st = state({ managed: status(), managedAgents: parseManagedAgentPage({ agents: [FAILOVER_AGENT, CHILD_AGENT], total: 2, offset: 0 })! });
  it("names the backend and the route of each agent in the list and indents sub-agents", () => {
    const g = rowsNamed(pageOf("managed", st, freshView()).blocks, "Managed agents");
    expect(g.map((r) => r.title)).toEqual(["Audit the build scripts", "↳ child task"]);
    expect(g[0]!.text).toMatch(/^ChatGPT Web · Attempt/);
    expect(g[1]!.text).toMatch(/^Model API · openai \/ local-7b · spare · /);
  });
  it("shows the attempts with usage and a failover in words", () => {
    const bs = attemptBlocks(fo);
    expect(rowsNamed(bs, "Attempts of the agent").map((r) => [r.title, r.text])).toEqual([
      ["Attempt 1 · Model API · failed", "openai / gpt-x (high) · main · 3 requests, 5 tool calls, 12,000 in / 800 out"],
      ["Attempt 2 · ChatGPT Web · working", undefined],
    ]);
    const steps = bs.find((b) => b.t === "steps");
    expect(steps?.t === "steps" && steps.items).toEqual(["Attempt 1 on Model API ended as failed; attempt 2 continued on ChatGPT Web."]);
    expect(attemptBlocks(parseManagedAgent(AGENT)!)).toEqual([]);
  });
  it("lists the sub-agents of the details tab and links each to its own details", () => {
    expect(rowsNamed(childBlocks(fo, st), "Sub-agents of the agent").map((r) => r.go)).toEqual([{ label: "Details", action: "ui.managed.select", target: "magent-0011" }]);
    expect(childBlocks(child, st)).toEqual([]);
  });
  it("the details tab says route, candidates, limits and root, and has no reply block for a model API agent", () => {
    const text = JSON.stringify(pageOf("managed.detail", st, { ...freshView(), selectedManaged: "magent-0010" }).blocks);
    expect(text).toContain("Model API → ChatGPT Web");
    expect(text).toContain("read only; not under secrets/**");
    const apiOnly = state({ managed: status(), managedAgents: parseManagedAgentPage({ agents: [{ ...CHILD_AGENT, lastVisibleReply: null }], total: 1, offset: 0 })! });
    const t2 = JSON.stringify(pageOf("managed.detail", apiOnly, { ...freshView(), selectedManaged: "magent-0011" }).blocks);
    expect(t2).not.toContain("Last visible");
    expect(t2).toContain("Managed agent (autonomous), Model API");
    expect(t2).toContain("Running on its own on Model API and calling CodeMCP tools.");
    expect(t2).not.toContain("ChatGPT");
    expect(text).toContain("Running on its own on ChatGPT Web and calling CodeMCP tools.");
  });
});

describe("the endpoints topic in the store", () => {
  function store(gateway: StoreDeps["gateway"], secrets?: StoreDeps["endpointSecrets"]) {
    const calls: [string, Record<string, unknown>][] = [];
    const s = new PresentationStore({
      snapshot: () => snap(), gateway: async (m, p) => { calls.push([m, p]); return gateway(m, p); }, host: async () => ({}), identity: () => "w1", approvals: () => ({ pending: [], history: [] }),
      features: () => ({ remoteName: undefined, appName: "x", uiKind: "desktop", trusted: true, api: {} }), now: () => NOW, setTimeout: () => 0, clearTimeout: () => undefined, log: () => undefined,
      ...(secrets ? { endpointSecrets: secrets } : {}),
    });
    return { s, calls };
  }
  it("asks for the endpoint list and keeps it with the state", async () => {
    const f = store(async () => ENDPOINTS);
    await f.s.fetch(["endpoints"]);
    expect(f.calls).toEqual([["managed.endpoint.list", {}]]);
    expect(f.s.state().endpoints?.endpoints.map((e) => e.id)).toEqual(["openai"]);
  });
  it("reports an unreadable or refused answer as an error, never as state", async () => {
    const bad = store(async () => ({ endpoints: "none" }));
    await bad.s.fetch(["endpoints"]);
    expect(bad.s.state().endpoints).toBeUndefined();
    expect(bad.s.state().endpointsError).toMatch(/could not read/);
    const refused = store(async () => { throw new Error("backend not installed"); });
    await refused.s.fetch(["endpoints"]);
    expect(refused.s.state().endpointsError).toMatch(/not installed/);
  });
  it("carries what the editor knows of the secrets (never a value) and tells listeners when it changes", async () => {
    const f = store(async () => ENDPOINTS, () => ({ saved: ["codemcp.endpoint.openai.account.main"], issues: [] }));
    const heard: string[] = [];
    f.s.onDidChange((c) => { for (const x of c) heard.push(x); });
    expect(f.s.state().endpointSecrets).toEqual({ saved: ["codemcp.endpoint.openai.account.main"], issues: [] });
    f.s.noteEndpointSecrets();
    expect(heard).toEqual(["endpoints"]);
  });
});
