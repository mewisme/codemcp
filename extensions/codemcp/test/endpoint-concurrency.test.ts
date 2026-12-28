import { describe, expect, it } from "vitest";
import { parseEndpoints } from "../src/ui/model-api.js";
import { addAccount, removeAccount, type ModelApiFlowDeps } from "../src/ui/model-api-flow.js";
import type { EditorAdapter } from "../src/ui/editors/adapter.js";
import { DraftStore, type DraftRecord } from "../src/ui/editors/drafts.js";
import { createGatewayAdapter } from "../src/ui/editors/kinds/gateway.js";
import { createModelAdapter } from "../src/ui/editors/kinds/model.js";
import { createProfileAdapter } from "../src/ui/editors/kinds/profile.js";
import type { EditorState, EditorTarget } from "../src/ui/editors/protocol.js";
import { EditorSession } from "../src/ui/editors/session.js";
import { endpointGateway, type Json } from "./support/endpoint-gateway.js";
import { ENDPOINT, ENDPOINTS } from "./support/model-api.js";
import { state } from "./support/ui-state.js";

const PLAIN = { id: "plain", source: "manual", capabilities: {}, effort: { support: "unknown", levels: [], from: null } };
const TEMPLATE = { id: "own", label: "Own", family: "openai-chat", baseUrl: "https://own.example/v1", builtIn: false, profiles: [] };

function world() {
  const gw = endpointGateway({ endpoints: [{ ...ENDPOINT, label: "OpenAI", models: [PLAIN], storedModels: [{ id: "plain", capabilities: {} }] }], templates: [TEMPLATE] }, ENDPOINTS);
  let endpoints = parseEndpoints(gw.list());
  const warnings: string[] = [];
  const answers: { fields?: string[]; inputs: (string | undefined)[] } = { inputs: [] };
  const deps: ModelApiFlowDeps = {
    gateway: gw.gateway,
    refresh: async () => { endpoints = parseEndpoints(await gw.gateway("model.endpoint.list", {})); },
    state: () => state({ endpoints }),
    ui: {
      choose: async () => undefined,
      confirm: async () => true,
      input: async () => answers.inputs.shift(),
      fields: async () => answers.fields,
      info: () => undefined,
      warn: (m) => { warnings.push(m); },
      progress: (_t, work) => work(),
    },
    credentials: {
      storeKey: async () => undefined, deliverKey: async () => "detached", setHeaderValue: async () => "delivered", removeKey: async () => undefined,
      dropEndpoint: async () => 0, retryCleanup: async () => 0,
    },
    openEditor: async () => undefined,
  };
  const drafts = new DraftStore(() => 0);
  const stored = () => gw.endpoints.get("openai")!;
  const persisted = () => ({
    label: stored()?.["label"],
    context: (stored()?.["models"] as Json[] | undefined)?.find((m) => m["id"] === "plain")?.["contextWindow"],
    accounts: (stored()?.["accounts"] as Json[] | undefined)?.map((a) => a["label"]),
  });
  let n = 0;
  async function open<D>(adapter: EditorAdapter<D>, target: EditorTarget, locks = new Set<string>()) {
    const posted: EditorState[] = [];
    const record: DraftRecord = { id: `d${++n}`, kind: adapter.kind, target, identity: `${adapter.kind}|${adapter.identity(target)}`, title: "", seq: 0, pending: false };
    drafts.add(record);
    let time = 0;
    const session = new EditorSession<D>(adapter, record, {
      drafts, locks, post: (s) => posted.push(s), close: () => undefined, done: () => undefined, log: () => undefined,
      dialogs: { confirm: async () => true, input: async () => undefined, choose: async () => undefined, reveal: async () => undefined },
      now: () => (time += 1_000),
    });
    await session.start();
    let seq = 0;
    const now = () => posted.at(-1)!;
    const type = (patch: Partial<D>) => session.handle({ type: "editor.draft", seq: ++seq, rev: now().rev, draft: { ...(record.draft as D), ...patch } });
    return { session, record, type, now, submit: () => session.submit(false) };
  }
  const locks = new Set<string>();
  const profile = async (shared = locks) => {
    const e = await open(createProfileAdapter({ ...deps, openGateway: async () => undefined }), { id: "openai" }, shared);
    await e.type({ name: "Changed" });
    return e;
  };
  const model = async (shared = locks) => {
    const e = await open(createModelAdapter(deps), { scope: "openai", id: "plain" }, shared);
    await e.type({ contextWindow: "64000" });
    return e;
  };
  return { gw, deps, warnings, answers, persisted, open, profile, model };
}

const BOTH = { label: "Changed", context: 64_000 };

describe("two editors of one endpoint", () => {
  it.each(["profile first", "model first"])("keeps both changes: %s", async (order) => {
    const w = world();
    const [a, b] = [await w.profile(), await w.model()];
    const saves = order === "profile first" ? [a, b] : [b, a];
    for (const e of saves) await e.submit();
    expect(w.persisted()).toMatchObject(BOTH);
  });

  it("saving both at once refuses one with its draft intact, and saving it again keeps both changes", async () => {
    const w = world();
    const [a, b] = [await w.profile(), await w.model()];
    await Promise.all([a.submit(), b.submit()]);
    expect(w.persisted()).toMatchObject({ label: "Changed" });
    expect(b.record.pending).toBe(true);
    expect(b.record.draft).toMatchObject({ contextWindow: "64000" });
    await b.submit();
    expect(w.persisted()).toMatchObject(BOTH);
  });

  it.each(["profile first", "model first"])("keeps both changes when nothing but the writers' own turns orders them: %s", async (order) => {
    const w = world();
    const [a, b] = [await w.profile(new Set()), await w.model(new Set())];
    await Promise.all((order === "profile first" ? [a, b] : [b, a]).map((e) => e.submit()));
    expect(w.persisted()).toMatchObject(BOTH);
  });

  it("keeps an account added while a model is saved", async () => {
    const w = world();
    const b = await w.model();
    w.answers.fields = ["second", "2"];
    w.answers.inputs = ["sk-second"];
    await Promise.all([addAccount(w.deps, "openai"), b.submit()]);
    expect(w.persisted()).toMatchObject({ context: 64_000, accounts: ["main", "spare", "second"] });
    await Promise.all([removeAccount(w.deps, "openai:second"), (await w.profile()).submit()]);
    expect(w.persisted()).toMatchObject({ ...BOTH, accounts: ["main", "spare"] });
  });

  it("does not write over a change another window made just before the write", async () => {
    const w = world();
    const b = await w.model();
    w.gw.hooks.push(() => { (w.gw.endpoints.get("openai")!)["label"] = "Elsewhere"; });
    await b.submit();
    expect(w.persisted()).toMatchObject({ label: "Elsewhere", context: undefined });
    expect(b.now().banner?.tone).toBe("warn");
    expect(b.record.pending).toBe(true);
    await b.submit();
    expect(w.persisted()).toMatchObject({ label: "Elsewhere", context: 64_000 });
  });

  it("shows the comparison when another window changed the same field", async () => {
    const w = world();
    const a = await w.profile();
    w.gw.endpoints.get("openai")!["label"] = "Elsewhere";
    await a.submit();
    expect(a.now().status).toBe("conflict");
    expect(w.persisted().label).toBe("Elsewhere");
    expect((a.record.draft as { name: string }).name).toBe("Changed");
  });

  it.each(["before the save", "just before the write"])("never makes a removed endpoint again: %s", async (when) => {
    const w = world();
    const editors = [await w.profile(new Set()), await w.model(new Set())];
    if (when === "before the save") w.gw.endpoints.delete("openai");
    else w.gw.hooks.push(() => { w.gw.endpoints.delete("openai"); });
    for (const e of editors) await e.submit();
    expect(w.gw.endpoints.has("openai")).toBe(false);
  });
});

describe("a definition removed and made again with the same id and fields", () => {
  it.each(["profile", "model", "new model", "gateway"])("is not written over by the %s draft of the old one", async (kind) => {
    const w = world();
    const e = kind === "profile" ? await w.profile()
      : kind === "model" ? await w.model()
      : kind === "new model" ? await w.open(createModelAdapter(w.deps), { scope: "openai" })
      : await w.open(createGatewayAdapter(w.deps), { id: "own" });
    if (kind === "new model") await e.type({ id: "added" } as never);
    if (kind === "gateway") await e.type({ label: "Mine" } as never);
    const stored = kind === "gateway" ? w.gw.templates.get("own")! : w.gw.endpoints.get("openai")!;
    stored["creationId"] = "made again";
    await e.submit();
    expect(e.now().status).toBe("conflict");
    expect(w.gw.calls).toEqual([]);
  });
});

describe("a saved gateway changed elsewhere", () => {
  it("voids a confirmed move when another profile was made from it meanwhile", async () => {
    const w = world();
    const e = await w.open(createGatewayAdapter(w.deps), { id: "own" });
    await e.type({ baseUrl: "https://moved.example/v1" });
    await e.submit();
    const first = e.now().review!;
    w.gw.templates.get("own")!["profiles"] = ["lab"];
    await e.session.handle({ type: "editor.confirm", token: first.token });
    expect(e.now().status).toBe("review");
    expect(e.now().review!.token).not.toBe(first.token);
    expect(w.gw.templates.get("own")!["baseUrl"]).toBe("https://own.example/v1");
  });

  it("voids a confirmed profile move when a header gained a value meanwhile", async () => {
    const w = world();
    const e = await w.profile();
    await e.type({ baseUrl: "https://moved.example/v1" });
    await e.submit();
    const first = e.now().review!;
    w.gw.endpoints.get("openai")!["headers"] = [{ name: "x-team", hasSecret: true }];
    await e.session.handle({ type: "editor.confirm", token: first.token });
    expect(e.now().review?.token).not.toBe(first.token);
    expect(w.gw.endpoints.get("openai")!["baseUrl"]).toBe(ENDPOINT.baseUrl);
  });

  it.each(["changed", "removed"])("is not written over or made again when %s just before the write", async (what) => {
    const w = world();
    const e = await w.open(createGatewayAdapter(w.deps), { id: "own" });
    await e.type({ label: "Mine" });
    w.gw.hooks.push(() => { if (what === "removed") w.gw.templates.delete("own"); else w.gw.templates.get("own")!["baseUrl"] = "https://other.example/v1"; });
    await e.submit();
    expect(w.gw.templates.get("own")?.["label"]).toBe(what === "removed" ? undefined : "Own");
    expect(e.record.pending).toBe(true);
  });
});
