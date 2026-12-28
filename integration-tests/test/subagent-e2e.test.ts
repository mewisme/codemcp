// The Subagent page and its flows against the REAL gateway binary over the real local pipe: every owner method the page and the flows call is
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
import { parseDiscovered, parseEndpointTest, parseEndpoints } from "../../extensions/codemcp/src/ui/model-api.js";
import { addAccount, discoverModels, setAccountKey, testEndpoint, type ModelApiFlowDeps, type ModelApiFlowUi } from "../../extensions/codemcp/src/ui/model-api-flow.js";
import { askEach } from "../../extensions/codemcp/src/ui/page-dialogs.js";
import { Coordination } from "../../extensions/codemcp/src/ui/coordination.js";
import { createProfile, removeProfile, saveTemplate } from "../../extensions/codemcp/src/ui/profile-flow.js";
import { EndpointCredentials, keyOfAccount, keyOfHeader } from "../../extensions/codemcp/src/ui/endpoint-credentials.js";
import { resolveStateDir } from "../../extensions/codemcp/src/ui/endpoint.js";
import { parseRuns, parseSubagentStatus } from "../../extensions/codemcp/src/ui/subagent.js";
import { saveRouting } from "../../extensions/codemcp/src/ui/routing/host.js";
import { SUBAGENT_TABS, subagentBlocks } from "../../extensions/codemcp/src/ui/presentation/subagent-page.js";
import { freshView } from "../../extensions/codemcp/src/ui/presentation/pages.js";
import { routingView } from "../../extensions/codemcp/src/ui/routing/view.js";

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
/** The page text of every section: the page shows one at a time, these assertions look across all of them. */
function allSectionsText(st: Parameters<typeof subagentBlocks>[0], openEndpoint?: string): string {
  const view = freshView();
  return SUBAGENT_TABS.map((subagentTab) => JSON.stringify(subagentBlocks(st, { ...view, subagentTab, endpointsView: openEndpoint === undefined ? {} : { id: openEndpoint } }))).join("\n");
}
const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));
type Json = Record<string, unknown>;
/** Every field path of a reply with the kinds of state and source it names; values that differ from run to run are left out. */
function shape(value: unknown, at = "", out = new Set<string>()): string[] {
  if (Array.isArray(value)) for (const item of value) shape(item, `${at}[]`, out);
  else if (typeof value === "object" && value !== null) for (const [k, v] of Object.entries(value)) {
    out.add(`${at}.${k}`);
    shape(v, `${at}.${k}`, out);
  } else if (/\.(state|source|support)$/.test(at)) out.add(`${at}=${String(value)}`);
  return [...out].sort();
}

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

const status = async () => {
  const raw = await call("subagent.status");
  const s = parseSubagentStatus(raw);
  if (s === undefined) throw new Error(`the editor cannot read ${JSON.stringify(raw)}`);
  return s;
};

describe("subagent.status and subagent.configure", () => {
  it("starts off; turned on without an endpoint it says so", async () => {
    const s = await status();
    expect(s).toMatchObject({ enabled: false, fault: null, readiness: "off", running: 0, queued: 0 });
    expect(s.config.maxRunning).toBeLessThanOrEqual(s.limits.maxRunning);
    expect(s.config.scopeCeiling).toEqual(["read"]);
    expect(parseSubagentStatus(await call("subagent.configure", { patch: { enabled: true } }))!.readiness).toBe("no_endpoint");
  });

  it("applies every owner limit and reports it back to the page", async () => {
    const before = await status();
    const after = parseSubagentStatus(await call("subagent.configure", { patch: { maxRunning: 2, pathDeny: ["secrets/**", "**/*.pem"], scopeCeiling: ["read", "write"], budget: { maxTurns: 7, maxToolCalls: 9 } } }))!;
    expect(after.config).toMatchObject({ maxRunning: 2, pathDeny: ["secrets/**", "**/*.pem"], scopeCeiling: ["read", "write"], budget: { maxTurns: 7, maxToolCalls: 9 } });
    expect(await status()).toEqual(after);
    expect(allSectionsText((state({ subagent: after })))).toContain("secrets/**");
    const off = parseSubagentStatus(await call("subagent.configure", { patch: { enabled: false } }))!;
    expect(off).toMatchObject({ enabled: false, readiness: "off" });
    await call("subagent.configure", { patch: { enabled: before.enabled, maxRunning: before.config.maxRunning, pathDeny: [], scopeCeiling: before.config.scopeCeiling } });
  });

  it("refuses what the UI never sends, and changes nothing", async () => {
    const before = await status();
    for (const patch of [{ maxRunning: 99 }, { maxRunning: 0 }, { scopeCeiling: ["control"] }, { budget: { maxTurns: (before.limits.budget.maxTurns ?? 0) + 1 } }, { pathDeny: ["../outside"] }, { nope: 1 }]) {
      expect((await refused("subagent.configure", { patch })).code, JSON.stringify(patch)).toBe("InvalidRequest");
    }
    expect(await status()).toEqual(before);
  });
});

describe("model endpoints, accounts, headers, models and routing", () => {
  const endpoint = (over: Json = {}): Json => ({ id: "contract", label: "Contract", family: "openai-chat", baseUrl: base, timeoutMs: 20_000, headers: [{ name: "x-org" }], accounts: [{ label: "main", maxConcurrent: 2 }, { label: "spare", maxConcurrent: 1 }], models: [{ id: "manual-model", contextWindow: 32_000, capabilities: { tools: true } }], ...over });

  it("starts with an empty list the editor can read", async () => {
    const list = parseEndpoints(await call("model.endpoint.list"));
    expect(list).toBeDefined();
    expect(list!.endpoints).toEqual([]);
    expect(list!.workloads).toEqual({ light: [], coding: [], reasoning: [], multimodal: [] });
  });

  it("upserts an endpoint exactly as the flows send it and shows no key yet", async () => {
    const list = parseEndpoints(await call("model.endpoint.upsert", { endpoint: endpoint(), create: true }))!;
    const e = list.endpoints.find((x) => x.id === "contract")!;
    expect(e).toMatchObject({ family: "openai-chat", baseUrl: base, timeoutMs: 20_000 });
    expect(e.accounts.map((a) => [a.label, a.maxConcurrent, a.hasKey])).toEqual([["main", 2, false], ["spare", 1, false]]);
    expect(e.headers).toEqual([{ name: "x-org", hasSecret: false }]);
    expect(e.models.find((m) => m.id === "manual-model")).toMatchObject({ source: "manual", contextWindow: 32_000, capabilities: { tools: true } });
    // an account with no key is shown as such, with its health in a state the parser knows
    expect(e.accounts[0]!.health.state).toMatch(/healthy|nokey|cooling|disabled/);
  });

  it("refuses what the UI validates first: an uppercase id, an http address that is not loopback, a duplicate account, an unknown field", async () => {
    expect((await refused("model.endpoint.upsert", { endpoint: endpoint({ id: "Bad_Id" }), create: true })).code).toBe("InvalidRequest");
    expect((await refused("model.endpoint.upsert", { endpoint: endpoint({ id: "remote", baseUrl: "http://api.example.com/v1" }), create: true })).code).toBe("InvalidRequest");
    expect((await refused("model.endpoint.upsert", { endpoint: endpoint({ id: "dup-account", accounts: [{ label: "a", maxConcurrent: 1 }, { label: "a", maxConcurrent: 1 }] }), create: true })).code).toBe("InvalidRequest");
    expect((await refused("model.endpoint.upsert", { endpoint: endpoint({ id: "bad-model", models: [{ id: "m", source: "manual" }] }), create: true })).code).toBe("InvalidRequest");
  });

  it("sets and clears a key and a header value, never echoing them, and the gateway uses them on the wire", async () => {
    const afterKey = parseEndpoints(await call("model.endpoint.setCredential", { endpoint: "contract", account: "main", family: "openai-chat", baseUrl: base, secret: SECRET }))!;
    expect(afterKey.endpoints[0]!.accounts.find((a) => a.label === "main")!.hasKey).toBe(true);
    const afterHeader = parseEndpoints(await call("model.endpoint.setHeader", { endpoint: "contract", name: "x-org", family: "openai-chat", baseUrl: base, value: HEADER_SECRET }))!;
    expect(afterHeader.endpoints[0]!.headers).toEqual([{ name: "x-org", hasSecret: true }]);
    // the page shows "saved and sent" and nothing else
    const text = allSectionsText((state({ subagent: await status(), endpoints: afterHeader, endpointSecrets: { saved: [keyOfAccount("contract", "main"), keyOfHeader("contract", "x-org")], issues: [] } })), "contract");
    expect(text).toContain("Saved and sent");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(HEADER_SECRET);
  });

  it("tests the endpoint against the loopback double and the secret reaches only that request", async () => {
    seen.length = 0;
    const raw = await call("model.endpoint.test", { endpoint: "contract", account: "main" });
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
    const bare = await call("model.endpoint.test", { endpoint: "contract", account: "spare" }).catch((e: unknown) => e);
    if (!(bare instanceof Error)) expect(parseEndpointTest(bare)).toBeDefined();
  });

  it("discovers models, persists them, and the editor reads the merged list with sources", async () => {
    const raw = await call("model.endpoint.discover", { endpoint: "contract" });
    expect(raw["ok"]).toBe(true);
    const found = parseDiscovered(raw);
    expect(found?.map((m) => m.id)).toEqual(expect.arrayContaining(["contract-model-a", "contract-model-b"]));
    const raw2 = await call("model.endpoint.list");
    // The shared fixture of the model endpoint tests is this reply: record it again when the shape changes.
    const recorded = JSON.parse(readFileSync(resolve(here, "../../extensions/codemcp/test/support/model-endpoints.json"), "utf8")) as { endpoints: unknown[]; templates: unknown[] };
    const reply = raw2 as { endpoints: Json[]; templates: unknown[] };
    expect(shape({ ...reply, endpoints: reply.endpoints.filter((e) => e["id"] === "contract"), templates: reply.templates.slice(0, 1) })).toEqual(shape(recorded));
    const list = parseEndpoints(raw2)!;
    const models = list.endpoints[0]!.models;
    expect(models.find((m) => m.id === "contract-model-a")!.source).toBe("discovered");
    expect(models.find((m) => m.id === "manual-model")!.source).toBe("manual");
    // changing what is known about a listed model is an override: only manual and override entries are sent back
    const override = parseEndpoints(await call("model.endpoint.upsert", { endpoint: endpoint({ models: [{ id: "manual-model" }, { id: "contract-model-a", contextWindow: 64_000, capabilities: { tools: false } }] }), expectedRevision: list.endpoints[0]!.revision }))!;
    const a = override.endpoints[0]!.models.find((m) => m.id === "contract-model-a")!;
    expect(a.source).toBe("override");
    expect(a.contextWindow).toBe(64_000);
    // a failed discovery is an `ok: false` answer with a class, not a list
    await call("model.endpoint.upsert", { endpoint: endpoint({ id: "dead", baseUrl: "http://127.0.0.1:1/v1", accounts: [{ label: "main", maxConcurrent: 1 }], headers: [], models: [] }), create: true });
    await call("model.endpoint.setCredential", { endpoint: "dead", account: "main", family: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", secret: SECRET });
    const dead = await call("model.endpoint.discover", { endpoint: "dead" });
    expect(dead["ok"]).toBe(false);
    expect(dead).toMatchObject({ errorClass: expect.any(String), message: expect.any(String) });
    // The answer still lists what the profile holds (manual and stale entries); this one holds nothing.
    expect(dead["models"]).toEqual([]);
    const deadTest = parseEndpointTest(await call("model.endpoint.test", { endpoint: "dead" }));
    expect(deadTest).toMatchObject({ ok: false });
    expect(deadTest!.errorClass).not.toBe("");
  });

  it("sets the routing defaults, reads them back, and refuses a model of an endpoint that does not exist", async () => {
    const workloads = { light: [], coding: [{ endpoint: "contract", model: "contract-model-a", effort: "high" }, { endpoint: "contract", model: "manual-model" }], reasoning: [], multimodal: [] };
    const list = parseEndpoints(await call("model.routing.set", { workloads, defaultEffort: "medium" }))!;
    expect(list.workloads.coding).toEqual([{ endpoint: "contract", model: "contract-model-a", effort: "high" }, { endpoint: "contract", model: "manual-model", effort: null }]);
    expect(list.defaultEffort).toBe("medium");
    const cleared = parseEndpoints(await call("model.routing.set", { workloads, defaultEffort: null }))!;
    expect(cleared.defaultEffort).toBeNull();
    expect((await refused("model.routing.set", { workloads: { coding: [{ endpoint: "ghost", model: "m" }] } })).code).toBe("InvalidRequest");
    expect((await refused("model.routing.set", { workloads: { heavy: [] } })).code).toBe("InvalidRequest");
    // the routing editor gets the models in order
    expect(routingView(list).saved.coding).toEqual([{ endpoint: "contract", model: "contract-model-a", effort: "high" }, { endpoint: "contract", model: "manual-model", effort: null }]);
  });

  it("is ready only while a listed model has an account with a key", async () => {
    expect((await status()).readiness).toBe("ready");
  });

  it("clears a header value and a key, and the gateway no longer holds them", async () => {
    expect(parseEndpoints(await call("model.endpoint.clearHeader", { endpoint: "contract", name: "x-org" }))!.endpoints.find((e) => e.id === "contract")!.headers).toEqual([{ name: "x-org", hasSecret: false }]);
    expect(parseEndpoints(await call("model.endpoint.clearCredential", { endpoint: "contract", account: "main" }))!.endpoints.find((e) => e.id === "contract")!.accounts.find((a) => a.label === "main")!.hasKey).toBe(false);
    // The unreachable endpoint still has its key: what is missing is a usable model.
    expect((await status()).readiness).toBe("no_route");
    expect((await refused("model.endpoint.setCredential", { endpoint: "ghost", account: "main", family: "openai-chat", baseUrl: base, secret: SECRET })).code).toBe("InvalidRequest");
    expect((await refused("model.endpoint.setCredential", { endpoint: "contract", account: "main", family: "openai-chat", baseUrl: base, secret: "two\nlines" })).code).toBe("InvalidRequest");
  });

  it("removes an endpoint and its routing", async () => {
    const list = parseEndpoints(await call("model.endpoint.remove", { id: "contract" }))!;
    expect(list.endpoints.map((e) => e.id)).not.toContain("contract");
    expect(list.workloads.coding).toEqual([]);
    expect(parseEndpoints(await call("model.endpoint.remove", { id: "dead" }))!.endpoints).toEqual([]);
  });
});

describe("the flows drive the real gateway", () => {
  const stored = new Map<string, string>();
  const script = { inputs: [] as string[], choices: [] as ((items: { label: string; value?: unknown }[]) => unknown)[], confirm: true };
  const said: string[] = [];
  const ui: ModelApiFlowUi = {
    choose: async (_t, _p, items) => script.choices.shift()?.(items) as never,
    confirm: async () => script.confirm,
    input: async (o) => { const v = script.inputs.shift(); return v === undefined || o.validate(v) ? undefined : v; },
    info: (m) => said.push(`info: ${m}`), warn: (m) => said.push(`warn: ${m}`), progress: async (_t, work) => work(),
    fields: (o) => askEach(ui, o),
  };
  const credentials = new EndpointCredentials({ secrets: { get: async (k) => stored.get(k), store: async (k, v) => { stored.set(k, v); }, delete: async (k) => { stored.delete(k); } }, gateway: (m, p) => co.request(m, p), attached: () => true, changed: () => undefined, log: () => undefined });
  const d: ModelApiFlowDeps = {
    gateway: async (m, p) => { const r = await co.request(m, p); replies.push(r); return r; }, ui, credentials,
    state: () => { throw new Error("replaced below"); }, refresh: async () => undefined,
    openEditor: async () => undefined,
  };
  let latest: Json = {};
  let latestStatus: Json = {};
  d.refresh = async () => { latest = await call("model.endpoint.list"); latestStatus = await call("subagent.status"); };
  d.state = () => state({ subagent: parseSubagentStatus(latestStatus), endpoints: parseEndpoints(latest), endpointSecrets: { saved: [...credentials.saved()], issues: credentials.issues() } });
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
    const text = allSectionsText((d.state()), "flow");
    expect(text).toContain("Saved and sent");
    expect(text).not.toContain("sk-replaced-key-1111111111");

    await removeProfile(d, "flow");
    expect(parseEndpoints(latest)!.endpoints.find((x) => x.id === "flow")).toBeUndefined();
    expect(parseEndpoints(latest)!.workloads.light).toEqual([]);
    expect(stored.size).toBe(0);
  });
});

describe("runs and the whole session", () => {
  it("lists runs in a shape the editor reads, and an unknown id is a refusal", async () => {
    expect(parseRuns(await call("subagent.runs"))).toEqual({ runs: [], dropped: 0 });
    expect((await refused("subagent.run", { runId: `sub-${"0".repeat(32)}` })).code).toBe("InvalidRequest");
    expect((await refused("subagent.cancel", { runId: `sub-${"0".repeat(32)}` })).code).toBe("InvalidRequest");
  });

  it("no longer answers the methods of the retired agents and accounts", async () => {
    for (const method of ["managed.status", "managed.configure", "managed.endpoint.list", "agents.managed.list", "accounts.list"]) await expect(co.request(method, {}), method).rejects.toBeInstanceOf(ProtocolError);
  });

  it("no reply of the gateway, from any call above, contains a key or a header value", () => {
    const all = JSON.stringify(replies);
    expect(all.length).toBeGreaterThan(1000);
    for (const secret of [SECRET, HEADER_SECRET, "sk-second-key-0000000000", "sk-replaced-key-1111111111"]) expect(all).not.toContain(secret);
  });
});
