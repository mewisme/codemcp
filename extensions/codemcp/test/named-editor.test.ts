import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DialogSurface } from "../src/ui/page-dialogs.js";
import { NamedForm } from "../src/webview/editor/kinds/named.js";
import { createNamedAdapter, enableNamedTunnel, type NamedDraft, type NamedView } from "../src/ui/editors/kinds/named.js";
import type { Loaded, Outcome } from "../src/ui/editors/adapter.js";
import { FormHost, type FormPorts } from "../src/ui/forms/host.js";
import { FIELDS } from "../src/ui/forms/registry.js";
import { settingsBlocks } from "../src/ui/presentation/settings-page.js";

// The CSP nonce is read from the document as soon as the page modules load.
vi.hoisted(() => { Object.assign(globalThis, { document: { querySelector: () => null, documentElement: { lang: "" } } }); });

const K = "cloudflare.named.";

function rig(stored: Record<string, unknown> = {}) {
  const user = new Map<string, unknown>(Object.entries(stored).map(([k, v]) => [K + k, v]));
  const writes: string[] = [];
  const asked: string[] = [];
  const state = { token: true, failOn: undefined as string | undefined };
  const ports = {
    config: {
      inspect: (key: string) => {
        const storage = FIELDS.find((f) => f.storage.kind === "config" && f.storage.key === key)?.storage;
        const def = storage?.kind === "config" ? storage.default : undefined;
        return { default: def, global: user.get(key), workspace: undefined, folder: undefined, effective: user.get(key) ?? def };
      },
      update: async (key: string, value: unknown) => {
        if (state.failOn === key) throw new Error("write refused");
        writes.push(key);
        if (value === undefined) user.delete(key); else user.set(key, value);
      },
    },
    openaiKeyStored: async () => false,
    namedTokenStored: async () => state.token,
    trusted: () => true,
    confirm: async (title: string) => { asked.push(title); return true; },
    log: () => undefined,
  } as unknown as FormPorts;
  const forms = new FormHost(ports);
  const adapter = createNamedAdapter({ forms, setToken: async () => undefined });
  const load = async (): Promise<Loaded<NamedDraft>> => (await adapter.load({ id: "named" })) as Loaded<NamedDraft>;
  const submit = (loaded: Loaded<NamedDraft>, draft: NamedDraft, confirmed = false): Promise<Outcome<NamedDraft>> =>
    adapter.submit({ target: { id: "named" }, draft, loaded, confirmed, dialogs: {} as DialogSurface });
  return { forms, adapter, load, submit, user, writes, asked, state };
}

const configured = { hostname: "mcp.example.com", teamDomain: "team.cloudflareaccess.com", audience: "aud1", allowedCallers: ["qa@example.com"], scopes: ["read"] };

describe("the Cloudflare Named editor", () => {
  it("writes only what is shown, so values hidden by OAuth keep their saved form", async () => {
    const r = rig({ ...configured, authMode: "oauth" });
    const loaded = await r.load();
    const draft = { ...loaded.draft, [`${K}hostname`]: "new.example.com", [`${K}teamDomain`]: "other.cloudflareaccess.com", [`${K}allowedCallers`]: [] };
    const out = await r.submit(loaded, draft, true);
    expect(out.type).toBe("done");
    expect(r.writes).toEqual([`${K}hostname`]);
    expect(r.user.get(`${K}teamDomain`)).toBe("team.cloudflareaccess.com");
    expect(r.user.get(`${K}allowedCallers`)).toEqual(["qa@example.com"]);
  });

  it("asks for a review before rights expand, and writes nothing until it is confirmed", async () => {
    const r = rig(configured);
    const loaded = await r.load();
    const draft = { ...loaded.draft, [`${K}scopes`]: ["read", "write"] };
    const out = await r.submit(loaded, draft);
    expect(out).toMatchObject({ type: "review" });
    expect(out.type === "review" && out.review.rows.find((row) => row.changed)).toMatchObject({ current: "Read", proposed: "Read, Write" });
    expect(r.writes).toEqual([]);
    expect((await r.submit(loaded, draft, true)).type).toBe("done");
    expect(r.writes).toEqual([`${K}scopes`]);
  });

  it("narrows rights without a second question", async () => {
    const r = rig({ ...configured, scopes: ["read", "write"] });
    const loaded = await r.load();
    expect((await r.submit(loaded, { ...loaded.draft, [`${K}scopes`]: ["read"] })).type).toBe("done");
  });

  it("says which fields were applied, which failed and which were never tried, keeping the draft", async () => {
    const r = rig(configured);
    const loaded = await r.load();
    r.state.failOn = `${K}audience`;
    const draft = { ...loaded.draft, [`${K}hostname`]: "new.example.com", [`${K}audience`]: "aud2", [`${K}allowedOrigins`]: ["https://app.example.com"] };
    const out = await r.submit(loaded, draft, true);
    expect(out).toMatchObject({ type: "continue", draft });
    const text = out.type === "continue" ? out.banner?.text ?? "" : "";
    const [applied, failed, unapplied] = text.split("\n");
    expect(applied).toContain("Public hostname");
    expect(failed).toContain("write refused");
    expect(unapplied).toContain("Allowed browser origins");
    expect(r.writes).toEqual([`${K}hostname`]);
    expect((await r.load()).draft[`${K}hostname`]).toBe("new.example.com");
  });

  it("resets an unusable stored value only on Apply, even when the default is what already runs", async () => {
    const r = rig({ ...configured, allowedOrigins: "not-a-list" });
    const loaded = await r.load();
    const field = (loaded.data as NamedView).fields[`${K}allowedOrigins`]!;
    expect(field.invalid).toBeDefined();
    const draft = r.adapter.decode({ ...loaded.draft, [`${K}allowedOrigins`]: field.fallback, reset: [`${K}allowedOrigins`] })!;
    expect(r.adapter.describe(draft, loaded).disabled).toBe(false);
    expect(r.writes).toEqual([]);
    expect((await r.submit(loaded, draft, true)).type).toBe("done");
    expect(r.writes).toEqual([`${K}allowedOrigins`]);
    expect((await r.load()).data).not.toHaveProperty(["fields", `${K}allowedOrigins`, "invalid"]);
  });

  it("changes its revision when a value it would overwrite changes, and refuses a stale baseline", async () => {
    const r = rig(configured);
    const loaded = await r.load();
    r.user.set(`${K}audience`, "changed-elsewhere");
    const current = await r.load();
    expect(current.revision).not.toBe(loaded.revision);
    const mine = { ...loaded.draft, [`${K}audience`]: "mine" };
    expect(r.adapter.compare!(current, mine)).toEqual([expect.objectContaining({ current: "changed-elsewhere", proposed: "mine", changed: true })]);
    const out = await r.submit(loaded, mine, true);
    expect(out.type).toBe("errors");
    expect(r.writes).toEqual([]);
  });

  it("refuses unknown keys, out-of-list values and anything shaped like a credential in a draft", async () => {
    const r = rig(configured);
    const { draft } = await r.load();
    expect(r.adapter.decode(draft)).toEqual(draft);
    for (const bad of [
      { ...draft, token: "x" },
      { ...draft, [`${K}scopes`]: ["read", "root"] },
      { ...draft, [`${K}hostname`]: `eyJ${"a".repeat(60)}` },
      { ...draft, [`${K}allowedOrigins`]: ["https://user:pass@example.com"] },
    ]) expect(r.adapter.decode(bad)).toBeUndefined();
  });

  it("stays editable when a stored list holds entries it cannot keep, and leaves that list as it is", async () => {
    const callers = ["qa@example.com", "x".repeat(201)];
    const r = rig({ ...configured, scopes: ["read", "bogus"], allowedCallers: callers });
    const loaded = await r.load();
    const draft = r.adapter.decode({ ...loaded.draft, [`${K}hostname`]: "new.example.com" });
    expect(draft).toBeDefined();
    const page = renderToStaticMarkup(React.createElement(NamedForm, { draft: loaded.draft, data: loaded.data as NamedView, errors: {}, disabled: false, change: () => undefined, action: () => undefined }));
    expect(page).toContain(`id="${K}scopes-stored"`);
    expect((await r.submit(loaded, draft!, true)).type).toBe("done");
    expect(r.writes).toEqual([`${K}hostname`]);
    expect(r.user.get(`${K}allowedCallers`)).toEqual(callers);
  });

  it("turns the tunnel on only with its prerequisites stored, and leads to what is missing", async () => {
    const r = rig({ hostname: "mcp.example.com" });
    const went: string[] = [];
    const ui = { setToken: async () => { went.push("token"); }, edit: async (field: string) => { went.push(field); }, warn: () => undefined };
    r.state.token = false;
    await enableNamedTunnel(r.forms, ui);
    r.state.token = true;
    await enableNamedTunnel(r.forms, ui);
    expect(went).toEqual(["token", `${K}teamDomain`]);
    expect(r.writes).toEqual([]);
    for (const [k, v] of Object.entries(configured)) r.user.set(K + k, v);
    await enableNamedTunnel(r.forms, ui);
    expect(r.asked).toHaveLength(1);
    expect(r.writes).toEqual([`${K}enabled`]);
  });

  it("answers a request for a field hidden under OAuth with the method that shows it, chosen by nobody", async () => {
    const r = rig({ ...configured, authMode: "oauth" });
    const loaded = (await createNamedAdapter({ forms: r.forms, setToken: async () => undefined }).load({ id: "named" })) as Loaded<NamedDraft>;
    const draw = (mode: string, focus?: string): string => renderToStaticMarkup(React.createElement(NamedForm, {
      draft: { ...loaded.draft, "cloudflare.named.authMode": mode }, data: loaded.data as NamedView, errors: {}, disabled: false, change: () => undefined, action: () => undefined,
      ...(focus === undefined ? {} : { focus }),
    }));
    const hidden = draw("oauth", `${K}audience`);
    expect(hidden).not.toContain(`data-field="${K}audience"`);
    expect(hidden).toMatch(new RegExp(`data-field="${K}authMode"[^>]*data-reveals="[^"]*${K}audience|data-reveals="[^"]*${K}audience[^"]*"[^>]*data-field="${K}authMode"`));
    expect(hidden).toContain('id="named-shown-when"');
    expect(draw("oauth")).not.toContain('id="named-shown-when"');
    const shown = draw("access", `${K}audience`);
    expect(shown).toContain(`data-field="${K}audience"`);
    expect(shown).not.toContain("data-reveals");
  });

  it("is found by a settings search, leading to the field", async () => {
    const r = rig(configured);
    const forms = new Map([["connection.named", (await r.forms.resolve("connection.named"))!]]);
    const blocks = settingsBlocks("audience", forms, {} as never);
    expect(JSON.stringify(blocks)).toContain(`"action":"ui.named.edit","target":"${K}audience"`);
  });
});
