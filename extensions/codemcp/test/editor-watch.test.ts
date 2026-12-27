// The real endpoint adapters follow the endpoint list: a draft of something deleted is dropped, so it cannot be written to a later
// object that takes the same id. A failed read's banner leaves only with a good read, and takes no other banner with it.
import { describe, expect, it, vi } from "vitest";
import { parseEndpoints } from "../src/ui/model-api.js";
import type { ModelApiFlowDeps } from "../src/ui/model-api-flow.js";
import { createModelAdapter } from "../src/ui/editors/kinds/model.js";
import { createProfileAdapter } from "../src/ui/editors/kinds/profile.js";
import type { EditorState, EditorTarget } from "../src/ui/editors/protocol.js";
import { ENDPOINT, ENDPOINTS } from "./support/model-api.js";
import { edit, rig as fakeRig, tab } from "./support/editors.js";
import { state } from "./support/ui-state.js";

type Json = Record<string, unknown>;

function rig() {
  let endpoints: Json[] = [structuredClone(ENDPOINT) as Json];
  const listeners = new Set<() => void>();
  const deps = {
    gateway: async () => ({}),
    refresh: async () => undefined,
    state: () => state({ endpoints: parseEndpoints({ ...ENDPOINTS, endpoints }) }),
    credentials: { saved: () => new Set<string>() },
    watch: (listener: () => void) => { listeners.add(listener); return { dispose: () => { listeners.delete(listener); } }; },
  } as unknown as ModelApiFlowDeps & { watch(listener: () => void): { dispose(): void } };
  const base = fakeRig();
  base.service.register(createModelAdapter(deps));
  base.service.register(createProfileAdapter({ ...deps, openGateway: async () => undefined }));
  const set = (next: Json[]): void => { endpoints = next; for (const l of [...listeners]) l(); };
  const open = async (kind: "model" | "profile", target: EditorTarget) => {
    await base.service.open(kind, target);
    const id = base.shown.at(-1)!;
    const t = tab();
    const session = base.service.attach(id, kind, t)!;
    await session.handle({ type: "editor.ready" });
    return { id, session, tab: t };
  };
  /** Types into one field and closes the tab: the draft is kept. */
  const keep = async (kind: "model" | "profile", target: EditorTarget, change: Json) => {
    const { id, session, tab: t } = await open(kind, target);
    const last: EditorState = t.last();
    await session.handle({ type: "editor.draft", seq: 1, rev: last.rev, draft: { ...(last.draft as Json), ...change } });
    base.service.detach(id, session);
    expect(base.service.drafts.has(id)).toBe(true);
    return id;
  };
  return { ...base, set, open, keep };
}

describe("endpoint editors follow the endpoint list", () => {
  it("drops kept drafts of a removed profile, its model and a model to add to it", async () => {
    const r = rig();
    const ids = [
      await r.keep("profile", { id: "openai" }, { name: "mine" }),
      await r.keep("model", { scope: "openai", id: (ENDPOINT.models as { id: string }[])[0]!.id }, { contextWindow: "32000" }),
      await r.keep("model", { scope: "openai" }, { id: "another" }),
    ];
    r.set([]);
    await vi.waitFor(() => expect(ids.filter((id) => r.service.drafts.has(id))).toEqual([]));
  });

  it("tells an open tab that its profile was removed, without waiting for a submit", async () => {
    const r = rig();
    const { id, tab: t } = await r.open("profile", { id: "openai" });
    r.set([]);
    await vi.waitFor(() => expect(t.last().status).toBe("gone"));
    expect(r.service.drafts.has(id)).toBe(false);
  });
});

describe("a failed read's banner", () => {
  it("does not take a later write error down with the next good read", async () => {
    const r = fakeRig();
    const { session, tab: t } = await r.open();
    await edit(session, 1, "mine");
    const load = r.adapter.load.bind(r.adapter);
    r.adapter.load = async () => { throw new Error("offline"); };
    await session.refresh();
    r.adapter.load = load;
    await edit(session, 2, "mine again");
    r.adapter.outcome = async () => ({ type: "errors", banner: { tone: "error", title: "outcome unknown" } });
    await session.submit(false);
    await session.refresh();
    expect(t.last().banner).toMatchObject({ title: "outcome unknown" });
  });
});
