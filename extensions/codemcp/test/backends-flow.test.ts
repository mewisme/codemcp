import { describe, expect, it } from "vitest";
import {
  addAccount, addModel, editModel, removeModel, addPathDeny, checkBackend, disableBackend, discoverModels, enableBackend, manageHeaders, setAccountLimit, moveBackend, removeAccount, removeAccountKey, removePathDeny, setAccountKey,
  setBackendConcurrency, setConnectorName, setEffortCeiling, setModelCeiling, setBudget, setScopeCeiling, testEndpoint, toggleClaimGuard, type BackendsFlowDeps, type BackendsFlowUi,
} from "../src/ui/backends-flow.js";
import { askEach } from "../src/ui/page-dialogs.js";
import { askKey, createProfile, providersOf, removeProfile, removeTemplate, retryCleanup, saveTemplate, type ProfileDraft } from "../src/ui/profile-flow.js";
import { ProtocolError } from "@codemcp/protocol";
import { endpointKey, withResource } from "../src/ui/resource-lock.js";
import { parseEndpoints } from "../src/ui/backends.js";
import { createGatewayAdapter } from "../src/ui/editors/kinds/gateway.js";
import { createProfileAdapter, type ProfileFormDraft } from "../src/ui/editors/kinds/profile.js";
import type { EditorAdapter, Loaded, Outcome } from "../src/ui/editors/adapter.js";
import type { EditorTarget } from "../src/ui/editors/protocol.js";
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
/** The fields of a page dialog are answered one by one from the same script as single questions. */
function rig(over: { status?: Json; endpoints?: Json; attached?: boolean } = {}) {
  const calls: [string, Json][] = [];
  const said: string[] = [];
  const asked: Ask[] = [];
  const logs: string[] = [];
  const stored = new Map<string, string>();
  const script = { confirm: true, inputs: [] as (string | undefined)[], choices: [] as ((items: { label: string; value?: unknown }[]) => unknown)[], failSecret: false, failStore: false, failStoreOf: undefined as ((key: string) => boolean) | undefined, failDelete: false, onInput: undefined as (() => void) | undefined, onConfirm: undefined as (() => void) | undefined, fail: undefined as ((method: string) => Error | undefined) | undefined, unread: false, discoverThrows: false, discoverError: undefined as string | undefined, attached: over.attached ?? true };
  const gw = { status: structuredClone(over.status ?? MULTI) as Json, endpoints: structuredClone(over.endpoints ?? ENDPOINTS) as { endpoints: Json[] } & Json };
  const endpoint = (id: unknown): Json | undefined => gw.endpoints.endpoints.find((e) => e["id"] === id);
  const gateway = async (m: string, p: Json): Promise<Json> => {
    calls.push([m, structuredClone(p)]);
    const refusal = script.fail?.(m);
    if (refusal) throw refusal;
    if (script.failSecret && (m === "managed.endpoint.setCredential" || m === "managed.endpoint.setHeader")) throw new Error(`rejected ${JSON.stringify(p)}`);
    // Like the gateway: a secret is accepted only for the protocol and address the profile has now.
    if (m === "managed.endpoint.setCredential" || m === "managed.endpoint.setHeader") {
      const e = endpoint(p["endpoint"]);
      if (e && (e["family"] !== p["family"] || e["baseUrl"] !== p["baseUrl"])) throw new Error("the address of the profile changed");
    }
    if (m === "managed.endpoint.discover" && script.discoverThrows) throw new Error("the request timed out");
    switch (m) {
      case "managed.endpoint.list": return structuredClone(gw.endpoints);
      case "managed.endpoint.upsert": {
        const next = structuredClone(p["endpoint"]) as Json;
        const old = endpoint(next["id"]);
        const accounts = (next["accounts"] as Json[]).map((a) => ({ ...a, hasKey: (old?.["accounts"] as Json[] | undefined)?.find((x) => x["label"] === a["label"])?.["hasKey"] === true, health: { state: "healthy", inFlight: 0 } }));
        const headers = (next["headers"] as Json[]).map((h) => ({ name: h["name"], hasSecret: (old?.["headers"] as Json[] | undefined)?.find((x) => x["name"] === h["name"])?.["hasSecret"] === true }));
        const models = (next["models"] as Json[]).map((m) => ({ source: "manual", ...m }));
        const merged = { ...next, accounts, headers, models, state: accounts.some((a) => a.hasKey) ? "ready" : "noKey" };
        gw.endpoints.endpoints = old ? gw.endpoints.endpoints.map((e) => (e["id"] === next["id"] ? merged : e)) : [...gw.endpoints.endpoints, merged];
        return {};
      }
      case "managed.endpoint.remove": gw.endpoints.endpoints = gw.endpoints.endpoints.filter((e) => e["id"] !== p["id"]); return {};
      case "managed.endpoint.setCredential": { const a = (endpoint(p["endpoint"])?.["accounts"] as Json[] | undefined)?.find((x) => x["label"] === p["account"]); if (a) a["hasKey"] = true; return {}; }
      case "managed.endpoint.clearCredential": { const a = (endpoint(p["endpoint"])?.["accounts"] as Json[] | undefined)?.find((x) => x["label"] === p["account"]); if (a) a["hasKey"] = false; return {}; }
      case "managed.endpoint.setHeader": { const h = (endpoint(p["endpoint"])?.["headers"] as Json[] | undefined)?.find((x) => x["name"] === p["name"]); if (h) h["hasSecret"] = true; return {}; }
      case "managed.endpoint.clearHeader": { const h = (endpoint(p["endpoint"])?.["headers"] as Json[] | undefined)?.find((x) => x["name"] === p["name"]); if (h) h["hasSecret"] = false; return {}; }
      case "managed.endpoint.test": return { ok: true, modelCount: 2 };
      case "managed.endpoint.discover": return script.discoverError !== undefined ? { ok: false, errorClass: script.discoverError, message: "no", models: [] } : { ok: true, models: [{ id: "found-1", source: "discovered", capabilities: { tools: true } }, { id: "local-7b", source: "discovered", capabilities: {} }] };
      case "managed.endpoint.removePreview": {
        const e = endpoint(p["id"]) as Json;
        return { id: p["id"], label: e["label"] ?? p["id"], accounts: (e["accounts"] as Json[]).map((a) => ({ label: a["label"], hasKey: a["hasKey"] === true })), headers: (e["headers"] as Json[]).map((h) => ({ name: h["name"], hasSecret: h["hasSecret"] === true })), manualModels: ["local-7b"], cachedModels: 3,
          routing: [{ workload: "coding", position: 0, model: "gpt-x", effort: "high", remaining: [{ endpoint: "other", model: "m2" }], usesGatewaySelection: false }, { workload: "light", position: 0, model: "gpt-x", effort: null, remaining: [], usesGatewaySelection: true }], template: { id: "openai", label: "OpenAI" }, revision: 1 };
      }
      case "managed.template.upsert": { const tpl = p["template"] as Json; const list = (gw.endpoints["templates"] as Json[] | undefined) ?? []; gw.endpoints["templates"] = [...list.filter((x) => x["id"] !== tpl["id"]), { ...tpl, builtIn: false, profiles: list.find((x) => x["id"] === tpl["id"])?.["profiles"] ?? [] }]; return {}; }
      case "managed.template.remove": gw.endpoints["templates"] = ((gw.endpoints["templates"] as Json[] | undefined) ?? []).filter((x) => x["id"] !== p["id"]); return {};
      case "managed.configure": {
        const patch = p["patch"] as Json;
        if (p["backend"] === undefined) gw.status = { ...gw.status, config: { ...(gw.status["config"] as Json), ...patch } };
        return {};
      }
      default: return {};
    }
  };
  const orphans: string[] = [];
  const credentials = new EndpointCredentials({
    secrets: {
      get: async (k) => stored.get(k),
      store: async (k, v) => { if (script.failStore || script.failStoreOf?.(k)) throw new Error("the vault is locked"); stored.set(k, v); },
      delete: async (k) => { if (script.failDelete) throw new Error("the vault is locked"); stored.delete(k); },
    },
    gateway, attached: () => script.attached, changed: () => undefined, log: (l) => logs.push(l),
    orphans: { load: () => orphans, save: async (keys) => { orphans.length = 0; orphans.push(...keys); } },
  });
  const ui: BackendsFlowUi = {
    choose: async (title, _p, items) => { asked.push({ kind: "choose", title, detail: items.map((i) => i.label).join("|") }); const next = script.choices.shift(); return (next ? next(items) : undefined) as never; },
    confirm: async (title, detail, button) => { asked.push({ kind: "confirm", title, detail: `${detail} [${button}]` }); script.onConfirm?.(); return script.confirm; },
    input: async (o) => { asked.push({ kind: "input", title: o.title, detail: o.prompt }); script.onInput?.(); const v = script.inputs.shift(); if (v !== undefined && o.validate(v)) return undefined; return v; },
    info: (m) => said.push(`info: ${m}`),
    warn: (m) => said.push(`warn: ${m}`),
    progress: async (_title, work) => work(),
    fields: (o) => askEach(ui, o),
  };
  const opened: [string, unknown][] = [];
  const d: BackendsFlowDeps = {
    gateway, ui, credentials,
    openEditor: async (kind, target) => { opened.push([kind, target]); },
    state: () => state({ managed: parseManagedStatus(gw.status), endpoints: script.unread ? undefined : parseEndpoints(gw.endpoints), endpointSecrets: { saved: [...credentials.saved()], issues: credentials.issues() } }),
    refresh: async () => undefined,
  };
  const pick = (label: string) => (items: { label: string; value?: unknown }[]) => { const hit = items.find((i) => i.label.includes(label)); if (!hit) throw new Error(`no choice "${label}" in ${items.map((i) => i.label).join(", ")}`); return hit.value; };
  /** The API keys and header values stored, without the destination each is bound to. */
  const secrets = () => [...stored.keys()].filter((k) => !k.endsWith(".destination"));
  /** A draft of the create form: it names the protocol and address the provider had when the form showed it. */
  const draft = (templateId: string, name: string, key: string): ProfileDraft => {
    const p = providersOf(parseEndpoints(gw.endpoints)!).find((x) => x.id === templateId)!;
    return { templateId, name, key, family: p.family, baseUrl: p.baseUrl };
  };
  return { d, calls, opened, said, asked, script, stored, secrets, orphans, logs, gw, credentials, pick, draft, methods: () => calls.map((c) => c[0]) };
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

const writes = (methods: readonly string[]): string[] => methods.filter((m) => m !== "managed.endpoint.list");
const empty = { ...ENDPOINTS, endpoints: [] };

describe("creating a profile from a draft", () => {
  it("needs a key for a built-in provider and refuses before any call", async () => {
    const r = rig({ endpoints: empty });
    expect(await createProfile(r.d, r.draft("anthropic", "Work", "   "))).toBeUndefined();
    expect(writes(r.methods())).toEqual([]);
    expect(r.said[0]).toContain("needs an API key");
  });
  it("sends the profile without the key, then the key only in setCredential, then finds the models", async () => {
    const r = rig({ endpoints: empty });
    expect(await createProfile(r.d, r.draft("anthropic", "Work", SECRET))).toBe("anthropic");
    expect(writes(r.methods())).toEqual(["managed.endpoint.upsert", "managed.endpoint.setCredential", "managed.endpoint.discover"]);
    expect(r.calls.find((c) => c[0] === "managed.endpoint.upsert")![1]).toEqual({ create: true, templateId: "anthropic", endpoint: { id: "anthropic", label: "Work", family: "anthropic", baseUrl: "https://api.anthropic.com/v1", timeoutMs: 120_000, headers: [], accounts: [{ label: "main", maxConcurrent: 4 }], models: [] } });
    for (const [method, payload] of r.calls) if (JSON.stringify(payload).includes(SECRET)) expect(method).toBe("managed.endpoint.setCredential");
    expect(r.stored.get(keyOfAccount("anthropic", "main"))).toBe(SECRET);
    expect(r.said.join("\n")).toContain("Ready: 2 model(s) found.");
    expect(r.said.join("\n") + r.logs.join("\n") + JSON.stringify(r.d.state())).not.toContain(SECRET);
  });
  it("gives a second profile of a provider the next free id and name", async () => {
    const r = rig({ endpoints: empty });
    for (let i = 0; i < 2; i += 1) await createProfile(r.d, r.draft("deepseek", "", SECRET));
    expect(r.calls.filter((c) => c[0] === "managed.endpoint.upsert").map((c) => c[1]["endpoint"] as Json).map((e) => [e["id"], e["label"]])).toEqual([["deepseek", "DeepSeek"], ["deepseek-2", "DeepSeek 2"]]);
  });
  it("removes only the new profile when the key cannot be stored, keeping what was there", async () => {
    const r = rig();
    r.stored.set(keyOfAccount("openai", "main"), "sk-old");
    r.script.failStore = true;
    expect(await createProfile(r.d, r.draft("anthropic", "", SECRET))).toBeUndefined();
    expect(writes(r.methods())).toEqual(["managed.endpoint.upsert", "managed.endpoint.remove"]);
    expect(r.gw.endpoints.endpoints.map((e) => e["id"])).toEqual(["openai"]);
    expect([...r.stored]).toEqual([[keyOfAccount("openai", "main"), "sk-old"]]);
    expect(r.said.at(-1)).toContain("no profile was created");
  });
  it("keeps the profile when the provider rejects the key, and Edit key replaces it and syncs again", async () => {
    const r = rig({ endpoints: empty });
    r.script.discoverError = "auth";
    r.script.choices.push((items) => { expect(items.map((i) => i.label)).toEqual(["Edit key", "Retry"]); r.script.discoverError = undefined; return "editKey"; });
    r.script.inputs.push("sk-new");
    await createProfile(r.d, r.draft("openai", "", SECRET));
    expect(r.stored.get(keyOfAccount("openai", "main"))).toBe("sk-new");
    expect(r.calls.filter((c) => c[0] === "managed.endpoint.setCredential").map((c) => c[1]["secret"])).toEqual([SECRET, "sk-new"]);
    expect(r.said.at(-1)).toContain("Ready");
  });
  it("retries a network failure with the stored key, and stopping keeps the profile", async () => {
    const r = rig({ endpoints: empty });
    r.script.discoverError = "network";
    r.script.choices.push((items) => { expect(items[0]!.label).toBe("Retry"); return "retry"; });
    await createProfile(r.d, r.draft("openai", "", SECRET));
    expect(r.calls.filter((c) => c[0] === "managed.endpoint.discover")).toHaveLength(2);
    expect(r.gw.endpoints.endpoints).toHaveLength(1);
    expect(r.said.at(-1)).toMatch(/^warn: The key was delivered/);
  });
  it("saves a custom profile without a key as pending, and never as runnable", async () => {
    const r = rig({ endpoints: { ...empty, templates: [{ id: "lab", label: "Lab", family: "openai-chat", baseUrl: "https://lab.example/v1", builtIn: false, profiles: [] }] } });
    expect(await createProfile(r.d, r.draft("lab", "", ""))).toBe("lab");
    expect(writes(r.methods())).toEqual(["managed.endpoint.upsert"]);
    expect(r.stored.size).toBe(0);
    expect(r.gw.endpoints.endpoints[0]!["state"]).toBe("noKey");
    expect(r.said[0]).toContain("waits for a key");
  });
});

describe("saved providers", () => {
  it("saves a normalized address with no key, refuses a secret-bearing one and keeps built-ins closed", async () => {
    const r = rig();
    const saved = await saveTemplate(r.d, { id: "", label: "Lab gateway", family: "openai-chat", baseUrl: "https://lab.example/v1/" });
    expect(saved).toMatchObject({ id: "lab-gateway", baseUrl: "https://lab.example/v1" });
    expect(r.calls.at(-1)).toEqual(["managed.template.upsert", { create: true, template: { id: "lab-gateway", label: "Lab gateway", family: "openai-chat", baseUrl: "https://lab.example/v1" } }]);
    r.calls.length = 0;
    for (const baseUrl of ["https://u:p@lab.example/v1", "https://lab.example/v1?key=abc", "http://lab.example"]) expect(await saveTemplate(r.d, { id: "", label: "x", family: "openai-chat", baseUrl })).toBeUndefined();
    expect(await saveTemplate(r.d, { id: "openai", label: "x", family: "openai-chat", baseUrl: "https://a.test" })).toBeUndefined();
    expect(writes(r.methods())).toEqual([]);
    expect(r.stored.size).toBe(0);
  });
  it("asks before removing a provider and names the profiles that stay", async () => {
    const r = rig({ endpoints: { ...ENDPOINTS, templates: [{ id: "lab", label: "Lab", family: "openai-chat", baseUrl: "https://lab.example/v1", builtIn: false, profiles: ["openai"] }] } });
    r.script.confirm = false;
    expect(await removeTemplate(r.d, "lab")).toBe(false);
    expect(writes(r.methods())).toEqual([]);
    r.script.confirm = true;
    expect(await removeTemplate(r.d, "lab")).toBe(true);
    expect(r.asked.at(-1)!.detail).toContain("openai");
    expect(writes(r.methods())).toEqual(["managed.template.remove"]);
    expect(r.gw.endpoints.endpoints).toHaveLength(1);
  });
});

describe("removing a profile", () => {
  const keyed = () => {
    const r = rig();
    r.stored.set(keyOfAccount("openai", "main"), SECRET);
    r.stored.set(keyOfAccount("openai", "spare"), "sk-2");
    r.stored.set(keyOfHeader("openai", "X-Org"), "org");
    return r;
  };
  it("shows what it affects and removes nothing when declined", async () => {
    const r = keyed();
    r.script.confirm = false;
    expect(await removeProfile(r.d, "openai")).toBe(false);
    const detail = r.asked.at(-1)!.detail;
    for (const part of ["Accounts removed: 2", "local-7b", "other / m2 becomes the first choice", "gateway chooses", "OpenAI is kept"]) expect(detail).toContain(part);
    expect(detail).toMatch(/\[Remove endpoint\]$/);
    expect(writes(r.methods())).toEqual(["managed.endpoint.removePreview"]);
    expect(r.secrets()).toHaveLength(3);
  });
  it("removes the profile and every secret saved for it", async () => {
    const r = keyed();
    expect(await removeProfile(r.d, "openai")).toBe(true);
    expect(r.calls.filter((c) => c[0] === "managed.endpoint.remove")).toEqual([["managed.endpoint.remove", { id: "openai", expectedRoutingRevision: 1 }]]);
    expect(r.stored.size).toBe(0);
  });
  it("reports secrets it could not delete, keeps their names and deletes them on retry", async () => {
    const r = keyed();
    r.script.failDelete = true;
    expect(await removeProfile(r.d, "openai")).toBe(true);
    expect(r.said.join("\n")).toContain("could not be deleted");
    expect(r.orphans).toHaveLength(3);
    expect(r.credentials.orphans()).toHaveLength(3);
    r.script.failDelete = false;
    await retryCleanup(r.d);
    expect(r.orphans).toEqual([]);
    expect(r.stored.size).toBe(0);
    expect(r.said.at(-1)).toContain("leftover secrets are deleted");
  });
});

describe("what another window changed between the question and the write", () => {
  const openai = (r: ReturnType<typeof rig>) => r.gw.endpoints.endpoints.find((e) => e["id"] === "openai")!;
  const conflict = () => new ProtocolError("Conflict", "the definition changed since it was loaded");

  it("asks again, with the new effects, before removing a profile", async () => {
    const r = rig();
    r.stored.set(keyOfHeader("openai", "X-Org"), "org");
    r.script.onConfirm = () => {
      (openai(r)["accounts"] as Json[])[0]!["hasKey"] = false;
      r.script.onConfirm = () => { r.script.confirm = false; };
    };
    expect(await removeProfile(r.d, "openai")).toBe(false);
    expect(r.asked.filter((a) => a.kind === "confirm")).toHaveLength(2);
    expect(r.methods()).not.toContain("managed.endpoint.remove");
    expect(r.secrets()).toHaveLength(1);
  });
  it("asks again when the gateway refuses the removal because the routing moved", async () => {
    const r = rig();
    r.stored.set(keyOfHeader("openai", "X-Org"), "org");
    r.script.fail = (m) => {
      if (m !== "managed.endpoint.remove") return undefined;
      r.script.confirm = false;
      return conflict();
    };
    expect(await removeProfile(r.d, "openai")).toBe(false);
    expect(r.asked.filter((a) => a.kind === "confirm")).toHaveLength(2);
    expect(r.secrets()).toHaveLength(1);
  });
  it("asks again when a profile was made from the provider being removed", async () => {
    const r = rig({ endpoints: { ...ENDPOINTS, templates: [LAB] } });
    r.script.onConfirm = () => {
      r.gw.endpoints["templates"] = [{ ...LAB, profiles: ["new-one"] }];
      r.script.onConfirm = () => { r.script.confirm = false; };
    };
    expect(await removeTemplate(r.d, "lab")).toBe(false);
    expect(r.asked.at(-1)!.detail).toContain("new-one");
    expect(r.methods()).not.toContain("managed.template.remove");
  });
  it("does not move a profile that gained a key after the move was reviewed", async () => {
    const r = rig();
    const adapter = createProfileAdapter({ ...r.d, openGateway: async () => undefined });
    const target = { id: "openai" };
    const loaded = (await adapter.load(target)) as Loaded<ProfileFormDraft>;
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const holder = withResource(endpointKey("openai"), async () => {
      await gate;
      (openai(r)["accounts"] as Json[]).push({ label: "second", maxConcurrent: 1, hasKey: true, health: { state: "healthy", inFlight: 0 } });
      r.stored.set(keyOfAccount("openai", "second"), "sk-second");
    });
    const saving = adapter.submit({ target, draft: { ...loaded.draft, baseUrl: "https://moved.example/v1" }, loaded, confirmed: true, dialogs: { confirm: async () => true, input: async () => undefined, choose: async () => undefined, reveal: async () => undefined } });
    release();
    await holder;
    expect(await saving).toMatchObject({ type: "errors", banner: { tone: "warn" } });
    expect(r.methods()).not.toContain("managed.endpoint.upsert");
    expect(r.stored.get(keyOfAccount("openai", "second"))).toBe("sk-second");
  });
  it.each([
    ["an account", (r: ReturnType<typeof rig>) => removeAccount(r.d, "openai:main"), keyOfAccount("openai", "main")],
    ["a header", async (r: ReturnType<typeof rig>) => { r.script.choices.push(r.pick(t("ui.backends_flow.remove_a_header")), r.pick("x-org")); await manageHeaders(r.d, "openai"); }, keyOfHeader("openai", "x-org")],
  ] as const)("keeps the secret of %s when its removal is refused", async (_what, remove, key) => {
    const r = rig();
    (openai(r)["headers"] as Json[]).splice(0, Infinity, { name: "x-org", hasSecret: true });
    r.stored.set(key, SECRET);
    r.script.fail = (m) => (m === "managed.endpoint.upsert" ? conflict() : undefined);
    await remove(r);
    expect(r.stored.get(key)).toBe(SECRET);
    expect(r.methods().filter((m) => m.startsWith("managed.endpoint.clear"))).toEqual([]);
  });
  it.each([
    ["an account", (r: ReturnType<typeof rig>) => removeAccount(r.d, "openai:main"), keyOfAccount("openai", "main")],
    ["a header", async (r: ReturnType<typeof rig>) => { r.script.choices.push(r.pick(t("ui.backends_flow.remove_a_header")), r.pick("x-org")); await manageHeaders(r.d, "openai"); }, keyOfHeader("openai", "x-org")],
  ] as const)("erases the secret of %s when the removal was made but its answer was lost", async (_what, remove, key) => {
    const r = rig();
    (openai(r)["headers"] as Json[]).splice(0, Infinity, { name: "x-org", hasSecret: true });
    r.stored.set(key, SECRET);
    const gateway = r.d.gateway.bind(r.d);
    r.d.gateway = async (method, payload) => {
      const out = await gateway(method, payload);
      if (method === "managed.endpoint.upsert") throw new ProtocolError("DeadlineExceeded", "no answer");
      return out;
    };
    await remove(r);
    expect(r.stored.has(key)).toBe(false);
  });
  it("takes back a header whose value could not be saved", async () => {
    const r = rig();
    r.script.failSecret = true;
    r.script.choices.push(r.pick(t("ui.backends_flow.add_a_header")));
    r.script.inputs.push("x-team", SECRET);
    await manageHeaders(r.d, "openai");
    expect((openai(r)["headers"] as Json[]).map((h) => h["name"])).not.toContain("x-team");
    expect(r.stored.has(keyOfHeader("openai", "x-team"))).toBe(false);
    expect(r.said.at(-1)).toContain(t("ui.backends_flow.the_header_was_not_added"));
  });
  it("says a header stayed without a value when it cannot be taken back", async () => {
    const r = rig();
    r.script.failSecret = true;
    let writes = 0;
    r.script.fail = (m) => (m === "managed.endpoint.upsert" && ++writes > 1 ? conflict() : undefined);
    r.script.choices.push(r.pick(t("ui.backends_flow.add_a_header")));
    r.script.inputs.push("x-team", SECRET);
    await manageHeaders(r.d, "openai");
    expect((openai(r)["headers"] as Json[]).map((h) => h["name"])).toContain("x-team");
    expect(r.said.at(-1)).toContain(t("ui.backends_flow.the_header_was_added_without_a_value"));
  });
  it("never adopts another window's profile after a definite refusal", async () => {
    const r = rig({ endpoints: empty });
    r.script.fail = (m) => {
      if (m !== "managed.endpoint.upsert") return undefined;
      r.gw.endpoints.endpoints.push({ ...structuredClone(ENDPOINT), id: "openai", label: "OpenAI", family: "openai-responses", baseUrl: "https://api.openai.com/v1", accounts: [{ label: "main", maxConcurrent: 4, hasKey: false, health: { state: "healthy", inFlight: 0 } }] });
      return new ProtocolError("InvalidRequest", "a profile with this id already exists");
    };
    expect(await createProfile(r.d, r.draft("openai", "", SECRET))).toBeUndefined();
    expect(r.stored.size).toBe(0);
    expect(r.methods()).not.toContain("managed.endpoint.remove");
  });
  it("reports an unreadable list as such and not as a deleted endpoint", async () => {
    const r = rig();
    r.script.inputs.push(SECRET);
    r.script.onInput = () => { r.script.unread = true; };
    await askKey(r.d, "openai", "main");
    expect(r.said.join("\n")).toContain(t("ui.backends_flow.the_gateway_has_not_reported_the_model_endpoints"));
    expect(r.said.join("\n")).not.toContain(t("ui.backends_flow.that_endpoint_no_longer_exists"));
    expect(r.stored.size).toBe(0);
  });
});

describe("API keys live in secret storage and reach the gateway only through the credential calls", () => {
  it("stores, sends and names the outcome without the value", async () => {
    const r = rig();
    r.gw.endpoints.endpoints = [{ ...ENDPOINT, accounts: [{ ...HEALTHY, hasKey: false }] }];
    r.script.inputs.push(`  ${SECRET}  `);
    await setAccountKey(r.d, "openai:main");
    expect(r.stored.get(keyOfAccount("openai", "main"))).toBe(SECRET);
    expect(r.calls.filter((c) => c[0] === "managed.endpoint.setCredential")).toEqual([["managed.endpoint.setCredential", { endpoint: "openai", account: "main", family: ENDPOINT.family, baseUrl: ENDPOINT.baseUrl, secret: SECRET }]]);
    expect(r.said).toEqual(["info: Ready: 2 model(s) found."]);
    expect(r.calls.find((c) => c[0] === "managed.endpoint.discover")![1]).toEqual({ endpoint: "openai", account: "main" });
    expect(r.asked.find((a) => a.kind === "input")!.title).toBe("API key for main on openai");
  });
  it("reports a refused push, scrubs the value from the message and the log, remembers the problem and keeps the stored key", async () => {
    const r = rig();
    r.script.failSecret = true;
    r.script.inputs.push(SECRET);
    await setAccountKey(r.d, "openai:main");
    expect(r.said).toHaveLength(1);
    expect(r.said[0]).toMatch(/^warn: The key is saved, but the gateway did not accept it: The gateway could not use the API key of account main on endpoint openai/);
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
    expect(r.secrets()).toHaveLength(1);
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
  it("never sends a key to an address it was not typed for", async () => {
    const r = rig();
    r.gw.endpoints.endpoints = [{ ...ENDPOINT, accounts: [{ ...HEALTHY, hasKey: false }], headers: [] }];
    r.script.inputs.push(SECRET);
    await setAccountKey(r.d, "openai:main");
    r.gw.endpoints.endpoints = [{ ...ENDPOINT, baseUrl: "https://elsewhere.test/v1", accounts: [{ ...HEALTHY, hasKey: false }], headers: [] }];
    r.calls.length = 0;
    expect(await r.credentials.sync()).toBe(0);
    expect(r.methods()).not.toContain("managed.endpoint.setCredential");
    expect(r.credentials.issues()[0]!.why).toContain("address");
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
    // The definition is written first; the gateway drops its copy of the key with it, the editor erases its own after.
    expect(r.methods().filter((m) => m !== "managed.endpoint.list")).toEqual(["managed.endpoint.upsert"]);
    expect((r.calls.find((c) => c[0] === "managed.endpoint.upsert")![1]["endpoint"] as Json)["accounts"]).toEqual([{ label: "spare", maxConcurrent: 2 }]);
    expect(r.stored.size).toBe(0);
  });
  it("every destructive confirming button of this page is a danger button", () => {
    for (const key of ["ui.backends_flow.remove_account", "ui.backends_flow.remove_endpoint", "ui.backends_flow.remove_header", "ui.backends_flow.remove_key", "ui.backends_flow.remove_model", "ui.profile_flow.change_address_and_remove_keys", "ui.profile_flow.remove_provider"] as const) expect(isDangerButton(t(key)), key).toBe(true);
  });
});

describe("editing an endpoint", () => {
  it("adds a header and sends its value only through setHeader", async () => {
    const r = rig();
    r.script.choices.push(r.pick("Add a header"));
    r.script.inputs.push("X-Team", "team-secret");
    await manageHeaders(r.d, "openai");
    expect(r.calls.find((c) => c[0] === "managed.endpoint.setHeader")![1]).toEqual({ endpoint: "openai", name: "x-team", family: ENDPOINT.family, baseUrl: ENDPOINT.baseUrl, value: "team-secret" });
    for (const [method, payload] of r.calls) if (JSON.stringify(payload).includes("team-secret")) expect(method).toBe("managed.endpoint.setHeader");
    expect(r.stored.get(keyOfHeader("openai", "x-team"))).toBe("team-secret");
  });
  it("adds an account with its limit and a key", async () => {
    const r = rig();
    r.script.inputs.push("backup", "3", SECRET);
    await addAccount(r.d, "openai");
    expect(r.methods().filter((m) => m !== "managed.endpoint.list")).toEqual(["managed.endpoint.upsert", "managed.endpoint.setCredential", "managed.endpoint.discover"]);
    expect(((r.calls.find((c) => c[0] === "managed.endpoint.upsert")![1]["endpoint"] as Json)["accounts"] as Json[]).at(-1)).toEqual({ label: "backup", maxConcurrent: 3 });
  });
  it("adds no account when the key dialog is dismissed", async () => {
    const r = rig();
    r.script.inputs.push("backup", "3", undefined);
    await addAccount(r.d, "openai");
    expect(writes(r.methods())).toEqual([]);
    expect(r.stored.size).toBe(0);
  });
  it("takes the new account out again when its key cannot be stored", async () => {
    const r = rig();
    r.script.failStore = true;
    r.script.inputs.push("backup", "3", SECRET);
    await addAccount(r.d, "openai");
    expect((r.gw.endpoints.endpoints[0]!["accounts"] as Json[]).map((a) => a["label"])).toEqual(ENDPOINT.accounts.map((a) => a.label));
    expect(r.methods()).not.toContain("managed.endpoint.setCredential");
  });
  it("changes the limit of one account", async () => {
    const r = rig();
    r.script.inputs.push("7");
    await setAccountLimit(r.d, "openai:spare");
    const up = r.calls.find((c) => c[0] === "managed.endpoint.upsert")![1]["endpoint"] as Json;
    expect((up["accounts"] as Json[]).map((a) => a["maxConcurrent"])).toEqual([4, 7]);
  });
  it("opens the model editor for a new, an existing and no longer listed model", async () => {
    const r = rig();
    await addModel(r.d, "openai");
    await editModel(r.d, "openai:local-7b");
    await editModel(r.d, "openai:gone");
    expect(r.opened).toEqual([["model", { scope: "openai" }], ["model", { scope: "openai", id: "local-7b" }]]);
    expect(r.said).toEqual(["warn: That model no longer exists."]);
    expect(r.methods()).not.toContain("managed.endpoint.upsert");
  });
  it("removes a model only after the confirmation, keeping the ones the provider lists out of the write", async () => {
    const r = rig();
    r.script.confirm = false;
    await removeModel(r.d, "openai:local-7b");
    expect(r.methods()).not.toContain("managed.endpoint.upsert");
    r.script.confirm = true;
    await removeModel(r.d, "openai:local-7b");
    expect((r.calls.find((c) => c[0] === "managed.endpoint.upsert")![1]["endpoint"] as Json)["models"]).toEqual([]);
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

describe("a secret only reaches the destination it was typed for", () => {
  const unkeyed = { ...ENDPOINT, accounts: [{ ...HEALTHY, hasKey: false }], headers: [] };
  const elsewhere = { ...unkeyed, baseUrl: "https://elsewhere.test/v1" };
  const key = keyOfAccount("openai", "main");

  it("never leaves the old key bound to the new address when storing the new key fails half way", async () => {
    const r = rig();
    r.gw.endpoints.endpoints = [unkeyed];
    await r.credentials.storeKey("openai", "main", "sk-old", `${unkeyed.family} ${unkeyed.baseUrl}`);
    r.gw.endpoints.endpoints = [elsewhere];
    r.script.failStoreOf = (k) => !k.endsWith(".destination");
    r.script.inputs.push("sk-new");
    await setAccountKey(r.d, "openai:main");
    r.script.failStoreOf = undefined;
    r.calls.length = 0;
    expect(await r.credentials.sync()).toBe(0);
    expect(r.methods()).not.toContain("managed.endpoint.setCredential");
  });
  it("does not send the old key when Retry runs after the address changed", async () => {
    const r = rig();
    r.gw.endpoints.endpoints = [unkeyed];
    await r.credentials.storeKey("openai", "main", "sk-old", `${unkeyed.family} ${unkeyed.baseUrl}`);
    r.gw.endpoints.endpoints = [elsewhere];
    await expect(r.credentials.deliverKey("openai", "main")).rejects.toThrow("address of the profile changed");
    expect(r.calls.at(-1)![1]).toMatchObject({ baseUrl: unkeyed.baseUrl, family: unkeyed.family });
  });
  it("binds a typed key to the address the profile had when the key was asked for", async () => {
    const r = rig();
    r.gw.endpoints.endpoints = [unkeyed];
    r.script.onInput = () => { r.gw.endpoints.endpoints = [elsewhere]; };
    r.script.inputs.push(SECRET);
    await setAccountKey(r.d, "openai:main");
    expect(r.stored.get(`${key}.destination`)).toBe(`${unkeyed.family} ${unkeyed.baseUrl}`);
    expect(r.calls.filter((c) => c[0] === "managed.endpoint.setCredential").map((c) => c[1]["baseUrl"])).toEqual([unkeyed.baseUrl]);
  });
});

describe("a replaced key reaches the gateway that holds the older one", () => {
  const keyed = { ...ENDPOINT, accounts: [{ ...HEALTHY, hasKey: true }], headers: [] };

  it("sends a key replaced while detached on the next link, once", async () => {
    const r = rig({ attached: false });
    r.gw.endpoints.endpoints = [keyed];
    r.script.inputs.push("sk-replaced");
    await setAccountKey(r.d, "openai:main");
    r.script.attached = true;
    expect(await r.credentials.sync()).toBe(1);
    expect(r.calls.at(-1)![1]["secret"]).toBe("sk-replaced");
    expect(await r.credentials.sync()).toBe(0);
  });
  it("sends the key another window of the editor stored when the storage change is reported", async () => {
    const r = rig();
    r.gw.endpoints.endpoints = [keyed];
    r.stored.set(keyOfAccount("openai", "main"), "sk-from-other-window");
    r.stored.set(`${keyOfAccount("openai", "main")}.destination`, `${keyed.family} ${keyed.baseUrl}`);
    expect(await r.credentials.sync(false, `${keyOfAccount("openai", "main")}.destination`)).toBe(1);
    expect(r.calls.at(-1)![1]["secret"]).toBe("sk-from-other-window");
  });
});

describe("leftover secrets shared by the windows of one editor", () => {
  it("does not delete a key another window stored again, nor forget what another window recorded", async () => {
    const stored = new Map<string, string>();
    let names: readonly string[] = [];
    let failDelete = true;
    const window = () => new EndpointCredentials({
      secrets: { get: async (k) => stored.get(k), store: async (k, v) => { stored.set(k, v); }, delete: async (k) => { if (failDelete) throw new Error("locked"); stored.delete(k); } },
      gateway: async () => ({}), attached: () => false, changed: () => undefined, log: () => undefined,
      orphans: { load: () => names, save: async (keys) => { names = keys; } },
    });
    const a = window(), idle = window();
    await a.dropEndpoint({ id: "openai", accounts: [{ label: "main" }], headers: [] });
    const stale = window();
    await idle.dropEndpoint({ id: "other", accounts: [], headers: [] });
    expect(a.orphans()).toEqual([keyOfAccount("openai", "main")]);
    failDelete = false;
    await a.storeKey("openai", "main", SECRET, "openai-chat https://a.example/v1");
    await stale.retryCleanup();
    expect(stored.get(keyOfAccount("openai", "main"))).toBe(SECRET);
  });
});

describe("a discovery that fails after the key was delivered", () => {
  it("does not say the key was refused", async () => {
    const r = rig({ endpoints: empty });
    r.script.discoverThrows = true;
    await createProfile(r.d, r.draft("openai", "", SECRET));
    expect(r.said.at(-1)).toMatch(/^warn: The key was delivered/);
  });
});

/** Drives an editor the way its session does: load, then submit with the dialogs of the tab. */
function editor<D>(r: ReturnType<typeof rig>, adapter: EditorAdapter<D>, target: EditorTarget = {}) {
  const dialogs = { confirm: r.d.ui.confirm, input: r.d.ui.input, choose: r.d.ui.choose, reveal: async () => undefined };
  const load = async (): Promise<Loaded<D>> => (await adapter.load(target)) as Loaded<D>;
  const submit = async (patch: Partial<D>, confirmed = false): Promise<Outcome<D>> => {
    const loaded = await load();
    return adapter.submit({ target, draft: { ...loaded.draft, ...patch }, loaded, dialogs, confirmed });
  };
  return { load, submit };
}
const profileEditor = (r: ReturnType<typeof rig>, target: EditorTarget = {}) => editor<ProfileFormDraft>(r, createProfileAdapter({ ...r.d, openGateway: async () => undefined }), target);
const LAB = { id: "lab", label: "Lab", family: "openai-chat", baseUrl: "https://lab.example/v1", builtIn: false, profiles: [] as string[] };

describe("the profile editor", () => {
  it("writes nothing when the key dialog of a new profile is dismissed", async () => {
    const r = rig({ endpoints: empty });
    r.script.inputs.push(undefined);
    expect(await profileEditor(r).submit({ templateId: "anthropic" })).toEqual({ type: "cancelled" });
    expect(writes(r.methods())).toEqual([]);
    expect(r.stored.size).toBe(0);
  });
  it("creates a preset profile with the key asked last and naming the destination", async () => {
    const r = rig({ endpoints: empty });
    r.script.inputs.push(SECRET);
    expect(await profileEditor(r).submit({ templateId: "anthropic", name: "Work" })).toMatchObject({ type: "done", created: "anthropic", focus: { route: "backends", tab: "open:anthropic" } });
    expect(r.asked[0]!.detail).toContain("https://api.anthropic.com/v1");
    expect(r.methods()).toContain("managed.endpoint.discover");
  });
  it("returns to the backend whose card asked for the new profile", async () => {
    const r = rig({ endpoints: empty });
    r.script.inputs.push(SECRET);
    expect(await profileEditor(r, { backend: "model-api" }).submit({ templateId: "anthropic" })).toMatchObject({ type: "done", focus: { route: "backends", tab: "from:model-api:back" } });
  });
  it("creates a custom profile without a key and asks no gateway for models", async () => {
    const r = rig({ endpoints: { ...empty, templates: [LAB] } });
    r.script.choices.push(r.pick(t("editor.profile.create_without_key")));
    expect(await profileEditor(r, { scope: "lab" }).submit({})).toMatchObject({ type: "done", created: "lab" });
    expect(r.asked.filter((a) => a.kind === "input")).toEqual([]);
    expect(writes(r.methods())).toEqual(["managed.endpoint.upsert"]);
    expect(r.stored.size).toBe(0);
  });
  it("rolls the new profile back and reports it when its key cannot be stored", async () => {
    const r = rig({ endpoints: empty });
    r.script.failStore = true;
    r.script.inputs.push(SECRET);
    expect((await profileEditor(r).submit({ templateId: "openai" })).type).toBe("errors");
    expect(r.gw.endpoints.endpoints).toEqual([]);
  });
  it("creates nothing when the provider's address changed while the key was typed", async () => {
    const r = rig({ endpoints: { ...empty, templates: [LAB] } });
    r.script.onInput = () => { r.gw.endpoints["templates"] = [{ ...LAB, baseUrl: "https://moved.example/v1" }]; };
    r.script.choices.push(r.pick(t("editor.profile.create_with_key")));
    r.script.inputs.push(SECRET);
    expect((await profileEditor(r, { scope: "lab" }).submit({})).type).toBe("errors");
    expect(writes(r.methods())).toEqual([]);
    expect(r.stored.size).toBe(0);
  });
  it("refuses a draft that carries a key or credentials in an address", () => {
    const adapter = createProfileAdapter({ ...rig().d, openGateway: async () => undefined });
    const draft = { templateId: "openai", name: "", baseUrl: "", timeoutSeconds: "" };
    expect(adapter.decode(draft)).toEqual(draft);
    for (const bad of [{ ...draft, key: SECRET }, { ...draft, name: SECRET }, { ...draft, baseUrl: "https://me:pw@host.example/v1" }, { ...draft, baseUrl: "https://host.example/v1?api_key=abc" }]) expect(adapter.decode(bad)).toBeUndefined();
  });
  it("reviews a move, then removes the keys and asks for them again instead of forwarding them", async () => {
    const r = rig();
    r.stored.set(keyOfAccount("openai", "main"), SECRET);
    const e = profileEditor(r, { id: "openai" });
    const review = await e.submit({ baseUrl: "https://api.other.test/v1" });
    expect(review).toMatchObject({ type: "review", review: { rows: expect.arrayContaining([expect.objectContaining({ proposed: "https://api.other.test/v1", changed: true })]) } });
    expect(writes(r.methods())).toEqual([]);
    r.script.inputs.push(undefined, undefined);
    expect((await e.submit({ baseUrl: "https://api.other.test/v1" }, true)).type).toBe("done");
    expect(r.secrets()).toEqual([]);
    expect(r.methods()).not.toContain("managed.endpoint.setCredential");
    expect(r.asked.filter((a) => a.kind === "input").at(-1)!.title).toBe("API key for spare on openai");
    const up = r.calls.find((c) => c[0] === "managed.endpoint.upsert")![1]["endpoint"] as Json;
    expect(up["headers"]).toEqual([{ name: "X-Org" }]);
    expect(JSON.stringify(up)).not.toMatch(/hasSecret|hasKey|health/);
  });
  it("writes nothing and keeps the key when only the spelling of the address changed", async () => {
    const r = rig();
    r.stored.set(keyOfAccount("openai", "main"), SECRET);
    const url = new URL(ENDPOINT.baseUrl);
    expect((await profileEditor(r, { id: "openai" }).submit({ baseUrl: `HTTPS://${url.host.toUpperCase()}:443${url.pathname}/` })).type).toBe("done");
    expect(writes(r.methods())).toEqual([]);
    expect(r.stored.get(keyOfAccount("openai", "main"))).toBe(SECRET);
  });
  it("selects the gateway made from its draft", () => {
    const adapter = createProfileAdapter({ ...rig().d, openGateway: async () => undefined });
    expect(adapter.receive!({ templateId: "openai", name: "Mine", baseUrl: "", timeoutSeconds: "" }, "gateway", "lab")).toMatchObject({ templateId: "lab", name: "Mine" });
  });
});

describe("the gateway editor", () => {
  const gateway = (r: ReturnType<typeof rig>, target: EditorTarget = {}) => editor(r, createGatewayAdapter(r.d), target);

  it("saves a normalized gateway once and hands its id back", async () => {
    const r = rig({ endpoints: empty });
    expect(await gateway(r).submit({ label: "Lab", baseUrl: "https://LAB.example/v1/" })).toMatchObject({ type: "done", created: "lab" });
    expect(r.calls.find((c) => c[0] === "managed.template.upsert")![1]).toEqual({ create: true, template: { id: "lab", label: "Lab", family: "openai-chat", baseUrl: "https://lab.example/v1" } });
  });
  it("reviews a changed destination and names the profiles that keep the old one", async () => {
    const r = rig({ endpoints: { ...ENDPOINTS, templates: [{ ...LAB, profiles: ["openai"] }] } });
    const e = gateway(r, { id: "lab" });
    const review = await e.submit({ baseUrl: "https://moved.example/v1" });
    expect(review).toMatchObject({ type: "review", review: { warnings: [{ text: "openai" }] } });
    expect(writes(r.methods())).toEqual([]);
    expect((await e.submit({ baseUrl: "https://moved.example/v1" }, true)).type).toBe("done");
    expect(r.gw.endpoints.endpoints).toEqual(ENDPOINTS.endpoints);
  });
});
