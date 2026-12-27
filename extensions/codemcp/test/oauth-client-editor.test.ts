import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { createOAuthClientAdapter } from "../src/ui/editors/kinds/oauth-client.js";
import { DraftStore, type DraftRecord } from "../src/ui/editors/drafts.js";
import type { EditorState } from "../src/ui/editors/protocol.js";
import { EditorSession } from "../src/ui/editors/session.js";
import { parseRedirectUris } from "../src/ui/oauth-flow.js";
import { STATUS } from "./support/oauth.js";

const SECRET = "SECRET_VALUE_123";
const URI = "https://gemini.example/cb";

async function open() {
  const calls: [string, Record<string, unknown>][] = [];
  const clients: { clientId: string; name: string; redirectUris: string[]; createdMs: number }[] = [];
  const revealed: { label: string; text: string }[][] = [];
  const states: EditorState[] = [];
  const script = { create: undefined as ((p: Record<string, unknown>) => void) | undefined, closed: false, oauth: true, statusLost: false, setups: 0, focus: undefined as unknown };
  let time = 0;
  const adapter = createOAuthClientAdapter({
    gateway: async (m, p) => {
      calls.push([m, p]);
      if (m === "oauth.status") {
        if (script.statusLost) throw new ProtocolError("Internal", "restarting");
        return { ...STATUS, enabled: script.oauth, state: script.oauth ? "ready" : "not_configured" };
      }
      // Like the gateway: without a running OAuth server neither the list nor a create exists.
      if (!script.oauth) throw new ProtocolError("UnsupportedCapability", "OAuth is not running");
      if (m === "oauth.clients") return { clients };
      script.create?.(p);
      const client = { clientId: `cm_app_new${clients.length}`, name: p["name"] as string, redirectUris: p["redirectUris"] as string[], createdMs: 2 };
      clients.push(client);
      return { client, clientSecret: SECRET };
    },
    refresh: async () => undefined,
    openSetup: () => { script.setups++; },
  });
  const record: DraftRecord = { id: "a", kind: "oauth-client", target: {}, identity: "oauth-client|new", title: "", seq: 0, pending: false };
  const session = new EditorSession(adapter, record, {
    drafts: new DraftStore(), locks: new Set(), post: (s) => states.push(s), log: () => undefined, done: (outcome) => { script.focus = outcome.focus; },
    close: () => { script.closed = true; },
    now: () => (time += 1_000),
    dialogs: { confirm: async () => true, input: async () => undefined, choose: async () => undefined, reveal: async (_t, _n, copies) => { revealed.push(copies); } },
  });
  await session.handle({ type: "editor.ready" });
  let seq = 0;
  const state = (): EditorState => states.at(-1)!;
  // Every answer comes well after its review appeared.
  return {
    adapter, session, record, calls, clients, revealed, states, script, state,
    type: (name: string, uris: string[]) => session.handle({ type: "editor.draft", seq: ++seq, rev: state().rev, draft: { name, uris } }),
    submit: () => session.handle({ type: "editor.submit" }),
    confirm: () => session.handle({ type: "editor.confirm", token: state().review?.token ?? -1 }),
    creates: () => calls.filter(([m]) => m === "oauth.clientCreate"),
  };
}

describe("connector client editor", () => {
  it("puts each error beside its row and repeats are marked on the later row", async () => {
    const e = await open();
    await e.type("Gemini", [URI, "http://evil.example/cb", ` ${URI} `, "https://x.example/cb#", "http://127.0.0.1:8080/cb"]);
    expect(Object.keys(e.state().errors).sort()).toEqual(["uri.1", "uri.2", "uri.3"]);
    expect(e.state().errors["uri.2"]).toContain("1");
    expect(e.state().primary.disabled).toBe(true);
    await e.submit();
    expect(e.creates()).toEqual([]);
    for (const bad of ["ftp://x/cb", "not a url", "https://u:p@x.example/cb", "https://x.example/a b", "https://*.example/cb"]) expect(parseRedirectUris([bad]).problems[0], bad).toBeDefined();
    expect(parseRedirectUris(["", " "]).problem).toBeDefined();
    expect(parseRedirectUris(["http://localhost/cb", ""])).toEqual({ uris: ["http://localhost/cb"], problems: [undefined, undefined] });
  });

  it("refuses unknown keys and anything that may hold a secret", async () => {
    const { adapter } = await open();
    expect(adapter.decode({ name: "a", uris: [URI], secret: "x" })).toBeUndefined();
    expect(adapter.decode({ name: "a", uris: ["https://u:p@x.example/cb"] })).toBeUndefined();
    expect(adapter.decode({ name: "a", uris: ["https://x.example/cb?access_token=abc"] })).toBeUndefined();
    expect(adapter.decode({ name: "sk-aaaaaaaaaaaaaaaaaaaaaaaa", uris: [URI] })).toBeUndefined();
    expect(adapter.decode({ name: "a", uris: Array.from({ length: 11 }, (_, i) => `${URI}/${i}`) })).toBeUndefined();
  });

  it("creates once after review, however often it is submitted, and reveals the secret once", async () => {
    const e = await open();
    await e.type(" Gemini ", [URI, ""]);
    await e.submit();
    expect(e.state().status).toBe("review");
    expect(e.creates()).toEqual([]);
    const token = e.state().review!.token;
    await Promise.all([e.confirm(), e.confirm(), e.submit()]);
    await e.session.handle({ type: "editor.confirm", token });
    expect(e.creates()).toEqual([["oauth.clientCreate", { name: "Gemini", redirectUris: [URI] }]]);
    expect(e.revealed).toEqual([[{ label: "Copy client ID", text: "cm_app_new0" }, { label: "Copy secret", text: SECRET }]]);
    expect(e.script.closed).toBe(true);
    expect(e.script.focus).toEqual({ route: "authentication", tab: "ids", id: "cm_app_new0" });
    expect(JSON.stringify([e.states, e.record])).not.toContain(SECRET);
  });

  it("does not create again after a lost answer when the client is already there", async () => {
    const e = await open();
    e.script.create = (p) => {
      e.clients.push({ clientId: "cm_app_lost", name: "Gemini", redirectUris: p["redirectUris"] as string[], createdMs: 2 });
      throw new Error("connection lost");
    };
    await e.type("Gemini", [URI]);
    await e.submit();
    await e.confirm();
    expect(e.state().banner?.tone).toBe("warn");
    await e.submit();
    expect(e.state().status).toBe("editing");
    expect(e.state().banner?.text).toContain("Gemini");
    expect(e.creates()).toHaveLength(1);
    expect(e.revealed).toEqual([]);
  });

  it("says before input that OAuth is off, keeps the draft, and creates after it is turned on", async () => {
    const e = await open();
    expect(e.state().data).not.toHaveProperty("setup");
    await e.type("Gemini", [URI]);
    await e.submit();
    // OAuth goes off between the review and the create.
    e.script.oauth = false;
    await e.confirm();
    expect(e.creates()).toEqual([]);
    expect(e.state().status).toBe("editing");
    expect(e.state().data).toMatchObject({ setup: "off" });
    expect(e.state().draft).toEqual({ name: "Gemini", uris: [URI] });
    // The form's setup notice says it: no second banner, after the refused create or after checking again.
    expect(e.state().banner).toBeUndefined();
    await e.session.handle({ type: "editor.action", id: "recheck" });
    expect(e.state().banner).toBeUndefined();
    await e.session.handle({ type: "editor.action", id: "setup" });
    expect(e.script.setups).toBe(1);

    e.script.oauth = true;
    await e.session.handle({ type: "editor.action", id: "recheck" });
    expect(e.state().data).not.toHaveProperty("setup");
    expect(e.state().draft).toEqual({ name: "Gemini", uris: [URI] });
    await e.submit();
    expect(e.state().status).toBe("review");
    await e.confirm();
    expect(e.creates()).toHaveLength(1);
    expect(e.revealed).toHaveLength(1);
  });

  it("does not claim OAuth is running when the status cannot be read", async () => {
    const e = await open();
    e.script.statusLost = true;
    await e.session.handle({ type: "editor.action", id: "recheck" });
    expect(e.state().banner).toMatchObject({ tone: "warn" });
    expect(e.state().banner?.title).toContain("Could not check");
  });

  it("asks again for review and creates when the lost attempt left nothing behind", async () => {
    const e = await open();
    e.script.create = () => { throw new ProtocolError("Internal", "timed out"); };
    await e.type("Gemini", [URI]);
    await e.submit();
    await e.confirm();
    expect(e.creates()).toHaveLength(1);
    e.script.create = undefined;
    await e.submit();
    expect(e.state().status).toBe("review");
    await e.confirm();
    expect(e.creates()).toHaveLength(2);
    expect(e.revealed).toHaveLength(1);
  });
});
