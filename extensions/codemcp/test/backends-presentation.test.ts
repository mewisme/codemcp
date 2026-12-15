import { describe, expect, it } from "vitest";
import { parseBackends, parseEndpoints, validateBaseUrl, validateEndpointId, validateSecret } from "../src/ui/backends.js";
import { parseManagedAgent, parseManagedAgentPage, parseManagedStatus } from "../src/ui/managed.js";
import { ACTIONS, ROUTES } from "../src/ui/presentation/actions.js";
import type { Block } from "../src/ui/presentation/blocks.js";
import { backendsBlocks as tabBlocks, BACKENDS_TABS, orderedBackends } from "../src/ui/presentation/backends-page.js";
import { attemptBlocks, childBlocks } from "../src/ui/presentation/managed-page.js";
import { freshView, pageOf, titleOf, topicsFor } from "../src/ui/presentation/pages.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { PresentationStore, type StoreDeps } from "../src/ui/presentation/store.js";
import { knownTarget } from "../src/ui/presentation/targets.js";
import { AGENT, STATUS } from "./support/managed.js";
import { API_BACKEND, CHILD_AGENT, CLAUDE_BACKEND, GEMINI_BACKEND, ENDPOINT, ENDPOINTS, FAILOVER_AGENT, HEALTHY, MULTI, NO_ENDPOINTS, WEB_BACKEND } from "./support/backends.js";
import { NOW, provider, snap, state } from "./support/ui-state.js";

const status = (raw: Record<string, unknown> = MULTI) => parseManagedStatus(raw)!;
const endpoints = (raw: Record<string, unknown> = ENDPOINTS) => parseEndpoints(raw)!;
const flat = (bs: Block[]): Block[] => bs.flatMap((b) => (b.t === "disclosure" ? [b, ...flat(b.blocks)] : [b]));
const buttons = (bs: Block[]) => flat(bs).flatMap((b) => (b.t === "buttons" ? b.items : b.t === "list" ? b.items.flatMap((i) => i.actions ?? []) : b.t === "grid" ? b.rows.flatMap((r) => r.actions ?? []) : []));
const grid = (bs: Block[], label: string) => { const g = flat(bs).find((b) => b.t === "grid" && b.label === label); return g?.t === "grid" ? g : undefined; };
/** Every tab of the page in one list: most checks are about a block, not about the tab that shows it. */
const backendsBlocks = (st: ReturnType<typeof state>) => BACKENDS_TABS.flatMap((tab) => tabBlocks(st, tab));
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
    expect(has("routing", "Default models")).toBe(false);
    expect(has("endpoints", "Default models")).toBe(true);
    expect(has("endpoints", "Failover order")).toBe(false);
  });

  it("is a route of its own that fetches the status and the endpoints", () => {
    expect(ROUTES).toContain("backends");
    expect(topicsFor("backends")).toEqual(["managed", "endpoints", "accounts"]);
    expect(titleOf("backends")).toBe("Agent backends");
    expect(pageOf("backends", state({ managed: status(), endpoints: endpoints() }), freshView()).route).toBe("backends");
  });
  it("with no backend and no endpoint says so and offers to add an endpoint", () => {
    const bs = page({ managed: status({ ...STATUS, backends: [] }), endpoints: endpoints(NO_ENDPOINTS) });
    const text = JSON.stringify(bs);
    expect(text).toContain("No model endpoint yet");
    expect(text).toContain("Every backend is optional");
    expect(buttons(bs).find((b) => b.action === "backends.endpoint.add")).toMatchObject({ primary: true });
    expect(flat(bs).some((b) => b.t === "list" && b.items.length === 0 && b.empty !== undefined)).toBe(true);
  });
  it("says there is nothing to show while the gateway has not answered, and why when it failed", () => {
    expect(JSON.stringify(backendsBlocks(state({ managed: undefined })))).toContain("Checking");
    expect(JSON.stringify(backendsBlocks(state({ managed: undefined, managedError: "gateway gone" })))).toContain("gateway gone");
    expect(JSON.stringify(page({ endpoints: undefined, endpointsError: "list failed" }))).toContain("list failed");
  });
  it("shows each backend honestly and offers the actions that fit", () => {
    const bs = page();
    const list = flat(bs).find((b) => b.t === "list" && b.label === "Backends");
    const items = list?.t === "list" ? list.items : [];
    expect(items.map((i) => [i.id, i.status?.label])).toEqual([["backend.chatgpt-web", "Ready"], ["backend.model-api", "Not ready"]]);
    expect(items[1]!.text).toContain("no endpoint has a usable account");
    expect(items[1]!.actions?.map((a) => a.action)).toEqual(["backends.disable", "backends.check", "backends.setScopeCeiling", "backends.setBudget"]);
    expect(items[0]!.actions?.map((a) => a.action)).toEqual(["backends.disable", "backends.check"]);
    const off = page({ managed: status({ ...MULTI, backends: [{ ...WEB_BACKEND, enabled: false }, API_BACKEND] }) });
    const first = flat(off).find((b) => b.t === "list" && b.label === "Backends");
    expect(first?.t === "list" && first.items[0]!.actions?.find((a) => a.action === "backends.enable")).toMatchObject({ target: "chatgpt-web", primary: true });
    expect(first?.t === "list" && first.items[0]!.actions?.find((a) => a.action === "backends.check")?.disabledReason).toBeDefined();
  });
  it("carries the sign-in account on the card of every web backend, and none on a model API", () => {
    const gemini = { ...WEB_BACKEND, id: "gemini-web", family: "gemini-web", enabled: false, ready: false };
    const blocks = page({ managed: status({ ...MULTI, backends: [WEB_BACKEND, gemini, API_BACKEND] }), accounts: [provider({ id: "chatgpt-web", status: "connected_verified", lastVerifiedAt: NOW - 1000 }), provider({ id: "gemini-web", chat: false, privacyMode: "none" })] });
    const items = flat(blocks).flatMap((b) => (b.t === "list" && b.label === "Backends" ? b.items : []));
    const chatgpt = items.find((i) => i.id === "backend.chatgpt-web")!.sections![0]!;
    expect(chatgpt.status).toMatchObject({ label: "Connected", tone: "ok" });
    expect(chatgpt.actions?.map((a) => `${a.action}:${a.target}`)).toEqual(["account.verify:chatgpt-web", "account.disconnect:chatgpt-web", "account.forget:chatgpt-web"]);
    expect(chatgpt.actions?.find((a) => a.action === "account.forget")?.danger).toBe(true);
    expect(chatgpt.meta?.[0]).toContain("Temporary Chat");
    // Gemini has an account like the others, but no chat task can run on it: no chat privacy line.
    const g = items.find((i) => i.id === "backend.gemini-web")!.sections![0]!;
    expect(g.status?.label).toBe("Not connected");
    expect(g.actions?.map((a) => a.action)).toEqual(["account.login"]);
    expect(g.meta).toBeUndefined();
    expect(items.find((i) => i.id === "backend.model-api")!.sections).toBeUndefined();
  });
  it("shows a Camoufox backend with a link to Runtimes & Assets until the program is installed, and no second install control", () => {
    const camoufox = { ...WEB_BACKEND, config: { ...WEB_BACKEND.config, adapter: "camoufox" } };
    const connector = (hub?: unknown) => {
      const blocks = page({ managed: status({ ...MULTI, backends: [camoufox, API_BACKEND] }), ...(hub === undefined ? {} : { browserHub: hub as never }) });
      const items = flat(blocks).flatMap((b) => (b.t === "list" && b.label === "Backends" ? b.items : []));
      return items.find((i) => i.id === "backend.chatgpt-web")!.sections!.find((x) => x.title === "Connector")!;
    };
    const missing = connector();
    expect(missing.text).toContain("Camoufox is not installed yet");
    expect(missing.actions!.map((a) => [a.label, a.route])).toContainEqual(["Install Camoufox in Runtimes & Assets", "runtimes"]);
    expect(missing.more!.facts).toContainEqual({ k: "Browser", v: "Camoufox (installed by CodeMCP)" });
    const ready = connector({ profiles: [], sessions: [], limits: { maxSessions: 8, maxPerOwner: 2, maxTabs: 10 }, camoufox: { id: "camoufox", state: "ready" } });
    expect(ready.text).not.toContain("not installed");
    expect(ready.actions!.every((a) => a.route === undefined)).toBe(true);
  });
  it("shows the connector name of every browser backend with its own value, and the other settings folded under it", () => {
    const blocks = page({ managed: status({ ...MULTI, backends: [WEB_BACKEND, CLAUDE_BACKEND, GEMINI_BACKEND, API_BACKEND] }) });
    const items = flat(blocks).flatMap((b) => (b.t === "list" && b.label === "Backends" ? b.items : []));
    const connector = (id: string) => items.find((i) => i.id === `backend.${id}`)!.sections!.find((s) => s.title === "Connector")!;
    expect(connector("chatgpt-web").text).toBe("Connector name: My ChatGPT connector");
    expect(connector("claude-web").text).toBe("Connector name: CodeMCP");
    expect(connector("gemini-web")).toMatchObject({ status: { label: "Not set" }, text: expect.stringContaining("No connector name is set yet") });
    for (const id of ["chatgpt-web", "claude-web", "gemini-web"]) {
      const c = connector(id);
      expect(c.actions).toEqual([expect.objectContaining({ action: "backends.setConnector", target: id })]);
      expect(c.more!.actions.map((a) => [a.action, a.target])).toEqual([["backends.setConnectorAppId", id], ["backends.chooseBrowser", id], ["backends.setProfile", id], ["backends.setConcurrency", id]]);
    }
    expect(connector("claude-web").more!.facts).toEqual([{ k: "Connector app ID", v: "Not set" }, { k: "Browser", v: "Chrome profile (installed browser, deprecated)" }, { k: "Chrome profile folder", v: "C:/profiles/claude" }, { k: "Agents running at once", v: "1" }]);
    expect(connector("gemini-web").actions![0]!.primary).toBe(true);
    expect(items.find((i) => i.id === "backend.model-api")!.sections).toBeUndefined();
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
    const g = grid(page({ managed: status({ ...MULTI, backends: [failing, API_BACKEND] }) }), "Readiness checklist")!;
    expect(g.rows.find((r) => r.id === "backend.chatgpt-web.signedIn")!.actions).toEqual([expect.objectContaining({ action: "account.login", target: "chatgpt-web" })]);
  });
  it("lists the failover order with the ends disabled and a backend outside the order marked", () => {
    const g = grid(page(), "Failover order")!;
    expect(g.rows.map((r) => [r.cells[0]!.text, r.cells[1]!.text])).toEqual([["1", "model-api"], ["2", "chatgpt-web"]]);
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
    expect(accounts.rows.map((r) => r.cells.map((c) => c.text))).toEqual([
      ["main · up to 4", "Saved and sent", "Healthy · 1 running"],
      ["spare · up to 2", "Saved and sent", "Cooling down for 2m"],
    ]);
    expect(accounts.rows[1]!.cells[2]!.tone).toBe("warn");
    const models = grid(bs, "Models of openai")!;
    expect(models.rows.map((r) => [r.cells[0]!.text, r.cells[1]!.text, r.cells[2]!.text])).toEqual([["gpt-x", "Endpoint", "200,000 / 8,000"], ["local-7b", "Added", ""]]);
    const defaults = grid(bs, "Default models by kind of work")!;
    expect(defaults.rows.find((r) => r.id === "workload.coding")!.cells[1]!.text).toBe("openai / gpt-x (high) → openai / local-7b");
    expect(defaults.rows.find((r) => r.id === "workload.light")!.cells[1]!.text).toBe("The gateway chooses");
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
    expect(all.find((b) => b.action === "backends.routing.setWorkload")).toMatchObject({ target: expect.stringMatching(/^(light|coding|reasoning|multimodal)$/) });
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
    expect(knownTarget("workload", "c", "coding", st)).toBe(true);
    expect(knownTarget("workload", "c", "chat", st)).toBe(false);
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
    const g = grid(pageOf("managed", st, freshView()).blocks, "Managed agents")!;
    expect(g.rows.map((r) => r.cells[0]!.text)).toEqual(["Audit the build scripts", "↳ child task"]);
    expect(g.rows[0]!.cells[2]!.text).toBe("ChatGPT Web");
    expect(g.rows[1]!.cells[2]!.text).toBe("model-api · openai / local-7b · spare");
  });
  it("shows the attempts with usage and a failover in words", () => {
    const bs = attemptBlocks(fo);
    const g = grid(bs, "Attempts of the agent")!;
    expect(g.rows.map((r) => r.cells.map((c) => c.text))).toEqual([
      ["1", "model-api · failed", "openai / gpt-x (high) · main", "3 requests, 5 tool calls, 12,000 in / 800 out"],
      ["2", "ChatGPT Web · working", "", ""],
    ]);
    const steps = bs.find((b) => b.t === "steps");
    expect(steps?.t === "steps" && steps.items).toEqual(["Attempt 1 on model-api ended as failed; attempt 2 continued on ChatGPT Web."]);
    expect(attemptBlocks(parseManagedAgent(AGENT)!)).toEqual([]);
  });
  it("lists the sub-agents of the details tab and links each to its own details", () => {
    const g = grid(childBlocks(fo, st), "Sub-agents of the agent")!;
    expect(g.rows.map((r) => r.select)).toEqual([{ label: "Details", action: "ui.managed.select", target: "magent-0011" }]);
    expect(childBlocks(child, st)).toEqual([]);
  });
  it("the details tab says route, candidates, limits and root, and has no reply block for a model API agent", () => {
    const text = JSON.stringify(pageOf("managed.detail", st, { ...freshView(), selectedManaged: "magent-0010" }).blocks);
    expect(text).toContain("model-api → ChatGPT Web");
    expect(text).toContain("read only; not under secrets/**");
    const apiOnly = state({ managed: status(), managedAgents: parseManagedAgentPage({ agents: [{ ...CHILD_AGENT, lastVisibleReply: null }], total: 1, offset: 0 })! });
    const t2 = JSON.stringify(pageOf("managed.detail", apiOnly, { ...freshView(), selectedManaged: "magent-0011" }).blocks);
    expect(t2).not.toContain("Last visible");
    expect(t2).toContain("Managed agent (autonomous), model-api");
    expect(t2).toContain("Running on its own on model-api and calling CodeMCP tools.");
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
