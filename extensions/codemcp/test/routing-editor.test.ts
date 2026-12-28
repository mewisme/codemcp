import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { addRef, effortFlag, effortOptions, moveRef, refsToSave, removeRef, searchModels, setRefEffort, type EffortSupport, type RouteModel, type RouteRef } from "../src/ui/routing/draft.js";
import { saveRouting } from "../src/ui/routing/host.js";
import { createRoutingAdapter } from "../src/ui/editors/kinds/routing.js";
import { DraftStore, type DraftRecord } from "../src/ui/editors/drafts.js";
import { EditorSession } from "../src/ui/editors/session.js";
import type { EditorState } from "../src/ui/editors/protocol.js";
import type { DialogSurface } from "../src/ui/page-dialogs.js";

const levels: EffortSupport = { kind: "levels", levels: ["low", "high"] };
const model = (id: string, effort: EffortSupport, profile = "Work"): RouteModel => ({ endpoint: "work", model: id, profile, effort });
const MODELS = [model("a", levels), model("b", { kind: "unknown" }), model("c", { kind: "none" }, "Lab")];
const ref = (id: string, effort: string | null = null): RouteRef => ({ endpoint: "work", model: id, effort });
const ids = (refs: readonly { model: string }[]) => refs.map((r) => r.model);

describe("the routing draft", () => {
  it("keeps one entry per profile and model, and at most eight", () => {
    let refs: readonly RouteRef[] = [];
    for (const i of [0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) refs = addRef(refs, { endpoint: "work", model: `m${i}` }, 8);
    expect(ids(refs)).toEqual(["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
    expect(addRef([ref("a")], { endpoint: "lab", model: "a" }, 8)).toHaveLength(2);
    expect(refsToSave([ref("a"), ref("a")], MODELS, 8)).toBeUndefined();
    expect(refsToSave(refs.concat(ref("m8")), MODELS, 8)).toBeUndefined();
  });
  it("reorders and removes by position, ignoring a move past either end", () => {
    const start = [ref("a"), ref("b"), ref("c")];
    expect(ids(moveRef(start, 2, -1))).toEqual(["a", "c", "b"]);
    expect(moveRef(start, 0, -1)).toBe(start);
    expect(moveRef(start, 2, 1)).toBe(start);
    expect(ids(removeRef(start, 1))).toEqual(["a", "c"]);
    expect(ids(start)).toEqual(["a", "b", "c"]);
  });
  it("offers only verified levels and flags a saved value that does not fit", () => {
    expect(effortOptions(null, levels)).toEqual([null, "low", "high"]);
    expect(effortOptions(null, { kind: "unknown" })).toEqual([null]);
    expect(effortOptions(null, { kind: "none" })).toEqual([null]);
    expect(effortOptions("max", levels)).toEqual([null, "low", "high", "max"]);
    expect([effortFlag("max", levels), effortFlag("high", levels), effortFlag("high", { kind: "unknown" }), effortFlag("high", { kind: "none" })]).toEqual(["notOffered", undefined, "unverified", "unsupported"]);
  });
  it("saves no effort for a model that takes none, keeps an unverifiable one and refuses a level that is not offered", () => {
    expect(refsToSave([ref("c", "high"), ref("b", "high")], MODELS, 8)).toEqual([ref("c"), ref("b", "high")]);
    expect(refsToSave([ref("a", "max")], MODELS, 8)).toBeUndefined();
    expect(refsToSave(setRefEffort([ref("a", "max")], 0, null), MODELS, 8)).toEqual([ref("a")]);
  });
  it("finds models by name or profile", () => {
    expect(ids(searchModels(MODELS, "lab"))).toEqual(["c"]);
    expect(ids(searchModels(MODELS, " LAB  work "))).toEqual(["c"]);
    expect(searchModels(MODELS, "lab zzz")).toEqual([]);
    expect(searchModels(MODELS, "")).toHaveLength(3);
  });
});

const list = (revision: number) => ({
  enabled: true, scopeCeiling: ["read"], budget: {},
  endpoints: [{
    id: "work", label: "Work", family: "openai-chat", baseUrl: "https://example.test/v1", headers: [], accounts: [], timeoutMs: 1000,
    models: [{ id: "a", source: "manual", capabilities: {}, effort: { support: "levels", levels: ["low"], from: "provider" } }],
    storedModels: [{ id: "a", capabilities: {} }],
  }],
  policy: { workloads: { coding: [{ endpoint: "work", model: "a", effort: "low" }] }, defaultEffort: "low" },
  routing: { revision, maxRefs: 8, workloads: {}, defaultEffortIncompatible: [] },
});

function gateway(revision: number, set: () => Record<string, unknown> = () => ({})) {
  const writes: Record<string, unknown>[] = [];
  return {
    writes,
    call: (method: string, payload: Record<string, unknown>) => {
      if (method === "model.endpoint.list") return Promise.resolve(list(revision));
      writes.push(payload);
      return Promise.resolve().then(set);
    },
  };
}
const save = { workload: "light", revision: 4, refs: [ref("a")] } as const;

describe("saving the routing", () => {
  it("replaces one kind of work, keeps the others and the default effort, and names the revision", async () => {
    const g = gateway(4);
    expect((await saveRouting(g.call, { ...save, refs: [...save.refs] })).outcome).toBe("saved");
    expect(g.writes).toEqual([{ revision: 4, defaultEffort: "low", workloads: { light: [{ endpoint: "work", model: "a" }], coding: [{ endpoint: "work", model: "a", effort: "low" }], reasoning: [], multimodal: [] } }]);
  });
  it("writes nothing when the routing changed since it was loaded", async () => {
    const g = gateway(5);
    expect((await saveRouting(g.call, { ...save, refs: [...save.refs] })).outcome).toBe("conflict");
    expect(g.writes).toEqual([]);
  });
  it("reports the gateway's own conflict when the change lands between the read and the write", async () => {
    const g = gateway(4, () => { throw new ProtocolError("Conflict", "the routing changed since it was loaded"); });
    expect((await saveRouting(g.call, { ...save, refs: [...save.refs] })).outcome).toBe("conflict");
  });
  it("writes nothing for a profile that is gone or an effort the model does not offer", async () => {
    const g = gateway(4);
    for (const refs of [[{ endpoint: "gone", model: "a", effort: null }], [ref("a", "max")]]) expect((await saveRouting(g.call, { ...save, refs })).outcome).toBe("failed");
    expect(g.writes).toEqual([]);
  });
  it("keeps a saved model the profile no longer lists, but never adds one", async () => {
    const g = gateway(4);
    expect((await saveRouting(g.call, { workload: "light", revision: 4, refs: [ref("dropped")] })).outcome).toBe("failed");
    expect(g.writes).toEqual([]);
  });
});

/** A gateway holding a real policy: a set on the current revision replaces it and moves the revision on. */
function policy(initial: Record<string, { endpoint: string; model: string }[]>, listed = ["a", "b"]) {
  const state = { revision: 1, workloads: initial, writes: 0 };
  const call = (method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (method === "model.routing.set") {
      state.writes++;
      state.workloads = payload["workloads"] as typeof initial;
      state.revision++;
      return Promise.resolve({});
    }
    const base = list(state.revision);
    const endpoint = base.endpoints[0]!;
    return Promise.resolve({ ...base, endpoints: [{ ...endpoint, models: listed.map((id) => ({ ...endpoint.models[0]!, id })) }], policy: { workloads: state.workloads } });
  };
  return { state, call };
}

async function open(g: ReturnType<typeof policy>, workload: string) {
  const states: EditorState[] = [];
  const record: DraftRecord = { id: workload, kind: "routing", target: { id: workload, scope: workload }, identity: `routing|${workload}`, title: "", seq: 0, pending: false };
  // Every answer comes well after its comparison appeared.
  let time = 0;
  const session = new EditorSession(createRoutingAdapter({ gateway: g.call }), record, { drafts: new DraftStore(), locks: new Set(), post: (s) => states.push(s), dialogs: { confirm: async () => true } as unknown as DialogSurface, close: () => undefined, done: () => undefined, log: () => undefined, now: () => (time += 1_000) });
  await session.start();
  let seq = 0;
  return {
    session,
    state: () => states.at(-1)!,
    edit: (...models: string[]) => session.handle({ type: "editor.draft", seq: ++seq, rev: states.at(-1)!.rev, draft: { refs: models.map((m) => ref(m)) } }),
  };
}
const models = (refs: { model: string }[] | undefined) => (refs ?? []).map((r) => r.model);

describe("the routing editor tab", () => {
  it("treats a save of another kind of work as a conflict and, keeping mine, leaves that work as it is now", async () => {
    const g = policy({ coding: [ref("a")], light: [ref("a")] });
    const coding = await open(g, "coding");
    const light = await open(g, "light");
    await coding.edit("a", "b");
    await light.edit("b");
    await light.session.submit(false);
    expect(g.state.writes).toBe(1);

    await coding.session.submit(false);
    expect(coding.state().status).toBe("conflict");
    expect(g.state.writes).toBe(1);

    await coding.session.handle({ type: "editor.resolve", how: "rebase" });
    await coding.session.submit(false);
    expect(models(g.state.workloads["coding"])).toEqual(["a", "b"]);
    expect(models(g.state.workloads["light"])).toEqual(["b"]);
  });
  it("takes the current list instead of the draft, and then has nothing to save", async () => {
    const g = policy({ coding: [ref("a")] });
    const coding = await open(g, "coding");
    await coding.edit("b");
    g.state.workloads = { coding: [ref("a"), ref("b")] };
    g.state.revision++;
    await coding.session.submit(false);
    expect(coding.state().conflict?.rows[0]).toMatchObject({ changed: true });
    await coding.session.handle({ type: "editor.resolve", how: "reload" });
    expect(coding.state().draft).toEqual({ refs: [ref("a"), ref("b")] });
    expect(coding.state().primary.disabled).toBe(true);
    expect(g.state.writes).toBe(0);
  });
  it("shows a saved model that is gone and lets it stay, but refuses to bring one back after it was taken out", async () => {
    const g = policy({ coding: [ref("gone")] });
    const coding = await open(g, "coding");
    expect(coding.state().draft).toEqual({ refs: [ref("gone")] });
    await coding.edit("gone", "a");
    expect(coding.state().primary.disabled).toBe(false);

    g.state.workloads = { coding: [ref("a")] };
    g.state.revision++;
    await coding.session.submit(false);
    await coding.session.handle({ type: "editor.resolve", how: "rebase" });
    expect(coding.state().errors["refs"]).toBeDefined();
    await coding.session.submit(false);
    expect(g.state.writes).toBe(0);
  });
  it("refuses any draft that is not exactly a list of model references", () => {
    const adapter = createRoutingAdapter({ gateway: policy({}).call });
    expect(adapter.decode({ refs: [ref("a")] })).toEqual({ refs: [ref("a")] });
    for (const bad of [{ refs: [ref("a")], apiKey: "x" }, { refs: Array(9).fill(ref("a")) }, { refs: [{ ...ref("a"), key: "x" }] }, { refs: [{ endpoint: "work", model: "a" }] }, { refs: "a" }]) expect(adapter.decode(bad)).toBeUndefined();
  });
});
