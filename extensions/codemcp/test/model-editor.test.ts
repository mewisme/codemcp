import { describe, expect, it } from "vitest";
import { t } from "../src/i18n.js";
import { parseEndpoints } from "../src/ui/model-api.js";
import { createModelAdapter, type ModelDraft } from "../src/ui/editors/kinds/model.js";
import type { EditorTarget } from "../src/ui/editors/protocol.js";
import type { Loaded } from "../src/ui/editors/adapter.js";
import { ENDPOINT, ENDPOINTS } from "./support/model-api.js";
import { state } from "./support/ui-state.js";

type Json = Record<string, unknown>;

/** The profile with: a provider-listed model, a hand-added one that states nothing, and one stated to take no effort. */
const MODELS = [
  { id: "gpt-x", source: "discovered", contextWindow: 200_000, capabilities: { tools: true }, effort: { support: "levels", levels: ["low", "high"], from: "provider" } },
  { id: "plain", source: "manual", capabilities: {}, effort: { support: "unknown", levels: [], from: null } },
  { id: "fixed", source: "manual", capabilities: { tools: false, images: false }, effort: { support: "unsupported", levels: [], from: "override" } },
  { id: "partly", source: "override", contextWindow: 200_000, maxOutput: 8000, capabilities: { tools: true, images: true }, effort: { support: "levels", levels: ["low", "high"], from: "provider" } },
];
/** What is stored of them: of `partly` only the largest answer is the owner's. */
const STORED = [
  { id: "plain", capabilities: {} },
  { id: "fixed", capabilities: { tools: false, images: false, effortLevels: [] } },
  { id: "partly", maxOutput: 8000, capabilities: {} },
];
const PROFILE = { ...ENDPOINT, storedModels: STORED };

function rig() {
  const writes: Json[] = [];
  let endpoints: Json[] = [{ ...PROFILE, models: structuredClone(MODELS) }];
  const adapter = createModelAdapter({
    gateway: async (_method, payload) => { writes.push(payload["endpoint"] as Json); return {}; },
    refresh: async () => undefined,
    state: () => state({ endpoints: parseEndpoints({ ...ENDPOINTS, endpoints }) }),
  });
  const load = async (target: EditorTarget): Promise<Loaded<ModelDraft>> => {
    const r = await adapter.load(target);
    if ("gone" in r) throw new Error(r.gone);
    return r;
  };
  const submit = async (target: EditorTarget, change: Partial<ModelDraft>) => {
    const loaded = await load(target);
    const draft = { ...loaded.draft, ...change };
    return adapter.submit({ target, draft, loaded, confirmed: false, dialogs: {} as never });
  };
  const written = (id: string): Json | undefined => (writes.at(-1)!["models"] as Json[]).find((m) => m["id"] === id);
  return { adapter, load, submit, written, writes, set: (next: Json[]) => { endpoints = next; } };
}

describe("model editor", () => {
  it("keeps unknown and unsupported apart through load and save", async () => {
    const r = rig();
    const unknown = { scope: "openai", id: "plain" };
    const refused = { scope: "openai", id: "fixed" };
    expect((await r.load(unknown)).draft).toMatchObject({ tools: "unknown", images: "unknown", effort: "auto" });
    expect((await r.load(refused)).draft).toMatchObject({ tools: "no", images: "no", thinking: "unknown", effort: "none" });
    await r.submit(unknown, { contextWindow: "32000" });
    expect(r.written("plain")).toEqual({ id: "plain", contextWindow: 32_000, capabilities: {} });
    await r.submit(refused, {});
    expect(r.written("fixed")).toEqual({ id: "fixed", capabilities: { tools: false, images: false, effortLevels: [] } });
  });

  it("states only what changed about a model the provider lists, so the rest keeps following the provider", async () => {
    const r = rig();
    const target = { scope: "openai", id: "gpt-x" };
    expect((await r.load(target)).draft).toMatchObject({ effort: "auto", levels: "" });
    await r.submit(target, { images: "no", effort: "levels", levels: "low, low, max" });
    expect(r.written("gpt-x")).toEqual({ id: "gpt-x", capabilities: { images: false, effortLevels: ["low", "max"] } });
  });

  it("never renames an existing model", async () => {
    const r = rig();
    await r.submit({ scope: "openai", id: "plain" }, { id: "renamed", tools: "yes" });
    expect((r.writes.at(-1)!["models"] as Json[]).map((m) => m["id"])).toEqual(["plain", "fixed", "partly"]);
  });

  it("keeps following the provider in what was not changed about a model with an earlier change", async () => {
    const r = rig();
    const target = { scope: "openai", id: "partly" };
    await r.submit(target, { images: "no" });
    expect(r.written("partly")).toEqual({ id: "partly", maxOutput: 8000, capabilities: { images: false } });
    await r.submit(target, { maxOutput: "" });
    expect(r.written("partly")).toEqual({ id: "partly", capabilities: {} });
    await r.submit({ scope: "openai", id: "plain" }, { tools: "yes" });
    expect(r.writes.at(-1)!["models"]).toEqual([{ id: "plain", capabilities: { tools: true } }, STORED[1], STORED[2]]);
  });

  it("refuses to add a model that is already listed", async () => {
    const r = rig();
    expect(await r.submit({ scope: "openai" }, { id: "gpt-x" })).toMatchObject({ type: "errors" });
    expect(r.writes).toEqual([]);
  });

  it("is gone when the model or the profile was deleted, and writes nothing", async () => {
    const r = rig();
    const target = { scope: "openai", id: "plain" };
    const loaded = await r.load(target);
    const listed = ENDPOINT.accounts.map((a) => ({ ...a, discovery: { state: "fresh" } }));
    r.set([{ ...ENDPOINT, accounts: listed, models: [] }]);
    expect(await r.adapter.load(target)).toHaveProperty("gone");
    expect(await r.adapter.submit({ target, draft: loaded.draft, loaded, confirmed: false, dialogs: {} as never })).toMatchObject({ type: "errors" });
    r.set([]);
    expect(await r.adapter.load(target)).toHaveProperty("gone");
    expect(await r.adapter.load({ scope: "openai" })).toHaveProperty("gone");
    expect(r.writes).toEqual([]);
  });

  it("does not call a model deleted while the provider's list is not current, and finds it again", async () => {
    const r = rig();
    const target = { scope: "openai", id: "gpt-x" };
    r.set([{ ...ENDPOINT, models: [] }]);
    await expect(r.adapter.load(target)).rejects.toThrow(t("ui.model_editor.that_model_is_not_listed_right_now"));
    r.set([{ ...PROFILE, models: structuredClone(MODELS) }]);
    expect(await r.adapter.load(target)).toHaveProperty("draft");
  });

  it("refuses a draft with extra keys or something that looks like a key", async () => {
    const r = rig();
    const { draft } = await r.load({ scope: "openai" });
    expect(r.adapter.decode(draft)).toEqual(draft);
    expect(r.adapter.decode({ ...draft, key: "x" })).toBeUndefined();
    expect(r.adapter.decode({ ...draft, tools: true })).toBeUndefined();
    expect(r.adapter.decode({ ...draft, id: "sk-LIVE-0123456789abcdef" })).toBeUndefined();
  });
});
