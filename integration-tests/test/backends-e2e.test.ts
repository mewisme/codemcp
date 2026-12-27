// The Agent backends UI against the REAL gateway binary over the real local pipe: every owner method the page and the flows call is
// sent through a real Coordination link, and the RAW replies go through the editor's strict parsers. The provider is a loopback HTTP
// double (not a provider): it records what the gateway sends, so the test can prove a secret reaches the wire but never a reply.
const PAIR = "0123456789abcdef".repeat(4);
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, encodeEnvelope, makeRequest, parseEnvelope, type BuildIdentity, type ErrorCode } from "@codemcp/protocol";
import { parseDiscovered, parseEndpointTest, parseEndpoints } from "../../extensions/codemcp/src/ui/backends.js";
import { addAccount, discoverModels, setAccountKey, testEndpoint, type BackendsFlowDeps, type BackendsFlowUi } from "../../extensions/codemcp/src/ui/backends-flow.js";
import { askEach } from "../../extensions/codemcp/src/ui/page-dialogs.js";
import { Coordination } from "../../extensions/codemcp/src/ui/coordination.js";
import { createProfile, removeProfile, saveTemplate } from "../../extensions/codemcp/src/ui/profile-flow.js";
import { EndpointCredentials, keyOfAccount, keyOfHeader } from "../../extensions/codemcp/src/ui/endpoint-credentials.js";
import { resolveStateDir } from "../../extensions/codemcp/src/ui/endpoint.js";
import { parseManagedAgentPage, parseManagedStatus } from "../../extensions/codemcp/src/ui/managed.js";
import { saveRouting } from "../../extensions/codemcp/src/ui/routing/host.js";
import { backendsBlocks } from "../../extensions/codemcp/src/ui/presentation/backends-page.js";
import { routingView } from "../../extensions/codemcp/src/ui/routing/view.js";

/** The page text of every tab: the page shows one tab at a time, these assertions look across all of them. */
const TABS = ["backends", "routing", "endpoints", "settings"] as const;
function allTabsText(st: Parameters<typeof backendsBlocks>[0], openProfile?: string): string {
  return TABS.map((tab) => JSON.stringify(backendsBlocks(st, tab, new Map(), openProfile === undefined ? {} : { id: openProfile }))).join("\n");
}
import { GatewaySupervisor } from "../../extensions/codemcp/src/ui/supervisor.js";
import { nodeFileAccess } from "../../extensions/codemcp/src/workspace/files-node.js";
import { WorkspaceHost } from "../../extensions/codemcp/src/workspace/host.js";
import { fakeEditor } from "../../extensions/codemcp/test/support/fake-editor.js";
import { state } from "../../extensions/codemcp/test/support/ui-state.js";

const here = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(here, "../../extensions/codemcp/bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
const ID: BuildIdentity = { componentVersion: (JSON.parse(readFileSync(resolve(here, "../../package.json"), "utf8")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION };
const SECRET = "sk-CONTRACT-0123456789abcdef";
const HEADER_SECRET = "org-contract-value-42";
const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));
type Json = Record<string, unknown>;

let dir = "";
let folder = "";
let sup: GatewaySupervisor;
let co: Coordination;
let provider: Server;
let base = "";
const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
/** Every raw reply the gateway gave: none may hold a secret. */
const replies: unknown[] = [];

const call = async (method: string, payload: Json = {}): Promise<Json> => {
  const r = await co.request(method, payload);
  replies.push(r);
  return r;
};
const refused = async (method: string, payload: Json): Promise<ProtocolError> => {
  try { await co.request(method, payload); } catch (e) { return e as ProtocolError; }
  throw new Error(`${method} was accepted`);
};

beforeAll(async () => {
  if (!existsSync(BIN)) throw new Error("gateway binary missing: run `node scripts/build-native.mjs --debug`");
  provider = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    if ((req.url ?? "").startsWith("/v1/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "contract-model-a" }, { id: "contract-model-b" }] }));
    } else { res.statusCode = 404; res.end("{}"); }
  });
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;

  dir = mkdtempSync(join(tmpdir(), "cm-be-e2e-"));
  folder = mkdtempSync(join(tmpdir(), "cm-be-ws-"));
  const env: NodeJS.ProcessEnv = { ...process.env, CODEMCP_STATE_DIR: dir, CODEMCP_LOCAL_HTTP: "1", CODEMCP_MCP_MODE: "direct", CODEMCP_TRANSFER_DEADLINE_MS: "800", CODEMCP_HOLDER_GRACE_MS: "800" };
  const host = new WorkspaceHost({
    identity: ID, native: { state: { state: "loaded", version: ID.componentVersion } }, now: () => Date.now(), files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, home: undefined,
    agents: { open: () => { throw new Error("no conversation-task engine in this test"); }, fenceAll: () => undefined },
    facts: { remoteName: null, platform: process.platform, arch: process.arch, isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => [{ name: "w", uri: `file:///${folder.replace(/\\/g, "/")}`, scheme: "file", authority: "", index: 0 }] },
  });
  const id = "win-be";
  const callHost = async (method: string, payload: Json): Promise<Json> => {
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`b-${Math.random().toString(36).slice(2)}`, method, payload, { proof: PAIR, windowInstanceId: id })))).frame);
    if (r.error) throw new ProtocolError(r.error.code as ErrorCode, r.error.message);
    return r.payload;
  };
  await host.handle(encodeEnvelope(makeRequest("hello", "hello", {}, { proof: PAIR, windowInstanceId: id })));
  co = new Coordination({
    windowInstanceId: id, editor: "test", environment: () => "local", label: () => "w", folders: () => [{ scheme: "file", authority: "", path: `/${folder.replace(/\\/g, "/")}` }],
    bridgeCall: (m, p) => callHost(m, p), approve: () => Promise.reject(new Error("no approval UI in this test")), log: () => undefined,
  });
  sup = new GatewaySupervisor({ stateDir: () => resolveStateDir(BIN, env), gatewayBinary: BIN, identity: ID, windowInstanceId: id, editor: "test", env, sleep: (ms) => sleep(Math.min(ms, 60)) });
  sup.onAttached((c) => void co.attach(c, c.helloInfo.snapshot).catch(() => undefined));
  await sup.start();
  await co.setHostConnected(true);
  const end = Date.now() + 20_000;
  while (co.view().state === "unknown" && Date.now() < end) await sleep(25);
}, 60_000);

afterAll(async () => {
  await sup?.stop();
  await new Promise<void>((r) => provider?.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
});

describe("managed.status and managed.configure", () => {
  it("answers a status the editor can read, with the backends and the core routing", async () => {
    const raw = await call("managed.status");
    const s = parseManagedStatus(raw);
    expect(s, JSON.stringify(raw)).toBeDefined();
    expect(s!.backends.length).toBeGreaterThan(0);
    for (const b of s!.backends) expect(["web", "native"]).toContain(b.kind);
    expect(s!.backends.some((b) => b.kind === "native")).toBe(true);
    expect(s!.config).toMatchObject({ routingOrder: expect.any(Array), routingSpillover: expect.any(Boolean), claimGuard: expect.any(Boolean), pathDeny: expect.any(Array), fanoutMode: expect.any(String) });
    expect(s!.globalMaxAgents).toEqual(expect.any(Number));
  });

  it("applies core patches (routing order, spillover, claim guard, path deny, fan-out, max agents) and reports them back", async () => {
    const first = parseManagedStatus(await call("managed.status"))!;
    const ids = first.backends.map((b) => b.id);
    const reversed = [...ids].reverse();
    const after = parseManagedStatus(await call("managed.configure", { patch: { routingOrder: reversed, routingSpillover: true, claimGuard: false, pathDeny: ["secrets/**", "**/*.pem"], fanoutMode: "conservative", maxAgents: 2 } }))!;
    expect(after.config).toMatchObject({ routingOrder: reversed, routingSpillover: true, claimGuard: false, pathDeny: ["secrets/**", "**/*.pem"], fanoutMode: "conservative" });
    expect(after.globalMaxAgents).toBe(2);
    // the page shows what the gateway said
    const text = allTabsText((state({ managed: after })));
    expect(text).toContain("secrets/**");
    expect(text).toContain("Conservative");
    // restore a sane core for the rest of the run
    await call("managed.configure", { patch: { routingOrder: ids, routingSpillover: false, claimGuard: true, pathDeny: [], fanoutMode: "auto", maxAgents: 3 } });
  });

  it("refuses what the UI never sends: a bad core value, an unknown backend, an unknown key", async () => {
    expect((await refused("managed.configure", { patch: { maxAgents: 99 } })).code).toBe("InvalidRequest");
    expect((await refused("managed.configure", { patch: { fanoutMode: "wild" } })).code).toBe("InvalidRequest");
    expect((await refused("managed.configure", { backend: "no-such-backend", patch: { enabled: true } })).code).toBe("InvalidRequest");
    expect((await refused("managed.configure", { patch: { nope: 1 } })).code).toBe("InvalidRequest");
  });

  it("patches one backend: the model API's scope limit and budget, and a web backend needs the terms acknowledged to turn on", async () => {
    const native = parseManagedStatus(await call("managed.status"))!.backends.find((b) => b.kind === "native")!;
    const next = parseManagedStatus(await call("managed.configure", { backend: native.id, patch: { scopeCeiling: ["read", "write"], budget: { maxTurns: 7, maxToolCalls: 9 } } }))!;
    expect(next.backends.find((b) => b.id === native.id)!.scopeCeiling).toEqual(["read", "write"]);
    const list = parseEndpoints(await call("managed.endpoint.list"))!;
    expect(list.budget).toMatchObject({ maxTurns: 7, maxToolCalls: 9 });
    expect(list.scopeCeiling).toEqual(["read", "write"]);
    const web = next.backends.find((b) => b.kind === "web");
    if (web?.terms.needsAcknowledge === true) expect((await refused("managed.configure", { backend: web.id, patch: { enabled: true } })).code).toBe("InvalidRequest");
  });

  it("checks a backend without sending anything, and the answer carries readiness items the editor reads", async () => {
    const native = parseManagedStatus(await call("managed.status"))!.backends.find((b) => b.kind === "native")!;
    const check = await call("managed.check", { backend: native.id });
    expect(check).toMatchObject({ ready: expect.any(Boolean), readiness: expect.any(Array) });
    expect(parseManagedStatus(await call("managed.status"))!.backends.find((b) => b.id === native.id)!.lastCheckedMs).not.toBeNull();
    expect((await refused("managed.check", { backend: "no-such-backend" })).code).toBe("InvalidRequest");
  });
});

describe("model endpoints, accounts, headers, models and routing", () => {
  const endpoint = (over: Json = {}): Json => ({ id: "contract", label: "Contract", family: "openai-chat", baseUrl: base, timeoutMs: 20_000, headers: [{ name: "x-org" }], accounts: [{ label: "main", maxConcurrent: 2 }, { label: "spare", maxConcurrent: 1 }], models: [{ id: "manual-model", contextWindow: 32_000, capabilities: { tools: true } }], ...over });

  it("starts with an empty list the editor can read", async () => {
    const list = parseEndpoints(await call("managed.endpoint.list"));
    expect(list).toBeDefined();
    expect(list!.endpoints).toEqual([]);
    expect(list!.workloads).toEqual({ light: [], coding: [], reasoning: [], multimodal: [] });
  });

  it("upserts an endpoint exactly as the flows send it and shows no key yet", async () => {
    const list = parseEndpoints(await call("managed.endpoint.upsert", { endpoint: endpoint(), create: true }))!;
    const e = list.endpoints.find((x) => x.id === "contract")!;
    expect(e).toMatchObject({ family: "openai-chat", baseUrl: base, timeoutMs: 20_000 });
    expect(e.accounts.map((a) => [a.label, a.maxConcurrent, a.hasKey])).toEqual([["main", 2, false], ["spare", 1, false]]);
    expect(e.headers).toEqual([{ name: "x-org", hasSecret: false }]);
    expect(e.models.find((m) => m.id === "manual-model")).toMatchObject({ source: "manual", contextWindow: 32_000, capabilities: { tools: true } });
    // an account with no key is shown as such, with its health in a state the parser knows
    expect(e.accounts[0]!.health.state).toMatch(/healthy|nokey|cooling|disabled/);
  });

  it("refuses what the UI validates first: an uppercase id, an http address that is not loopback, a duplicate account, an unknown field", async () => {
    expect((await refused("managed.endpoint.upsert", { endpoint: endpoint({ id: "Bad_Id" }), create: true })).code).toBe("InvalidRequest");
    expect((await refused("managed.endpoint.upsert", { endpoint: endpoint({ id: "remote", baseUrl: "http://api.example.com/v1" }), create: true })).code).toBe("InvalidRequest");
    expect((await refused("managed.endpoint.upsert", { endpoint: endpoint({ id: "dup-account", accounts: [{ label: "a", maxConcurrent: 1 }, { label: "a", maxConcurrent: 1 }] }), create: true })).code).toBe("InvalidRequest");
    expect((await refused("managed.endpoint.upsert", { endpoint: endpoint({ id: "bad-model", models: [{ id: "m", source: "manual" }] }), create: true })).code).toBe("InvalidRequest");
  });

  it("sets and clears a key and a header value, never echoing them, and the gateway uses them on the wire", async () => {
    const afterKey = parseEndpoints(await call("managed.endpoint.setCredential", { endpoint: "contract", account: "main", family: "openai-chat", baseUrl: base, secret: SECRET }))!;
    expect(afterKey.endpoints[0]!.accounts.find((a) => a.label === "main")!.hasKey).toBe(true);
    const afterHeader = parseEndpoints(await call("managed.endpoint.setHeader", { endpoint: "contract", name: "x-org", family: "openai-chat", baseUrl: base, value: HEADER_SECRET }))!;
    expect(afterHeader.endpoints[0]!.headers).toEqual([{ name: "x-org", hasSecret: true }]);
    // the page shows "saved and sent" and nothing else
    const text = allTabsText((state({ managed: parseManagedStatus(await call("managed.status"))!, endpoints: afterHeader, endpointSecrets: { saved: [keyOfAccount("contract", "main"), keyOfHeader("contract", "x-org")], issues: [] } })), "contract");
    expect(text).toContain("Saved and sent");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(HEADER_SECRET);
  });

  it("tests the endpoint against the loopback double and the secret reaches only that request", async () => {
    seen.length = 0;
    const raw = await call("managed.endpoint.test", { endpoint: "contract", account: "main" });
    const r = parseEndpointTest(raw);
    expect(r, JSON.stringify(raw)).toBeDefined();
    expect(r!.ok).toBe(true);
    expect(r!.modelCount).toBeGreaterThanOrEqual(2);
    expect(seen.length).toBeGreaterThan(0);
    // A model list fetched in the background after the key was set may arrive late: the test's own request is the last one.
    const headers = seen.at(-1)!.headers;
    expect(`${headers["authorization"] ?? ""}${headers["x-api-key"] ?? ""}`).toContain(SECRET);
    expect(headers["x-org"]).toBe(HEADER_SECRET);
    // a test with an account that has no key is an answer, not a crash
    const bare = await call("managed.endpoint.test", { endpoint: "contract", account: "spare" }).catch((e: unknown) => e);
    if (!(bare instanceof Error)) expect(parseEndpointTest(bare)).toBeDefined();
  });

  it("discovers models, persists them, and the editor reads the merged list with sources", async () => {
    const raw = await call("managed.endpoint.discover", { endpoint: "contract" });
    expect(raw["ok"]).toBe(true);
    const found = parseDiscovered(raw);
    expect(found?.map((m) => m.id)).toEqual(expect.arrayContaining(["contract-model-a", "contract-model-b"]));
    const list = parseEndpoints(await call("managed.endpoint.list"))!;
    const models = list.endpoints[0]!.models;
    expect(models.find((m) => m.id === "contract-model-a")!.source).toBe("discovered");
    expect(models.find((m) => m.id === "manual-model")!.source).toBe("manual");
    // changing what is known about a listed model is an override: only manual and override entries are sent back
    const override = parseEndpoints(await call("managed.endpoint.upsert", { endpoint: endpoint({ models: [{ id: "manual-model" }, { id: "contract-model-a", contextWindow: 64_000, capabilities: { tools: false } }] }), expectedRevision: list.endpoints[0]!.revision }))!;
    const a = override.endpoints[0]!.models.find((m) => m.id === "contract-model-a")!;
    expect(a.source).toBe("override");
    expect(a.contextWindow).toBe(64_000);
    // a failed discovery is an `ok: false` answer with a class, not a list
    await call("managed.endpoint.upsert", { endpoint: endpoint({ id: "dead", baseUrl: "http://127.0.0.1:1/v1", accounts: [{ label: "main", maxConcurrent: 1 }], headers: [], models: [] }), create: true });
    await call("managed.endpoint.setCredential", { endpoint: "dead", account: "main", family: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", secret: SECRET });
    const dead = await call("managed.endpoint.discover", { endpoint: "dead" });
    expect(dead["ok"]).toBe(false);
    expect(dead).toMatchObject({ errorClass: expect.any(String), message: expect.any(String) });
    // The answer still lists what the profile holds (manual and stale entries); this one holds nothing.
    expect(dead["models"]).toEqual([]);
    const deadTest = parseEndpointTest(await call("managed.endpoint.test", { endpoint: "dead" }));
    expect(deadTest).toMatchObject({ ok: false });
    expect(deadTest!.errorClass).not.toBe("");
  });

  it("sets the routing defaults, reads them back, and refuses a model of an endpoint that does not exist", async () => {
    const workloads = { light: [], coding: [{ endpoint: "contract", model: "contract-model-a", effort: "high" }, { endpoint: "contract", model: "manual-model" }], reasoning: [], multimodal: [] };
    const list = parseEndpoints(await call("managed.routing.set", { workloads, defaultEffort: "medium" }))!;
    expect(list.workloads.coding).toEqual([{ endpoint: "contract", model: "contract-model-a", effort: "high" }, { endpoint: "contract", model: "manual-model", effort: null }]);
    expect(list.defaultEffort).toBe("medium");
    const cleared = parseEndpoints(await call("managed.routing.set", { workloads, defaultEffort: null }))!;
    expect(cleared.defaultEffort).toBeNull();
    expect((await refused("managed.routing.set", { workloads: { coding: [{ endpoint: "ghost", model: "m" }] } })).code).toBe("InvalidRequest");
    expect((await refused("managed.routing.set", { workloads: { heavy: [] } })).code).toBe("InvalidRequest");
    // the routing editor gets the models in order
    expect(routingView(list).saved.coding).toEqual([{ endpoint: "contract", model: "contract-model-a", effort: "high" }, { endpoint: "contract", model: "manual-model", effort: null }]);
  });

  it("the model API backend reports its endpoints and turns ready only with a usable account", async () => {
    const native = parseManagedStatus(await call("managed.status"))!.backends.find((b) => b.kind === "native")!;
    await call("managed.check", { backend: native.id });
    const after = parseManagedStatus(await call("managed.status"))!.backends.find((b) => b.id === native.id)!;
    expect(after.readiness.length).toBeGreaterThan(0);
    for (const item of after.readiness) expect(item).toMatchObject({ id: expect.any(String), ok: expect.any(Boolean), detail: expect.any(String) });
  });

  it("clears a header value and a key, and the gateway no longer holds them", async () => {
    expect(parseEndpoints(await call("managed.endpoint.clearHeader", { endpoint: "contract", name: "x-org" }))!.endpoints.find((e) => e.id === "contract")!.headers).toEqual([{ name: "x-org", hasSecret: false }]);
    expect(parseEndpoints(await call("managed.endpoint.clearCredential", { endpoint: "contract", account: "main" }))!.endpoints.find((e) => e.id === "contract")!.accounts.find((a) => a.label === "main")!.hasKey).toBe(false);
    expect((await refused("managed.endpoint.setCredential", { endpoint: "ghost", account: "main", family: "openai-chat", baseUrl: base, secret: SECRET })).code).toBe("InvalidRequest");
    expect((await refused("managed.endpoint.setCredential", { endpoint: "contract", account: "main", family: "openai-chat", baseUrl: base, secret: "two\nlines" })).code).toBe("InvalidRequest");
  });

  it("removes an endpoint and its routing", async () => {
    const list = parseEndpoints(await call("managed.endpoint.remove", { id: "contract" }))!;
    expect(list.endpoints.map((e) => e.id)).not.toContain("contract");
    expect(list.workloads.coding).toEqual([]);
    expect(parseEndpoints(await call("managed.endpoint.remove", { id: "dead" }))!.endpoints).toEqual([]);
  });
});

describe("the flows drive the real gateway", () => {
  const stored = new Map<string, string>();
  const script = { inputs: [] as string[], choices: [] as ((items: { label: string; value?: unknown }[]) => unknown)[], confirm: true };
  const said: string[] = [];
  const ui: BackendsFlowUi = {
    choose: async (_t, _p, items) => script.choices.shift()?.(items) as never,
    confirm: async () => script.confirm,
    input: async (o) => { const v = script.inputs.shift(); return v === undefined || o.validate(v) ? undefined : v; },
    info: (m) => said.push(`info: ${m}`), warn: (m) => said.push(`warn: ${m}`), progress: async (_t, work) => work(),
    fields: (o) => askEach(ui, o),
  };
  const credentials = new EndpointCredentials({ secrets: { get: async (k) => stored.get(k), store: async (k, v) => { stored.set(k, v); }, delete: async (k) => { stored.delete(k); } }, gateway: (m, p) => co.request(m, p), attached: () => true, changed: () => undefined, log: () => undefined });
  const d: BackendsFlowDeps = {
    gateway: async (m, p) => { const r = await co.request(m, p); replies.push(r); return r; }, ui, credentials,
    state: () => { throw new Error("replaced below"); }, refresh: async () => undefined,
    openEditor: async () => undefined,
  };
  let latest: Json = {};
  let latestStatus: Json = {};
  d.refresh = async () => { latest = await call("managed.endpoint.list"); latestStatus = await call("managed.status"); };
  d.state = () => state({ managed: parseManagedStatus(latestStatus), endpoints: parseEndpoints(latest), endpointSecrets: { saved: [...credentials.saved()], issues: credentials.issues() } });
  const pick = (label: string) => (items: { label: string; value?: unknown }[]) => items.find((i) => i.label.includes(label))?.value;

  it("adds an endpoint with its first key, finds its models, adds an account and a model, sets the defaults, tests it and removes it", async () => {
    seen.length = 0;
    await d.refresh();
    const gateway = await saveTemplate(d, { id: "", label: "flow", family: "openai-chat", baseUrl: base });
    await createProfile(d, { templateId: gateway!.id, name: "", key: SECRET, family: gateway!.family, baseUrl: gateway!.baseUrl });
    expect(said.filter((m) => m.startsWith("warn")), said.join("\n")).toEqual([]);
    expect(stored.get(keyOfAccount("flow", "main"))).toBe(SECRET);
    let list = parseEndpoints(latest)!;
    const e = list.endpoints.find((x) => x.id === "flow")!;
    expect(e.accounts[0]).toMatchObject({ label: "main", hasKey: true });
    expect(e.models.map((m) => m.id)).toEqual(expect.arrayContaining(["contract-model-a", "contract-model-b"]));

    script.inputs.push("backup", "1", "sk-second-key-0000000000");
    await addAccount(d, "flow");
    list = parseEndpoints(latest)!;
    expect(list.endpoints.find((x) => x.id === "flow")!.accounts.map((a) => [a.label, a.hasKey])).toEqual([["main", true], ["backup", true]]);

    const saved = await saveRouting(d.gateway, { workload: "light", revision: parseEndpoints(latest)!.routing.revision, refs: [{ endpoint: "flow", model: "contract-model-a", effort: null }] });
    expect(saved.outcome, saved.text).toBe("saved");
    await d.refresh();
    expect(parseEndpoints(latest)!.workloads.light).toEqual([{ endpoint: "flow", model: "contract-model-a", effort: null }]);

    script.choices.push(pick("main"));
    await testEndpoint(d, "flow");
    expect(said.at(-1)).toMatch(/^info: The endpoint answered and lists \d+ models\.$/);
    await discoverModels(d, "flow");
    expect(said.at(-1)).toMatch(/^info: Found \d+ models\.$/);

    // a key replaced from the page reaches the wire
    seen.length = 0;
    script.inputs.push("sk-replaced-key-1111111111");
    await setAccountKey(d, "flow:main");
    script.choices.push(pick("main"));
    await testEndpoint(d, "flow");
    expect(JSON.stringify(seen.map((s) => s.headers))).toContain("sk-replaced-key-1111111111");

    // the page built from what the gateway said
    const text = allTabsText((d.state()), "flow");
    expect(text).toContain("Saved and sent");
    expect(text).not.toContain("sk-replaced-key-1111111111");

    await removeProfile(d, "flow");
    expect(parseEndpoints(latest)!.endpoints.find((x) => x.id === "flow")).toBeUndefined();
    expect(parseEndpoints(latest)!.workloads.light).toEqual([]);
    expect(stored.size).toBe(0);
  });
});

describe("accounts: the sign-in of every web backend", () => {
  it("lists chatgpt-web and gemini-web, and only the first can run a chat task", async () => {
    const raw = await call("accounts.list");
    const rows = (raw["providers"] as Json[]).map((r) => ({ id: r["id"], chat: r["chat"], status: r["status"] }));
    expect(rows.map((r) => r.id).sort()).toEqual(["chatgpt-web", "gemini-web"]);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.chat]))).toEqual({ "chatgpt-web": true, "gemini-web": false });
    for (const r of rows) expect(r.status).toBe("not_connected");
    // The same ids are the web backends of managed.status: one account per web backend, and the page puts it on the backend's card.
    const status = parseManagedStatus(await call("managed.status"))!;
    expect(status.backends.filter((b) => b.kind === "web").map((b) => b.id).sort()).toEqual(rows.map((r) => r.id).sort());
    const text = allTabsText((state({ managed: status, accounts: (raw["providers"] as Json[]) as never })));
    for (const id of ["chatgpt-web", "gemini-web"]) expect(text).toContain(`"account.login","target":"${id}"`);
  });

  it("reads and writes the connector name of every browser backend separately, through backends[].config", async () => {
    const web = parseManagedStatus(await call("managed.status"))!.backends.filter((b) => b.kind === "web");
    expect(web.map((b) => b.id).sort()).toEqual(["chatgpt-web", "gemini-web"]);
    for (const b of web) expect(b.config, b.id).not.toBeNull();
    const before = Object.fromEntries(web.map((b) => [b.id, b.config!.connectorName]));
    // The documented defaults: CodeMCP for gemini-web, nothing for chatgpt-web.
    expect([before["gemini-web"], before["chatgpt-web"]]).toEqual(["CodeMCP", ""]);
    for (const id of ["gemini-web"]) {
      const after = parseManagedStatus(await call("managed.configure", { backend: id, patch: { connectorName: `Contract ${id}` } }))!;
      expect(after.backends.find((b) => b.id === id)!.config!.connectorName).toBe(`Contract ${id}`);
    }
    const now = parseManagedStatus(await call("managed.status"))!;
    expect(Object.fromEntries(now.backends.filter((b) => b.kind === "web").map((b) => [b.id, b.config!.connectorName]))).toEqual({ "chatgpt-web": "", "gemini-web": "Contract gemini-web" });
    // The page shows each backend's own value, and a patch for one backend never reaches another.
    const text = allTabsText((state({ managed: now })));
    expect(text).toContain("Contract gemini-web");
    expect(text).toContain("Connector name missing");
    expect((await refused("managed.configure", { backend: "gemini-web", patch: { connectorName: "x".repeat(65) } })).code).toBe("InvalidRequest");
  });

  it("refuses a chat on an account that cannot run one, and the old providers.* methods no longer exist", async () => {
    expect((await refused("accounts.chat.open", { provider: "gemini-web", agentId: "a", attempt: 1 })).code).toBe("UnsupportedCapability");
    expect((await refused("providers.list", {})).code).not.toBeUndefined();
  });
});

describe("agents and the whole run", () => {
  it("lists and gets managed agents in a shape the editor reads, and an unknown id is a refusal", async () => {
    const page = parseManagedAgentPage(await call("agents.managed.list", { offset: 0, limit: 100 }));
    expect(page).toBeDefined();
    expect(page!.agents).toEqual([]);
    expect(page!.total).toBe(0);
    expect((await refused("agents.managed.get", { agentId: "magent-none" })).message).toMatch(/no such managed agent/i);
  });

  it("no reply of the gateway, from any call above, contains a key or a header value", () => {
    const all = JSON.stringify(replies);
    expect(all.length).toBeGreaterThan(1000);
    for (const secret of [SECRET, HEADER_SECRET, "sk-second-key-0000000000", "sk-replaced-key-1111111111"]) expect(all).not.toContain(secret);
  });
});
