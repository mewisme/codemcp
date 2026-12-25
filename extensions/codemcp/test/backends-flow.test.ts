import { describe, expect, it } from "vitest";
import {
  addAccount, addEndpoint, addModel, addPathDeny, checkBackend, disableBackend, discoverModels, editEndpoint, enableBackend, moveBackend, removeAccount, removeAccountKey, removeEndpoint, removePathDeny, setAccountKey,
  setBackendConcurrency, setConnectorName, setEffortCeiling, setModelCeiling, setBudget, setScopeCeiling, setWorkloadModels, testEndpoint, toggleClaimGuard, type BackendsFlowDeps, type BackendsFlowUi,
} from "../src/ui/backends-flow.js";
import { PROVIDER_PRESETS, parseEndpoints, validateBaseUrl, validateEndpointId } from "../src/ui/backends.js";
import { EndpointCredentials, keyOfAccount, keyOfHeader } from "../src/ui/endpoint-credentials.js";
import { isDangerButton } from "../src/ui/danger-buttons.js";
import { parseManagedStatus } from "../src/ui/managed.js";
import { t } from "../src/i18n.js";
import { API_BACKEND, GEMINI_BACKEND, ENDPOINT, ENDPOINTS, HEALTHY, MULTI, WEB_BACKEND } from "./support/backends.js";
import { state } from "./support/ui-state.js";

const SECRET = "sk-LIVE-0123456789";
type Json = Record<string, unknown>;
type Ask = { kind: string; title: string; detail: string };

/** Test double: a scripted gateway with the endpoint contract and a scripted editor UI that record every call and question. */
function rig(over: { status?: Json; endpoints?: Json; attached?: boolean } = {}) {
  const calls: [string, Json][] = [];
  const said: string[] = [];
  const asked: Ask[] = [];
  const logs: string[] = [];
  const stored = new Map<string, string>();
  const script = { confirm: true, inputs: [] as (string | undefined)[], choices: [] as ((items: { label: string; value?: unknown }[]) => unknown)[], failSecret: false, attached: over.attached ?? true };
  const gw = { status: structuredClone(over.status ?? MULTI) as Json, endpoints: structuredClone(over.endpoints ?? ENDPOINTS) as { endpoints: Json[] } & Json };
  const endpoint = (id: unknown): Json | undefined => gw.endpoints.endpoints.find((e) => e["id"] === id);
  const gateway = async (m: string, p: Json): Promise<Json> => {
    calls.push([m, structuredClone(p)]);
    if (script.failSecret && (m === "managed.endpoint.setCredential" || m === "managed.endpoint.setHeader")) throw new Error(`rejected ${JSON.stringify(p)}`);
    switch (m) {
      case "managed.endpoint.list": return structuredClone(gw.endpoints);
      case "managed.endpoint.upsert": {
        const next = structuredClone(p["endpoint"]) as Json;
        const old = endpoint(next["id"]);
        const accounts = (next["accounts"] as Json[]).map((a) => ({ ...a, hasKey: (old?.["accounts"] as Json[] | undefined)?.find((x) => x["label"] === a["label"])?.["hasKey"] === true, health: { state: "healthy", inFlight: 0 } }));
        const headers = (next["headers"] as Json[]).map((h) => ({ name: h["name"], hasSecret: (old?.["headers"] as Json[] | undefined)?.find((x) => x["name"] === h["name"])?.["hasSecret"] === true }));
        const merged = { ...next, accounts, headers };
        gw.endpoints.endpoints = old ? gw.endpoints.endpoints.map((e) => (e["id"] === next["id"] ? merged : e)) : [...gw.endpoints.endpoints, merged];
        return {};
      }
      case "managed.endpoint.remove": gw.endpoints.endpoints = gw.endpoints.endpoints.filter((e) => e["id"] !== p["id"]); return {};
      case "managed.endpoint.setCredential": { const a = (endpoint(p["endpoint"])?.["accounts"] as Json[] | undefined)?.find((x) => x["label"] === p["account"]); if (a) a["hasKey"] = true; return {}; }
      case "managed.endpoint.clearCredential": { const a = (endpoint(p["endpoint"])?.["accounts"] as Json[] | undefined)?.find((x) => x["label"] === p["account"]); if (a) a["hasKey"] = false; return {}; }
      case "managed.endpoint.setHeader": { const h = (endpoint(p["endpoint"])?.["headers"] as Json[] | undefined)?.find((x) => x["name"] === p["name"]); if (h) h["hasSecret"] = true; return {}; }
      case "managed.endpoint.clearHeader": { const h = (endpoint(p["endpoint"])?.["headers"] as Json[] | undefined)?.find((x) => x["name"] === p["name"]); if (h) h["hasSecret"] = false; return {}; }
      case "managed.endpoint.test": return { ok: true, modelCount: 2 };
      case "managed.endpoint.discover": return { ok: true, models: [{ id: "found-1", source: "discovered", capabilities: { tools: true } }, { id: "local-7b", source: "discovered", capabilities: {} }] };
      case "managed.configure": {
        const patch = p["patch"] as Json;
        if (p["backend"] === undefined) gw.status = { ...gw.status, config: { ...(gw.status["config"] as Json), ...patch } };
        return {};
      }
      default: return {};
    }
  };
  const credentials = new EndpointCredentials({ secrets: { get: async (k) => stored.get(k), store: async (k, v) => { stored.set(k, v); }, delete: async (k) => { stored.delete(k); } }, gateway, attached: () => script.attached, changed: () => undefined, log: (l) => logs.push(l) });
  const ui: BackendsFlowUi = {
    choose: async (title, _p, items) => { asked.push({ kind: "choose", title, detail: items.map((i) => i.label).join("|") }); const next = script.choices.shift(); return (next ? next(items) : undefined) as never; },
    confirm: async (title, detail, button) => { asked.push({ kind: "confirm", title, detail: `${detail} [${button}]` }); return script.confirm; },
    input: async (o) => { asked.push({ kind: "input", title: o.title, detail: o.prompt }); const v = script.inputs.shift(); if (v !== undefined && o.validate(v)) return undefined; return v; },
    info: (m) => said.push(`info: ${m}`),
    warn: (m) => said.push(`warn: ${m}`),
    progress: async (_title, work) => work(),
  };
  const d: BackendsFlowDeps = {
    gateway, ui, credentials,
    state: () => state({ managed: parseManagedStatus(gw.status), endpoints: parseEndpoints(gw.endpoints), endpointSecrets: { saved: [...credentials.saved()], issues: credentials.issues() } }),
    refresh: async () => undefined,
  };
  const pick = (label: string) => (items: { label: string; value?: unknown }[]) => { const hit = items.find((i) => i.label.includes(label)); if (!hit) throw new Error(`no choice "${label}" in ${items.map((i) => i.label).join(", ")}`); return hit.value; };
  return { d, calls, said, asked, script, stored, logs, gw, credentials, pick, methods: () => calls.map((c) => c[0]) };
}

describe("turning a backend on and off", () => {
  it("shows the terms with Cancel as the default and sends acknowledgeTerms only after consent", async () => {
    const r = rig({ status: { ...MULTI, backends: [{ ...WEB_BACKEND, enabled: false }, API_BACKEND] } });
    r.script.confirm = false;
    await enableBackend(r.d, "chatgpt-web");
    expect(r.calls).toEqual([]);
    expect(r.asked[0]!.detail).toContain("Managed agents automate chatgpt.com");
    r.script.confirm = true;
    await enableBackend(r.d, "chatgpt-web");
    expect(r.calls).toEqual([["managed.configure", { backend: "chatgpt-web", patch: { enabled: true, acknowledgeTerms: true } }]]);
  });
  it("turns on a backend that needs no acknowledgement without asking", async () => {
    const r = rig({ status: { ...MULTI, backends: [WEB_BACKEND, { ...API_BACKEND, enabled: false }] } });
    await enableBackend(r.d, "model-api");
    expect(r.asked).toEqual([]);
    expect(r.calls).toEqual([["managed.configure", { backend: "model-api", patch: { enabled: true } }]]);
  });
  it("refuses a backend that no longer exists and asks before turning one off with a danger button", async () => {
    const r = rig();
    await enableBackend(r.d, "ghost");
    expect(r.calls).toEqual([]);
    expect(r.said[0]).toMatch(/no longer exists/);
    await disableBackend(r.d, "chatgpt-web");
    const ask = r.asked.find((a) => a.kind === "confirm")!;
    expect(ask.detail).toMatch(/\[Turn off\]$/);
    expect(isDangerButton("Turn off")).toBe(true);
    expect(r.calls).toEqual([["managed.configure", { backend: "chatgpt-web", patch: { enabled: false } }]]);
  });
  it("checks readiness and reports the failing item the gateway named", async () => {
    const r = rig();
    await checkBackend(r.d, "model-api");
    expect(r.calls).toEqual([["managed.check", { backend: "model-api" }]]);
    expect(r.said[0]).toMatch(/model-api is not ready: accounts: no endpoint has a usable account/);
  });
});

describe("the settings of a browser backend are per backend", () => {
  const three = { ...MULTI, backends: [WEB_BACKEND, GEMINI_BACKEND, API_BACKEND] };
  it("edits the connector name of gemini-web with a patch addressed to gemini-web, asking with its own label", async () => {
    const r = rig({ status: three });
    r.script.inputs = ["  Gemini connector  "];
    await setConnectorName(r.d, "gemini-web");
    expect(r.asked[0]).toMatchObject({ kind: "input", title: "Gemini Web connector name" });
    expect(r.calls).toEqual([["managed.configure", { backend: "gemini-web", patch: { connectorName: "Gemini connector" } }]]);
    const bad = rig({ status: three });
    bad.script.inputs = ["x".repeat(65)];
    await setConnectorName(bad.d, "gemini-web");
    expect(bad.calls).toEqual([]);
  });
  it("asks for the connector name before the terms when a browser backend has none, and sends both in one patch", async () => {
    const r = rig({ status: three });
    r.script.inputs = ["My Gemini connector"];
    await enableBackend(r.d, "gemini-web");
    expect(r.asked.map((a) => a.kind)).toEqual(["input", "confirm"]);
    expect(r.asked[0]!.title).toBe("Gemini Web connector name");
    expect(r.calls).toEqual([["managed.configure", { backend: "gemini-web", patch: { enabled: true, acknowledgeTerms: true, connectorName: "My Gemini connector" } }]]);
    const dismissed = rig({ status: three });
    dismissed.script.inputs = [undefined];
    await enableBackend(dismissed.d, "gemini-web");
    expect(dismissed.asked.map((a) => a.kind)).toEqual(["input"]);
    expect(dismissed.calls).toEqual([]);
  });
  it("does not ask for a name a backend already has", async () => {
    const r = rig({ status: { ...three, backends: [{ ...GEMINI_BACKEND, enabled: false, config: { connectorName: "CodeMCP", maxAgents: 1 } }] } });
    await enableBackend(r.d, "gemini-web");
    expect(r.asked.map((a) => a.kind)).toEqual(["confirm"]);
    expect(r.calls).toEqual([["managed.configure", { backend: "gemini-web", patch: { enabled: true, acknowledgeTerms: true } }]]);
  });
  it("sets the model and effort ceilings of one backend", async () => {
    const r = rig({ status: three });
    r.script.choices = [r.pick("4"), r.pick("extra-high")];
    await setModelCeiling(r.d, "gemini-web");
    await setEffortCeiling(r.d, "gemini-web");
    expect(r.calls).toEqual([
      ["managed.configure", { backend: "gemini-web", patch: { maxModelTier: 4 } }],
      ["managed.configure", { backend: "gemini-web", patch: { maxEffort: "extra-high" } }],
    ]);
    // the defaults are not changed again
    const same = rig({ status: three });
    same.script.choices = [same.pick("3"), same.pick("high")];
    await setModelCeiling(same.d, "gemini-web");
    await setEffortCeiling(same.d, "gemini-web");
    expect(same.calls).toEqual([]);
  });
  it("sets the concurrency of one backend, and refuses a model API", async () => {
    const r = rig({ status: three });
    r.script.choices = [r.pick("3")];
    await setBackendConcurrency(r.d, "gemini-web");
    expect(r.calls).toEqual([
      ["managed.configure", { backend: "gemini-web", patch: { maxAgents: 3 } }],
    ]);
    const api = rig({ status: three });
    await setConnectorName(api.d, "model-api");
    expect(api.calls).toEqual([]);
    expect(api.said[0]).toMatch(/no browser settings/);
  });
});

describe("the failover order", () => {
  it("moves a backend and sends the whole new order", async () => {
    const r = rig();
    await moveBackend(r.d, "chatgpt-web", "up");
    expect(r.calls).toEqual([["managed.configure", { patch: { routingOrder: ["chatgpt-web", "model-api"] } }]]);
  });
  it("does nothing at the ends and adds an unlisted backend at the end when moved up", async () => {
    const r = rig();
    await moveBackend(r.d, "model-api", "up");
    await moveBackend(r.d, "chatgpt-web", "down");
    expect(r.calls).toEqual([]);
    const partial = rig({ status: { ...MULTI, config: { ...(MULTI.config as Json), routingOrder: ["model-api"] } } });
    await moveBackend(partial.d, "chatgpt-web", "up");
    expect(partial.calls).toEqual([["managed.configure", { patch: { routingOrder: ["chatgpt-web", "model-api"] } }]]);
  });
});

describe("scope limit, budget and guard", () => {
  it("asks before widening the scope limit to commands and sends the whole list", async () => {
    const r = rig();
    r.script.choices.push(r.pick("read, write, execute"));
    r.script.confirm = false;
    await setScopeCeiling(r.d, "model-api");
    expect(r.calls).toEqual([]);
    r.script.choices.push(r.pick("read, write, execute"));
    r.script.confirm = true;
    await setScopeCeiling(r.d, "model-api");
    expect(r.calls).toEqual([["managed.configure", { backend: "model-api", patch: { scopeCeiling: ["read", "write", "execute"] } }]]);
    const narrow = rig();
    narrow.script.choices.push(narrow.pick("read"));
    await setScopeCeiling(narrow.d, "model-api");
    expect(narrow.asked.some((a) => a.kind === "confirm")).toBe(false);
  });
  it("changes one budget ceiling and keeps the others", async () => {
    const r = rig();
    r.script.choices.push(r.pick("Tool calls"));
    r.script.inputs.push("40");
    await setBudget(r.d, "model-api");
    expect(r.calls).toEqual([["managed.configure", { backend: "model-api", patch: { budget: { maxTurns: 30, maxWallSeconds: 900, maxToolCalls: 40 } } }]]);
    const bad = rig();
    bad.script.choices.push(bad.pick("Tool calls"));
    bad.script.inputs.push("lots");
    await setBudget(bad.d, "model-api");
    expect(bad.calls).toEqual([]);
  });
  it("asks before turning the claim guard off, and not before turning it on", async () => {
    const r = rig();
    r.script.confirm = false;
    await toggleClaimGuard(r.d);
    expect(r.calls).toEqual([]);
    expect(isDangerButton(t("ui.backends_flow.turn_the_guard_off"))).toBe(true);
    r.script.confirm = true;
    await toggleClaimGuard(r.d);
    expect(r.calls).toEqual([["managed.configure", { patch: { claimGuard: false } }]]);
    r.asked.length = 0;
    await toggleClaimGuard(r.d);
    expect(r.asked).toEqual([]);
    expect(r.calls[1]).toEqual(["managed.configure", { patch: { claimGuard: true } }]);
  });
  it("adds and removes a denied path with confirmation, refusing duplicates", async () => {
    const r = rig();
    r.script.inputs.push("secrets/**", "**/*.pem");
    await addPathDeny(r.d);
    await addPathDeny(r.d);
    expect(r.calls).toEqual([["managed.configure", { patch: { pathDeny: ["secrets/**", "**/*.pem"] } }]]);
    r.calls.length = 0;
    r.script.choices.push(r.pick("secrets"));
    await removePathDeny(r.d);
    expect(r.calls).toEqual([["managed.configure", { patch: { pathDeny: ["**/*.pem"] } }]]);
    expect(isDangerButton(t("ui.backends_flow.remove_the_path"))).toBe(true);
  });
});

describe("adding an endpoint and its key", () => {
  it("sends no secret in the endpoint, and the key only in setCredential", async () => {
    const r = rig({ endpoints: { ...ENDPOINTS, endpoints: [] } });
    r.script.choices.push(r.pick("Other provider"), r.pick("Chat Completions"));
    r.script.inputs.push("acme", "https://api.acme.test/v1", "main", SECRET);
    await addEndpoint(r.d);
    const [upsert, set] = [r.calls.find((c) => c[0] === "managed.endpoint.upsert")!, r.calls.find((c) => c[0] === "managed.endpoint.setCredential")!];
    expect(upsert[1]).toEqual({ endpoint: { id: "acme", label: "acme", family: "openai-chat", baseUrl: "https://api.acme.test/v1", timeoutMs: 120_000, headers: [], accounts: [{ label: "main", maxConcurrent: 4 }], models: [] } });
    expect(set[1]).toEqual({ endpoint: "acme", account: "main", secret: SECRET });
    for (const [method, payload] of r.calls) if (JSON.stringify(payload).includes(SECRET)) expect(method).toBe("managed.endpoint.setCredential");
    expect(r.stored.get(keyOfAccount("acme", "main"))).toBe(SECRET);
    // once the key is sent the models are asked for; the gateway keeps the answer itself
    expect(r.methods()).toContain("managed.endpoint.discover");
    expect(r.said.join("\n")).not.toContain(SECRET);
    expect(JSON.stringify(r.d.state())).not.toContain(SECRET);
    expect(r.logs.join("\n")).not.toContain(SECRET);
    expect(r.methods().filter((m) => m === "managed.endpoint.upsert")).toHaveLength(1);
  });
  it("refuses an address that is not https (except this computer), a duplicate id and a bad label before any call", async () => {
    const r = rig();
    r.script.choices.push(r.pick("Other provider"), r.pick("Responses"));
    r.script.inputs.push("openai");
    await addEndpoint(r.d);
    expect(r.asked.at(-1)!.title).toBe("Name the endpoint");
    expect(r.methods().filter((m) => m !== "managed.endpoint.list")).toEqual([]);
    const http = rig({ endpoints: { ...ENDPOINTS, endpoints: [] } });
    http.script.choices.push(http.pick("Other provider"), http.pick("Anthropic"));
    http.script.inputs.push("x", "http://api.example.com", undefined);
    await addEndpoint(http.d);
    expect(http.methods().filter((m) => m !== "managed.endpoint.list")).toEqual([]);
  });
  it("adds a known provider with only its key asked, and gives a second one the next free id", async () => {
    const r = rig({ endpoints: { ...ENDPOINTS, endpoints: [] } });
    for (let i = 0; i < 2; i += 1) { r.script.choices.push(r.pick("DeepSeek")); r.script.inputs.push(SECRET); await addEndpoint(r.d); }
    const sent = r.calls.filter((c) => c[0] === "managed.endpoint.upsert").map((c) => c[1]["endpoint"] as Json);
    expect(sent.map((e) => [e["id"], e["label"], e["family"], e["baseUrl"]])).toEqual([
      ["deepseek", "DeepSeek", "anthropic", "https://api.deepseek.com/anthropic"],
      ["deepseek-2", "DeepSeek 2", "anthropic", "https://api.deepseek.com/anthropic"],
    ]);
    expect(r.asked.filter((a) => a.kind === "input").map((a) => a.title)).toEqual(["API key for main on deepseek", "API key for main on deepseek-2"]);
    expect(r.calls.filter((c) => c[0] === "managed.endpoint.discover").map((c) => c[1]["endpoint"])).toEqual(["deepseek", "deepseek-2"]);
  });
  it("offers only providers whose id and address the editor itself would accept", () => {
    for (const p of PROVIDER_PRESETS) expect([p.id, validateEndpointId(p.id), validateBaseUrl(p.baseUrl)]).toEqual([p.id, undefined, undefined]);
    expect(new Set(PROVIDER_PRESETS.map((p) => p.id)).size).toBe(PROVIDER_PRESETS.length);
  });
  it("sends nothing when the first question is dismissed", async () => {
    const r = rig();
    await addEndpoint(r.d);
    expect(r.methods().filter((m) => m !== "managed.endpoint.list")).toEqual([]);
  });
});

describe("API keys live in secret storage and reach the gateway only through the credential calls", () => {
  it("stores, sends and names the outcome without the value", async () => {
    const r = rig();
    r.gw.endpoints.endpoints = [{ ...ENDPOINT, accounts: [{ ...HEALTHY, hasKey: false }] }];
    r.script.inputs.push(`  ${SECRET}  `);
    await setAccountKey(r.d, "openai:main");
    expect(r.stored.get(keyOfAccount("openai", "main"))).toBe(SECRET);
    expect(r.calls.filter((c) => c[0] === "managed.endpoint.setCredential")).toEqual([["managed.endpoint.setCredential", { endpoint: "openai", account: "main", secret: SECRET }]]);
    expect(r.said).toEqual(["info: The key was saved and sent to the gateway."]);
    expect(r.asked.find((a) => a.kind === "input")!.title).toBe("API key for main on openai");
  });
  it("reports a refused push, scrubs the value from the message and the log, remembers the problem and keeps the stored key", async () => {
    const r = rig();
    r.script.failSecret = true;
    r.script.inputs.push(SECRET);
    await setAccountKey(r.d, "openai:main");
    expect(r.said).toHaveLength(1);
    expect(r.said[0]).toMatch(/^warn: The gateway could not use the API key of account main on endpoint openai/);
    expect(r.said[0]).not.toContain(SECRET);
    expect(r.logs.join("\n")).not.toContain(SECRET);
    expect(r.credentials.issues()).toHaveLength(1);
    expect(JSON.stringify(r.credentials.issues())).not.toContain(SECRET);
    expect(r.stored.get(keyOfAccount("openai", "main"))).toBe(SECRET);
    expect(r.credentials.saved().has(keyOfAccount("openai", "main"))).toBe(true);
  });
  it("keeps the key and says it will be sent when no gateway is attached", async () => {
    const r = rig({ attached: false });
    r.gw.endpoints.endpoints = [{ ...ENDPOINT, accounts: [{ ...HEALTHY, hasKey: false }] }];
    r.script.inputs.push(SECRET);
    await setAccountKey(r.d, "openai:main");
    expect(r.calls).toEqual([]);
    expect(r.stored.size).toBe(1);
    expect(r.said[0]).toMatch(/It is sent when the gateway is attached/);
    expect(r.credentials.issues()).toEqual([{ what: "the API key of account main on endpoint openai", why: "not attached to the gateway" }]);
  });
  it("re-sends only what the gateway does not hold on every link, and everything when forced", async () => {
    const r = rig();
    r.gw.endpoints.endpoints = [{ ...ENDPOINT, accounts: [{ ...HEALTHY, hasKey: false }, { ...HEALTHY, label: "spare", hasKey: true }], headers: [{ name: "X-Org", hasSecret: false }] }];
    r.stored.set(keyOfAccount("openai", "main"), SECRET);
    r.stored.set(keyOfAccount("openai", "spare"), "sk-other");
    r.stored.set(keyOfHeader("openai", "X-Org"), "org-1");
    expect(await r.credentials.sync()).toBe(2);
    expect(r.calls.filter((c) => c[0] !== "managed.endpoint.list").map((c) => [c[0], c[1]["endpoint"], c[1]["account"] ?? c[1]["name"]])).toEqual([["managed.endpoint.setCredential", "openai", "main"], ["managed.endpoint.setHeader", "openai", "X-Org"]]);
    r.calls.length = 0;
    expect(await r.credentials.sync()).toBe(0);
    expect(await r.credentials.sync(true)).toBe(3);
    expect(r.credentials.saved().size).toBe(3);
  });
  it("lets the other secrets go when one push fails, and reports the failure", async () => {
    const r = rig();
    r.gw.endpoints.endpoints = [{ ...ENDPOINT, accounts: [{ ...HEALTHY, hasKey: false }], headers: [{ name: "X-Org", hasSecret: false }] }];
    r.stored.set(keyOfAccount("openai", "main"), SECRET);
    r.stored.set(keyOfHeader("openai", "X-Org"), "org-1");
    r.script.failSecret = true;
    expect(await r.credentials.sync()).toBe(0);
    expect(r.calls.filter((c) => c[0] !== "managed.endpoint.list")).toHaveLength(2);
    expect(r.credentials.issues()).toHaveLength(2);
    expect(JSON.stringify(r.credentials.issues())).not.toMatch(/sk-LIVE|org-1/);
  });
  it("removes a key from both sides after a confirmation with a danger button, and does nothing when declined", async () => {
    const r = rig();
    r.stored.set(keyOfAccount("openai", "main"), SECRET);
    r.script.confirm = false;
    await removeAccountKey(r.d, "openai:main");
    expect(r.calls).toEqual([]);
    expect(r.stored.size).toBe(1);
    r.script.confirm = true;
    await removeAccountKey(r.d, "openai:main");
    expect(r.asked.at(-1)!.detail).toMatch(/\[Remove key\]$/);
    expect(isDangerButton("Remove key")).toBe(true);
    expect(r.calls).toEqual([["managed.endpoint.clearCredential", { endpoint: "openai", account: "main" }]]);
    expect(r.stored.size).toBe(0);
  });
  it("removes an account with its key and then the account itself", async () => {
    const r = rig();
    r.stored.set(keyOfAccount("openai", "main"), SECRET);
    await removeAccount(r.d, "openai:main");
    expect(r.asked.at(-1)!.detail).toMatch(/\[Remove account\]$/);
    expect(r.methods().filter((m) => m !== "managed.endpoint.list")).toEqual(["managed.endpoint.clearCredential", "managed.endpoint.upsert"]);
    expect((r.calls.find((c) => c[0] === "managed.endpoint.upsert")![1]["endpoint"] as Json)["accounts"]).toEqual([{ label: "spare", maxConcurrent: 2 }]);
    expect(r.stored.size).toBe(0);
  });
  it("removes an endpoint with a danger confirmation and drops the keys saved here", async () => {
    const r = rig();
    r.stored.set(keyOfAccount("openai", "main"), SECRET);
    r.stored.set(keyOfAccount("openai", "spare"), "sk-2");
    r.stored.set(keyOfHeader("openai", "X-Org"), "org");
    r.script.confirm = false;
    await removeEndpoint(r.d, "openai");
    expect(r.methods().filter((m) => m !== "managed.endpoint.list")).toEqual([]);
    expect(r.stored.size).toBe(3);
    r.script.confirm = true;
    await removeEndpoint(r.d, "openai");
    expect(r.asked.at(-1)!.detail).toMatch(/\[Remove endpoint\]$/);
    expect(r.calls.filter((c) => c[0] === "managed.endpoint.remove")).toEqual([["managed.endpoint.remove", { id: "openai" }]]);
    expect(r.stored.size).toBe(0);
  });
  it("every destructive confirming button of this page is a danger button", () => {
    for (const key of ["ui.backends_flow.remove_account", "ui.backends_flow.remove_endpoint", "ui.backends_flow.remove_header", "ui.backends_flow.remove_key", "ui.backends_flow.remove_model", "ui.backends_flow.send_keys_to_the_new_address"] as const) expect(isDangerButton(t(key)), key).toBe(true);
  });
});

describe("editing an endpoint", () => {
  it("asks before keys go to a new address and sends non-secret fields only", async () => {
    const r = rig();
    r.script.choices.push(r.pick("Address"));
    r.script.inputs.push("https://api.other.test/v1");
    r.script.confirm = false;
    await editEndpoint(r.d, "openai");
    expect(r.methods().filter((m) => m !== "managed.endpoint.list")).toEqual([]);
    expect(r.asked.find((a) => a.kind === "confirm")!.detail).toContain("https://api.other.test/v1");
    r.script.choices.push(r.pick("Address"));
    r.script.inputs.push("https://api.other.test/v1");
    r.script.confirm = true;
    await editEndpoint(r.d, "openai");
    const up = r.calls.find((c) => c[0] === "managed.endpoint.upsert")![1]["endpoint"] as Json;
    expect(up["baseUrl"]).toBe("https://api.other.test/v1");
    expect(up["headers"]).toEqual([{ name: "X-Org" }]);
    expect(JSON.stringify(up)).not.toMatch(/hasSecret|hasKey|health/);
  });
  it("adds a header and sends its value only through setHeader", async () => {
    const r = rig();
    r.script.choices.push(r.pick("Add a header"));
    r.script.inputs.push("X-Team", "team-secret");
    await editEndpoint(r.d, "openai");
    expect(r.calls.find((c) => c[0] === "managed.endpoint.setHeader")![1]).toEqual({ endpoint: "openai", name: "x-team", value: "team-secret" });
    for (const [method, payload] of r.calls) if (JSON.stringify(payload).includes("team-secret")) expect(method).toBe("managed.endpoint.setHeader");
    expect(r.stored.get(keyOfHeader("openai", "x-team"))).toBe("team-secret");
  });
  it("adds an account with its limit and a key", async () => {
    const r = rig();
    r.script.inputs.push("backup", "3", SECRET);
    await addAccount(r.d, "openai");
    expect(r.methods().filter((m) => m !== "managed.endpoint.list")).toEqual(["managed.endpoint.upsert", "managed.endpoint.setCredential"]);
    expect(((r.calls.find((c) => c[0] === "managed.endpoint.upsert")![1]["endpoint"] as Json)["accounts"] as Json[]).at(-1)).toEqual({ label: "backup", maxConcurrent: 3 });
  });
  it("registers a model the provider does not list, with its window and capabilities", async () => {
    const r = rig();
    r.script.inputs.push("my-model", "32000");
    r.script.choices.push(r.pick("Tool calls and images"));
    await addModel(r.d, "openai");
    const models = (r.calls.find((c) => c[0] === "managed.endpoint.upsert")![1]["endpoint"] as Json)["models"] as Json[];
    expect(models.at(-1)).toEqual({ id: "my-model", source: "manual", contextWindow: 32_000, capabilities: { tools: true, images: true, thinking: false } });
    expect(models.map((m) => m["id"])).toEqual(["local-7b", "my-model"]);
  });
  it("tests an endpoint and finds models, keeping the ones added by hand", async () => {
    const r = rig();
    r.script.choices.push(r.pick("main"));
    await testEndpoint(r.d, "openai");
    expect(r.calls.find((c) => c[0] === "managed.endpoint.test")![1]).toEqual({ endpoint: "openai", account: "main" });
    expect(r.said[0]).toBe("info: The endpoint answered and lists 2 models.");
    await discoverModels(r.d, "openai");
    expect(r.said.at(-1)).toBe("info: Found 2 models.");
    // the gateway keeps what the provider listed next to what you entered: nothing is written back
    expect(r.methods()).not.toContain("managed.endpoint.upsert");
  });
});

describe("default models per kind of work", () => {
  it("sends the whole map with the chosen ordered models and the effort of a thinking model", async () => {
    const r = rig();
    r.gw.endpoints.endpoints = [{ ...ENDPOINT, models: [{ id: "gpt-x", source: "discovered", capabilities: { tools: true, thinking: true } }, { id: "local-7b", source: "manual", capabilities: {} }] }];
    r.script.choices.push(r.pick("gpt-x"), r.pick("local-7b"));
    r.script.inputs.push("high");
    await setWorkloadModels(r.d, "reasoning");
    const call = r.calls.find((c) => c[0] === "managed.routing.set")!;
    expect(call[1]).toEqual({
      workloads: { light: [], coding: [{ endpoint: "openai", model: "gpt-x", effort: "high" }, { endpoint: "openai", model: "local-7b" }], reasoning: [{ endpoint: "openai", model: "gpt-x", effort: "high" }, { endpoint: "openai", model: "local-7b" }], multimodal: [] },
      defaultEffort: "medium",
    });
  });
  it("says to add a model first when there is none", async () => {
    const r = rig({ endpoints: { ...ENDPOINTS, endpoints: [{ ...ENDPOINT, models: [] }] } });
    await setWorkloadModels(r.d, "coding");
    expect(r.methods().filter((m) => m !== "managed.endpoint.list")).toEqual([]);
    expect(r.said[0]).toMatch(/Add or find a model first/);
  });
});
