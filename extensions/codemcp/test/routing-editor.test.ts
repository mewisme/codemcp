import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { addRef, dropDraft, editDraft, effortFlag, effortOptions, moveRef, refsToSave, removeRef, searchModels, setRefEffort, shownRefs, type EffortSupport, type RouteModel, type RouteRef } from "../src/ui/routing/draft.js";
import { saveRouting } from "../src/ui/routing/host.js";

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
  it("cancel shows the saved list again and leaves the other kinds of work as edited", () => {
    const saved = [ref("a")];
    let drafts = editDraft({}, "coding", saved, addRef(saved, { endpoint: "work", model: "b" }, 8));
    drafts = editDraft(drafts, "light", [], [ref("c")]);
    drafts = editDraft(drafts, "coding", saved, moveRef(shownRefs(drafts, "coding", saved), 1, -1));
    expect(ids(shownRefs(drafts, "coding", saved))).toEqual(["b", "a"]);
    expect(drafts["coding"]?.base).toEqual(saved);
    drafts = dropDraft(drafts, "coding");
    expect(shownRefs(drafts, "coding", saved)).toBe(saved);
    expect(ids(shownRefs(drafts, "light", []))).toEqual(["c"]);
  });
  it("has nothing unsaved once an edit is undone by hand", () => {
    const saved = [ref("a")];
    expect(editDraft(editDraft({}, "coding", saved, []), "coding", saved, [ref("a")])).toEqual({});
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
  }],
  policy: { workloads: { coding: [{ endpoint: "work", model: "a", effort: "low" }] }, defaultEffort: "low" },
  routing: { revision, maxRefs: 8, workloads: {}, defaultEffortIncompatible: [] },
});

function gateway(revision: number, set: () => Record<string, unknown> = () => ({})) {
  const writes: Record<string, unknown>[] = [];
  return {
    writes,
    call: (method: string, payload: Record<string, unknown>) => {
      if (method === "managed.endpoint.list") return Promise.resolve(list(revision));
      writes.push(payload);
      return Promise.resolve().then(set);
    },
  };
}
const save = { type: "routing.save", workload: "light", revision: 4, refs: [ref("a")] } as const;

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
  it("accepts only the exact save message from the page", () => {
    expect(decodeWebviewMessage({ ...save })).toEqual(save);
    for (const bad of [{ ...save, revision: -1 }, { ...save, workload: "other" }, { ...save, extra: 1 }, { ...save, refs: Array(9).fill(ref("a")) }, { ...save, refs: [{ endpoint: "work", model: "a" }] }]) expect(decodeWebviewMessage(bad)).toBeUndefined();
  });
});
