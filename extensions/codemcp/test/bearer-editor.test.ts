import { describe, expect, it, vi } from "vitest";
import { createBearerAdapter, type BearerDraft } from "../src/ui/editors/kinds/bearer.js";
import { DraftStore, type DraftRecord } from "../src/ui/editors/drafts.js";
import { EditorSession } from "../src/ui/editors/session.js";
import type { EditorState, EditorTarget } from "../src/ui/editors/protocol.js";
import type { DialogSurface } from "../src/ui/page-dialogs.js";

const NOW = 1_900_000_000_000;
const DAY = 86_400_000;
const ID = "tkn_00000000000a7d2a";
const NEW_ID = "tkn_000000000000beef";
const SECRET = `cmcp_0123456789abcdef_${"f".repeat(64)}`;

const token = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: ID, name: "VS Code local", masked: "cmcp_00000000000a7d2a_••••", scopes: ["read"], connections: ["local"],
  createdAtUnixMs: NOW - DAY, expiresAtUnixMs: NOW + 14 * DAY, revokedAtUnixMs: null, lastUsedAtUnixMs: null, status: "active",
  effective: { local: ["read"], remote: [], named: [] }, ...over,
});

async function open(target: EditorTarget, o: { tokens?: unknown[]; fail?: (tokens: unknown[]) => void } = {}) {
  const tokens = o.tokens ?? [token()];
  const writes: [string, Record<string, unknown>][] = [];
  const revealed: string[] = [];
  const posted: EditorState[] = [];
  const rules: { named: string[]; denied: string[]; ask: string[] } = { named: ["read"], denied: [], ask: [] };
  const adapter = createBearerAdapter({
    gateway: async (method, payload) => {
      if (method === "tokens.list") return {
        tokens, nowUnixMs: NOW, scopes: ["read", "write", "execute", "network", "control"],
        limits: { local: ["read", "write", "execute", "network", "control"], remote: ["read"], named: rules.named },
        workspace: { active: true, mode: "ask", denied: rules.denied, ask: rules.ask }, localHttp: { enabled: true, auth: "bearer" },
        legacy: { accepted: true, lastUsedAtUnixMs: null }, storageError: null,
      };
      writes.push([method, payload]);
      o.fail?.(tokens);
      return method === "tokens.create" ? { token: token({ id: NEW_ID, name: payload["name"] }), secret: SECRET } : {};
    },
    refresh: async () => undefined,
    now: () => NOW,
  });
  const drafts = new DraftStore(() => NOW);
  const record: DraftRecord = { id: "d1", kind: "bearer", target: { ...target }, identity: `bearer|${adapter.identity(target)}`, title: "", seq: 0, pending: false };
  drafts.add(record);
  const close = vi.fn();
  const dialogs: DialogSurface = { confirm: async () => true, input: async () => undefined, choose: async () => undefined, reveal: async (_t, _n, copies) => { revealed.push(...copies.map((c) => c.text)); } };
  // Every answer comes well after its review appeared.
  let time = 0;
  const session = new EditorSession(adapter, record, { drafts, locks: new Set(), post: (s) => posted.push(s), dialogs, close, done: () => undefined, log: () => undefined, now: () => (time += 1_000) });
  await session.start();
  let seq = 0;
  const type = (patch: Partial<BearerDraft>) => session.handle({ type: "editor.draft", seq: ++seq, rev: posted.at(-1)!.rev, draft: { ...(record.draft as BearerDraft), ...patch } });
  const state = () => posted.at(-1)!;
  const confirm = () => session.handle({ type: "editor.confirm", token: state().review!.token });
  return { session, adapter, record, rules, tokens, writes, revealed, posted, close, type, state, confirm };
}

describe("creating a bearer token", () => {
  it("reviews first, creates once, reveals once and keeps the secret out of every state", async () => {
    const e = await open({});
    await e.type({ name: "CI review" });
    await e.session.submit(false);
    expect(e.state().status).toBe("review");
    expect(e.writes).toEqual([]);
    await Promise.all([e.confirm(), e.confirm()]);
    expect(e.writes).toEqual([["tokens.create", { name: "CI review", scopes: ["read"], connections: ["local"], expiry: { preset: "24h" } }]]);
    expect(e.revealed).toEqual([SECRET]);
    expect(e.close).toHaveBeenCalledOnce();
    expect(JSON.stringify([e.posted, e.record])).not.toContain("f".repeat(64));
  });

  it("cannot be submitted when the connection leaves no right", async () => {
    const e = await open({});
    await e.type({ name: "CI", scopes: ["write"], connections: ["remote"] });
    expect(e.state().primary.disabled).toBe(true);
    expect(e.state().errors["rights"]).toBeTruthy();
    await e.session.submit(false);
    expect(e.writes).toEqual([]);
  });

  it("never creates a second token when the first one turns out to exist", async () => {
    const e = await open({}, { fail: (tokens) => { tokens.push(token({ id: NEW_ID, name: "CI" })); throw new Error("request timed out"); } });
    await e.type({ name: "CI" });
    await e.session.submit(false);
    await e.confirm();
    expect(e.record.target.id).toBe(NEW_ID);
    expect(e.state().banner?.tone).toBe("warn");
    await e.session.submit(false);
    expect(e.writes.filter(([m]) => m === "tokens.create")).toHaveLength(1);
    expect(e.revealed).toEqual([]);
  });

  it("refuses a pasted secret and unknown fields", async () => {
    const { adapter, record } = await open({});
    const draft = record.draft as BearerDraft;
    expect(adapter.decode(draft)).toEqual(draft);
    expect(adapter.decode({ ...draft, name: SECRET })).toBeUndefined();
    expect(adapter.decode({ ...draft, secret: "x" })).toBeUndefined();
    expect(adapter.decode({ ...draft, scopes: ["read", "admin"] })).toBeUndefined();
    expect(adapter.decode({ ...draft, expiry: "1y" })).toBeUndefined();
  });
});

describe("editing a bearer token", () => {
  it("keeps the absolute expiry of a token whose expiry was not touched", async () => {
    const e = await open({ id: ID });
    await e.type({ name: "Renamed" });
    await e.session.submit(false);
    expect(e.writes).toEqual([["tokens.update", { id: ID, name: "Renamed", scopes: ["read"], connections: ["local"] }]]);
  });

  it.each<[string, Partial<BearerDraft>]>([
    ["a new permission", { scopes: ["read", "write"] }],
    ["a new connection", { connections: ["local", "named"] }],
    ["a later expiry", { expiry: "30d" }],
  ])("asks before %s", async (_what, patch) => {
    const e = await open({ id: ID });
    await e.type(patch);
    await e.session.submit(false);
    expect(e.state().status).toBe("review");
    expect(e.writes).toEqual([]);
    await e.confirm();
    expect(e.writes[0]?.[1]).toMatchObject({ id: ID, confirmExpansion: true });
  });

  it("writes nothing when the token was revoked or deleted under the editor", async () => {
    for (const after of [[token({ status: "revoked", revokedAtUnixMs: NOW })], []]) {
      const e = await open({ id: ID });
      await e.type({ name: "Renamed" });
      e.tokens.splice(0, e.tokens.length, ...after);
      await e.session.submit(false);
      expect(e.state().status).toBe("gone");
      expect(e.writes).toEqual([]);
    }
  });

  it("compares instead of overwriting when the saved token changed", async () => {
    const e = await open({ id: ID });
    await e.type({ name: "Renamed" });
    e.tokens.splice(0, 1, token({ scopes: ["read", "write"] }));
    await e.session.submit(false);
    expect(e.state().status).toBe("conflict");
    expect(e.writes).toEqual([]);
  });
});

describe("a confirmation given for rights that have since changed", () => {
  const changes: [string, (rules: { named: string[]; denied: string[]; ask: string[] }) => void][] = [
    ["the connection allows more", (r) => { r.named = ["read", "write"]; }],
    ["the workspace denies a permission", (r) => { r.denied = ["write"]; }],
    ["a permission starts to need approval", (r) => { r.ask = ["write"]; }],
  ];
  const flows: [string, EditorTarget, Partial<BearerDraft>, string][] = [
    ["creating", {}, { name: "CI", scopes: ["read", "write"], connections: ["local", "named"] }, "tokens.create"],
    ["editing", { id: ID }, { scopes: ["read", "write"], connections: ["local", "named"] }, "tokens.update"],
  ];

  describe.each(flows)("%s", (_flow, target, patch, method) => {
    it.each(changes)("writes nothing when %s before the answer, then asks again", async (_what, change) => {
      const e = await open(target);
      await e.type(patch);
      await e.session.submit(false);
      const first = e.state().review!;
      change(e.rules);
      await e.confirm();
      expect(e.writes).toEqual([]);
      expect(e.state().status).toBe("review");
      expect(e.state().review!.token).not.toBe(first.token);
      expect(e.state().review!.rows).not.toEqual(first.rows);
      await e.session.handle({ type: "editor.confirm", token: first.token });
      expect(e.writes).toEqual([]);
      await e.confirm();
      expect(e.writes.map(([m]) => m)).toEqual([method]);
    });

    it.each(changes)("voids the review on screen when %s", async (_what, change) => {
      const e = await open(target);
      await e.type(patch);
      await e.session.submit(false);
      const first = e.state().review!.token;
      change(e.rules);
      await e.session.refresh();
      expect(e.state().review!.token).not.toBe(first);
      await e.session.handle({ type: "editor.confirm", token: first });
      expect(e.writes).toEqual([]);
    });
  });

  it("keeps the review when nothing it shows changed", async () => {
    const e = await open({ id: ID });
    await e.type({ scopes: ["read", "write"] });
    await e.session.submit(false);
    const first = e.state().review!.token;
    await e.session.refresh();
    expect(e.state().review!.token).toBe(first);
  });
});
