import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decodeFormSubmit } from "../src/ui/forms/decode.js";
import { FormHost, type ConfigReading, type FormPorts, type ManagedSettings, type SecretPort } from "../src/ui/forms/host.js";
import { FIELDS, FIELD_BY_ID, FORMS, configKeyOf, type SecretId } from "../src/ui/forms/registry.js";
import type { FieldValue, FormResult, FormSubmit } from "../src/ui/forms/types.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { manifestText } from "./support/manifest.js";

const manifest = JSON.parse(manifestText(join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "package.json"))) as {
  contributes: { configuration: { properties: Record<string, { default: unknown; scope?: string; deprecationMessage?: string }> } | { properties: Record<string, { default: unknown; scope?: string; deprecationMessage?: string }> }[] };
};
const props = Object.assign({}, ...(Array.isArray(manifest.contributes.configuration) ? manifest.contributes.configuration : [manifest.contributes.configuration]).map((c) => c.properties)) as Record<string, { default: unknown; scope?: string; deprecationMessage?: string }>;

interface Rig {
  host: FormHost;
  user: Map<string, unknown>;
  workspace: Map<string, unknown>;
  writes: string[];
  secrets: Record<SecretId, { value: string | undefined; calls: string[] }>;
  confirms: string[];
  state: { trusted: boolean; confirm: boolean; failOn?: string; ignoreWrites?: boolean };
  managed: { settings: ManagedSettings | undefined; patches: Record<string, unknown>[]; refuse?: string };
}

function rig(): Rig {
  const user = new Map<string, unknown>();
  const workspace = new Map<string, unknown>();
  const writes: string[] = [];
  const confirms: string[] = [];
  const state: Rig["state"] = { trusted: true, confirm: true };
  const managed: Rig["managed"] = { settings: { connectorName: "CodeMCP", connectorAppId: "", adapter: "integrated", userDataDir: "", maxAgents: 1 }, patches: [] };
  const secrets: Rig["secrets"] = { "openai.apiKey": { value: undefined, calls: [] }, "cloudflare.named.token": { value: undefined, calls: [] }, "telegram.botToken": { value: undefined, calls: [] } };
  const port = (id: SecretId): SecretPort => ({
    configured: async () => (secrets[id].value ?? "") !== "",
    replace: async (v) => { secrets[id].calls.push("replace"); secrets[id].value = v; writes.push(`secret:${id}`); },
    remove: async () => { secrets[id].calls.push("remove"); secrets[id].value = undefined; writes.push(`secret-remove:${id}`); },
  });
  const defaults = (key: string): unknown => FIELDS.find((f) => f.storage.kind === "config" && f.storage.key === key)?.storage;
  const ports: FormPorts = {
    config: {
      inspect: (key): ConfigReading => {
        const def = (defaults(key) as { default?: unknown } | undefined)?.default;
        const g = user.get(key);
        return { default: def, global: g, workspace: workspace.get(key), folder: undefined, effective: workspace.has(key) ? workspace.get(key) : g !== undefined ? g : def };
      },
      update: async (key, value) => {
        if (state.failOn === key) throw new Error("write refused");
        writes.push(key);
        if (state.ignoreWrites) return;
        if (value === undefined) user.delete(key); else user.set(key, value);
      },
    },
    secrets: { "openai.apiKey": port("openai.apiKey"), "cloudflare.named.token": port("cloudflare.named.token"), "telegram.botToken": port("telegram.botToken") },
    managed: {
      read: () => managed.settings,
      apply: async (patch) => {
        if (managed.refuse !== undefined) throw new Error(managed.refuse);
        managed.patches.push({ ...patch });
        if (!managed.settings) return;
        const next = { ...managed.settings };
        for (const [k, v] of Object.entries(patch)) (next as Record<string, unknown>)[k] = v === null ? "" : v;
        managed.settings = next;
      },
    },
    trusted: () => state.trusted,
    confirm: async (title) => { confirms.push(title); return state.confirm; },
    log: () => undefined,
  };
  return { host: new FormHost(ports), user, workspace, writes, secrets, confirms, state, managed };
}

async function submit(r: Rig, formId: string, changes: Record<string, FieldValue>, over: Partial<FormSubmit> = {}, secrets: FormSubmit["secrets"] = {}): Promise<FormResult> {
  const form = await r.host.resolve(formId);
  if (!form) throw new Error("no form");
  const withBase = Object.fromEntries(Object.entries(changes).map(([id, value]) => [id, { base: form.fields.find((f) => f.id === id)?.rev ?? "0".repeat(16), value }]));
  return r.host.submit({ type: "form.submit", formId, schemaVersion: form.schemaVersion, revision: form.revision, mode: "all", changes: withBase, secrets, ...over });
}
const secretBase = async (r: Rig, formId: string, id: string): Promise<string> => (await r.host.resolve(formId))!.fields.find((f) => f.id === id)!.rev;

describe("form registry covers the manifest", () => {
  it("places every active setting in a form, with the declared scope and default, and no deprecated one", () => {
    const inForms = new Set(FORMS.filter((f) => f.id !== "settings.legacy").flatMap((f) => f.fields));
    for (const [key, p] of Object.entries(props)) {
      const field = FIELDS.find((f) => configKeyOf(f) === key);
      expect(field, key).toBeDefined();
      if (p.deprecationMessage !== undefined) {
        expect(field!.legacy, key).toBeDefined();
        expect(inForms.has(field!.id), key).toBe(false);
        expect(FORMS.find((f) => f.id === "settings.legacy")!.fields).toContain(field!.id);
        continue;
      }
      expect(inForms.has(field!.id), key).toBe(true);
      expect(field!.storage.kind === "config" && field!.storage.machine, key).toBe(p.scope === "machine");
      expect(field!.storage.kind === "config" && field!.storage.default, key).toEqual(p.default);
    }
    expect(FIELDS.flatMap((f) => (configKeyOf(f) !== undefined ? [configKeyOf(f)!] : [])).sort()).toEqual(Object.keys(props).sort());
  });
  it("counts 37 active and 3 deprecated keys against the current manifest", () => {
    const all = Object.values(props);
    expect([all.length, all.filter((p) => p.deprecationMessage === undefined).length, all.filter((p) => p.deprecationMessage !== undefined).length]).toEqual([40, 37, 3]);
  });
  it("lists secrets as secrets only, under the existing storage ids", () => {
    expect(FIELDS.filter((f) => f.kind === "secret").map((f) => [f.id, f.storage.kind === "secret" && f.storage.secret])).toEqual([["openai.apiKey", "openai.apiKey"], ["telegram.botToken", "telegram.botToken"], ["cloudflare.named.token", "cloudflare.named.token"]]);
  });
});

describe("what a form shows", () => {
  it("never carries a secret value, only whether one is stored, and shows where each value comes from", async () => {
    const r = rig();
    r.secrets["openai.apiKey"].value = "sk-SUPERSECRET-value";
    r.secrets["cloudflare.named.token"].value = "TOKEN-SUPERSECRET-value-123456";
    r.user.set("openai.tunnelId", "tun_1");
    const forms = [await r.host.resolve("connection.openai"), await r.host.resolve("connection.named"), await r.host.resolve("settings.connections")];
    expect(JSON.stringify(forms)).not.toContain("SUPERSECRET");
    const openai = forms[0]!;
    expect(openai.fields.find((f) => f.id === "openai.apiKey")).toMatchObject({ kind: "secret", secret: { configured: true } });
    expect(openai.fields.find((f) => f.id === "openai.apiKey")).not.toHaveProperty("value");
    expect(openai.fields.find((f) => f.id === "openai.tunnelId")).toMatchObject({ value: "tun_1", origin: "User settings", defaultValue: "" });
    expect(openai.fields.find((f) => f.id === "openai.enabled")).toMatchObject({ value: false, origin: "Default" });
  });
  it("lists the deprecated keys read-only with their reason and never as a control", async () => {
    const r = rig();
    r.user.set("cloudflare.named.originPort", 8788);
    const legacy = (await r.host.resolve("settings.legacy"))!;
    expect(legacy.canSave).toBe(false);
    expect(legacy.fields.map((f) => f.id)).toEqual(["cloudflare.named.originPort", "cloudflare.cloudflaredPath", "cloudflare.cloudflaredSha256"]);
    expect(legacy.fields.every((f) => f.kind === "readonly" && (f.readonlyReason ?? "").startsWith("No longer used"))).toBe(true);
    expect(legacy.fields[0]!.value).toBe("8788");
  });
  it("marks a stored value of the wrong type as invalid and shows the default instead", async () => {
    const r = rig();
    r.user.set("approvals.timeoutSeconds", "soon");
    const f = (await r.host.resolve("settings.general"))!.fields.find((x) => x.id === "approvals.timeoutSeconds")!;
    expect(f.value).toBe(120);
    expect(f.invalid).toMatch(/not a number/);
  });
  it("filters fields by words in the label, help or id", async () => {
    const r = rig();
    expect((await r.host.resolve("settings.browser", "headless"))!.fields.map((f) => f.id)).toEqual(["browser.headless"]);
    expect((await r.host.resolve("settings.browser", "zzzz"))!.fields).toEqual([]);
  });
  it("blocks every save, and says why, while Workspace Trust is off", async () => {
    const r = rig();
    r.state.trusted = false;
    const f = (await r.host.resolve("settings.general"))!;
    expect(f.canSave).toBe(false);
    expect(f.blockedReason).toMatch(/Workspace Trust/);
    const res = await submit(r, "settings.general", { "ast.downloadGrammars": false });
    expect(res.ok).toBe(false);
    expect(r.writes).toEqual([]);
  });
});

describe("saving", () => {
  it("writes at the user level, removes the user value when it equals the default, and reads the result back", async () => {
    const r = rig();
    const a = await submit(r, "settings.general", { "approvals.timeoutSeconds": 200 });
    expect(a).toMatchObject({ ok: true, applied: ["approvals.timeoutSeconds"] });
    expect(r.user.get("approvals.timeoutSeconds")).toBe(200);
    const b = await submit(r, "settings.general", { "approvals.timeoutSeconds": 120 });
    expect(b.ok).toBe(true);
    expect(r.user.has("approvals.timeoutSeconds")).toBe(false);
  });
  it("reports a write that did not take effect (an override elsewhere) instead of saying Saved", async () => {
    const r = rig();
    r.state.ignoreWrites = true;
    const res = await submit(r, "settings.general", { "ast.downloadGrammars": false });
    expect(res.ok).toBe(false);
    expect(res.failed["ast.downloadGrammars"]).toMatch(/overrides/);
    expect(res.message).not.toBe("Saved.");
  });
  it("applies secrets first and the enabled switch last, and stops at the first failure with a truthful count", async () => {
    const r = rig();
    const ok = await submit(r, "connection.openai", { "openai.enabled": true, "openai.tunnelId": "tun_1" }, {}, { "openai.apiKey": { op: "replace", value: "sk-abcdefgh1234", base: await secretBase(r, "connection.openai", "openai.apiKey") } });
    expect(ok.ok).toBe(true);
    expect(r.writes).toEqual(["secret:openai.apiKey", "openai.tunnelId", "openai.enabled"]);
    const r2 = rig();
    r2.state.failOn = "openai.tunnelId";
    const bad = await submit(r2, "connection.openai", { "openai.enabled": true, "openai.tunnelId": "tun_1" }, {}, { "openai.apiKey": { op: "replace", value: "sk-abcdefgh1234", base: await secretBase(r2, "connection.openai", "openai.apiKey") } });
    expect(bad.ok).toBe(false);
    expect(bad.applied).toEqual(["openai.apiKey"]);
    expect(bad.failed["openai.tunnelId"]).toMatch(/refused/);
    expect(bad.failed["openai.enabled"]).toMatch(/Not applied/);
    expect(r2.user.has("openai.enabled")).toBe(false);
    expect(bad.message).toMatch(/Saved 1 of 3/);
  });
  it("refuses wrong values with a message per field and writes nothing", async () => {
    const r = rig();
    const res = await submit(r, "settings.general", { "approvals.timeoutSeconds": 5 });
    expect(res.ok).toBe(false);
    expect(res.fieldErrors["approvals.timeoutSeconds"]).toMatch(/10/);
    const frac = await submit(r, "settings.general", { "approvals.timeoutSeconds": 20.5 });
    expect(frac.fieldErrors["approvals.timeoutSeconds"]).toMatch(/whole number/);
    const host = await submit(r, "connection.named", { "cloudflare.named.hostname": "https://mcp.example.com/x" });
    expect(host.fieldErrors["cloudflare.named.hostname"]).toMatch(/hostname only/);
    const origin = await submit(r, "connection.named", { "cloudflare.named.allowedOrigins": ["http://insecure.example"] });
    expect(origin.fieldErrors["cloudflare.named.allowedOrigins"]).toMatch(/https/);
    const exe = await submit(r, "settings.browser", { "browser.external.executablePath": "chrome.exe" });
    expect(exe.fieldErrors["browser.external.executablePath"]).toMatch(/full path/);
    expect(r.writes).toEqual([]);
  });
  it("keeps Access fields required, and never switches the auth mode on its own", async () => {
    const r = rig();
    const res = await submit(r, "connection.named", { "cloudflare.named.enabled": true, "cloudflare.named.hostname": "mcp.example.com" });
    expect(res.ok).toBe(false);
    expect(Object.keys(res.fieldErrors).sort()).toEqual(["cloudflare.named.allowedCallers", "cloudflare.named.audience", "cloudflare.named.teamDomain", "cloudflare.named.token"]);
    expect(r.writes).toEqual([]);
    expect(r.user.has("cloudflare.named.authMode")).toBe(false);
    r.secrets["cloudflare.named.token"].value = "x".repeat(30);
    const good = await submit(r, "connection.named", { "cloudflare.named.enabled": true, "cloudflare.named.hostname": "mcp.example.com", "cloudflare.named.teamDomain": "team.cloudflareaccess.com", "cloudflare.named.audience": "abc123", "cloudflare.named.allowedCallers": ["me@example.com"] });
    expect(good.ok).toBe(true);
    expect(r.confirms).toEqual(["Enable the Cloudflare Named Tunnel?"]);
    expect(r.user.has("cloudflare.named.authMode")).toBe(false);
  });
  it("lets an OAuth-mode Named Tunnel skip the Access fields", async () => {
    const r = rig();
    r.secrets["cloudflare.named.token"].value = "x".repeat(30);
    const res = await submit(r, "connection.named", { "cloudflare.named.authMode": "oauth", "cloudflare.named.hostname": "mcp.example.com", "cloudflare.named.enabled": true });
    expect(res.ok).toBe(true);
  });
  it("asks before the risky changes and writes nothing when the answer is no", async () => {
    const r = rig();
    r.state.confirm = false;
    r.secrets["cloudflare.named.token"].value = "x".repeat(30);
    const res = await submit(r, "connection.named", { "cloudflare.named.authMode": "oauth", "cloudflare.named.hostname": "mcp.example.com", "cloudflare.named.enabled": true });
    expect(res.ok).toBe(false);
    expect(r.writes).toEqual([]);
    const browser = await submit(r, "settings.browser", { "browser.external.enabled": true, "browser.external.executablePath": "C:\\Program Files\\Chrome\\chrome.exe" });
    expect(browser.ok).toBe(false);
    expect(r.confirms).toContain("Allow CodeMCP to start an installed browser?");
    expect(r.writes).toEqual([]);
  });
});

describe("secrets", () => {
  it("replaces and removes only on an explicit operation, and asks before removing", async () => {
    const r = rig();
    r.secrets["openai.apiKey"].value = "old-key-123456";
    const base = await secretBase(r, "connection.openai", "openai.apiKey");
    r.state.confirm = false;
    const declined = await submit(r, "connection.openai", {}, {}, { "openai.apiKey": { op: "delete", base } });
    expect(declined.ok).toBe(false);
    expect(r.secrets["openai.apiKey"].value).toBe("old-key-123456");
    r.state.confirm = true;
    const done = await submit(r, "connection.openai", {}, {}, { "openai.apiKey": { op: "delete", base } });
    expect(done.ok).toBe(true);
    expect(r.secrets["openai.apiKey"].value).toBeUndefined();
  });
  it("never touches a stored secret when the form carries no secret operation", async () => {
    const r = rig();
    r.secrets["cloudflare.named.token"].value = "x".repeat(30);
    const res = await submit(r, "connection.named", { "cloudflare.named.hostname": "mcp.example.com" });
    expect(res.ok).toBe(true);
    expect(r.secrets["cloudflare.named.token"].calls).toEqual([]);
    expect(r.secrets["cloudflare.named.token"].value).toBe("x".repeat(30));
  });
  it("refuses a value that does not look like a key, without echoing it", async () => {
    const r = rig();
    const base = await secretBase(r, "connection.openai", "openai.apiKey");
    const res = await submit(r, "connection.openai", {}, {}, { "openai.apiKey": { op: "replace", value: "short", base } });
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain("short\"");
    expect(r.secrets["openai.apiKey"].calls).toEqual([]);
  });
  it("notices a stored secret that changed elsewhere and does not overwrite it", async () => {
    const r = rig();
    const base = await secretBase(r, "connection.openai", "openai.apiKey");
    r.secrets["openai.apiKey"].value = "set-elsewhere-123456";
    const res = await submit(r, "connection.openai", {}, {}, { "openai.apiKey": { op: "replace", value: "sk-new-value-1234", base } });
    expect(res.ok).toBe(false);
    expect(res.conflicts).toEqual(["openai.apiKey"]);
    expect(r.secrets["openai.apiKey"].value).toBe("set-elsewhere-123456");
  });
});

describe("changes made elsewhere while a form is open", () => {
  it("refuses the whole save and names the field, never overwriting it", async () => {
    const r = rig();
    const form = (await r.host.resolve("connection.openai"))!;
    const base = form.fields.find((f) => f.id === "openai.tunnelId")!.rev;
    r.user.set("openai.tunnelId", "edited_in_settings_json");
    const res = await r.host.submit({ type: "form.submit", formId: "connection.openai", schemaVersion: 1, revision: form.revision, mode: "all", changes: { "openai.tunnelId": { base, value: "mine" } }, secrets: {} });
    expect(res.ok).toBe(false);
    expect(res.conflicts).toEqual(["openai.tunnelId"]);
    expect(r.user.get("openai.tunnelId")).toBe("edited_in_settings_json");
  });
  it("saves only the other fields when asked to, and says the rest were left alone", async () => {
    const r = rig();
    const form = (await r.host.resolve("connection.openai"))!;
    const rev = (id: string): string => form.fields.find((f) => f.id === id)!.rev;
    r.user.set("openai.tunnelId", "elsewhere");
    const res = await r.host.submit({ type: "form.submit", formId: "connection.openai", schemaVersion: 1, revision: form.revision, mode: "nonConflicting", changes: { "openai.tunnelId": { base: rev("openai.tunnelId"), value: "mine" } }, secrets: {} });
    expect(res.applied).toEqual([]);
    expect(res.conflicts).toEqual(["openai.tunnelId"]);
    expect(r.user.get("openai.tunnelId")).toBe("elsewhere");
  });
  it("refuses a stale schema version", async () => {
    const r = rig();
    const res = await submit(r, "settings.general", { "ast.downloadGrammars": false }, { schemaVersion: 0 });
    expect(res.ok).toBe(false);
    expect(r.writes).toEqual([]);
  });
});

describe("managed agents settings (owned by the gateway)", () => {
  it("shows what the gateway reported, and is read-only while it has not reported", async () => {
    const r = rig();
    const f = (await r.host.resolve("managed.config"))!;
    expect(f.fields.map((x) => [x.id, x.value, x.origin])).toEqual([["managed.connectorName", "CodeMCP", "Gateway"], ["managed.connectorAppId", "", "Gateway"], ["managed.adapter", "integrated", "Gateway"], ["managed.userDataDir", "", "Gateway"], ["managed.maxAgents", 1, "Gateway"]]);
    r.managed.settings = undefined;
    const off = (await r.host.resolve("managed.config"))!;
    expect(off.fields.every((x) => (x.readonlyReason ?? "").includes("not reported"))).toBe(true);
    expect(off.canSave).toBe(false);
    const res = await submit(r, "managed.config", { "managed.maxAgents": 2 });
    expect(res.ok).toBe(false);
    expect(r.managed.patches).toEqual([]);
  });
  it("sends one managed.configure with only the changed keys, empty optional values as null, and confirms the read-back", async () => {
    const r = rig();
    const res = await submit(r, "managed.config", { "managed.connectorName": "  My connector ", "managed.maxAgents": 3, "managed.userDataDir": "" });
    expect(res).toMatchObject({ ok: true, applied: ["managed.connectorName", "managed.maxAgents"] });
    expect(r.managed.patches).toEqual([{ connectorName: "My connector", maxAgents: 3 }]);
    const clear = await submit(r, "managed.config", { "managed.connectorAppId": "app_1" });
    expect(clear.ok).toBe(true);
    const cleared = await submit(r, "managed.config", { "managed.connectorAppId": "" });
    expect(cleared.ok).toBe(true);
    expect(r.managed.patches.at(-1)).toEqual({ connectorAppId: null });
  });
  it("refuses wrong values and reports a gateway refusal without saying Saved", async () => {
    const r = rig();
    expect((await submit(r, "managed.config", { "managed.maxAgents": 9 })).fieldErrors["managed.maxAgents"]).toMatch(/1 to 4/);
    expect((await submit(r, "managed.config", { "managed.connectorName": "" })).fieldErrors["managed.connectorName"]).toBeDefined();
    expect((await submit(r, "managed.config", { "managed.connectorAppId": "bad id!" })).fieldErrors["managed.connectorAppId"]).toBeDefined();
    expect(r.managed.patches).toEqual([]);
    r.managed.refuse = "managed agents are not available";
    const res = await submit(r, "managed.config", { "managed.maxAgents": 2 });
    expect(res.ok).toBe(false);
    expect(res.failed["managed.maxAgents"]).toMatch(/not available/);
  });
  it("sends nothing merely because the form was opened or resolved", async () => {
    const r = rig();
    await r.host.resolve("managed.config");
    await r.host.resolve("managed.config");
    expect(r.managed.patches).toEqual([]);
    expect(r.writes).toEqual([]);
  });
});

describe("hostile page messages", () => {
  const base = { type: "form.submit", formId: "settings.general", schemaVersion: 1, revision: "rev", mode: "all", changes: { "ast.downloadGrammars": { base: "0123456789abcdef", value: false } }, secrets: {} };
  it("decodes the exact shape", () => {
    expect(decodeWebviewMessage(base)).toMatchObject({ type: "form.submit", formId: "settings.general" });
    expect(decodeWebviewMessage({ type: "form.cancel", formId: "settings.general" })).toEqual({ type: "form.cancel", formId: "settings.general" });
  });
  it.each([
    ["an unknown form", { ...base, formId: "settings.nothing" }],
    ["an unknown field", { ...base, changes: { "ast.nothing": { base: "0123456789abcdef", value: false } } }],
    ["a field of another form", { ...base, changes: { "openai.enabled": { base: "0123456789abcdef", value: true } } }],
    ["a prototype key", { ...base, changes: JSON.parse('{"__proto__":{"base":"0123456789abcdef","value":false}}') }],
    ["a legacy field", { ...base, formId: "settings.legacy", changes: { "cloudflare.named.originPort": { base: "0123456789abcdef", value: "1" } } }],
    ["a secret passed as a plain change", { ...base, formId: "connection.openai", changes: { "openai.apiKey": { base: "0123456789abcdef", value: "sk-123456789" } } }],
    ["a wrong type", { ...base, changes: { "ast.downloadGrammars": { base: "0123456789abcdef", value: "false" } } }],
    ["an enum value that is not offered", { ...base, formId: "connection.named", changes: { "cloudflare.named.authMode": { base: "0123456789abcdef", value: "both" } } }],
    ["a scope that is not offered", { ...base, formId: "connection.named", changes: { "cloudflare.named.scopes": { base: "0123456789abcdef", value: ["read", "root"] } } }],
    ["a nested object value", { ...base, changes: { "ast.downloadGrammars": { base: "0123456789abcdef", value: { a: 1 } } } }],
    ["a missing revision", { ...base, revision: undefined }],
    ["an empty revision", { ...base, revision: "" }],
    ["a missing mode", { ...base, mode: undefined }],
    ["an extra top-level key", { ...base, command: "workbench.action.reloadWindow" }],
    ["an extra key in a change", { ...base, changes: { "ast.downloadGrammars": { base: "0123456789abcdef", value: false, key: "codemcp.x" } } }],
    ["a bad base revision", { ...base, changes: { "ast.downloadGrammars": { base: "not-a-rev", value: false } } }],
    ["no change at all", { ...base, changes: {} }],
    ["an oversized string", { ...base, formId: "connection.openai", changes: { "openai.tunnelId": { base: "0123456789abcdef", value: "x".repeat(500) } } }],
    ["an oversized list", { ...base, formId: "connection.named", changes: { "cloudflare.named.allowedCallers": { base: "0123456789abcdef", value: Array.from({ length: 500 }, () => "a@b.c") } } }],
    ["a malformed secret operation", { ...base, formId: "connection.openai", changes: {}, secrets: { "openai.apiKey": { op: "wipe", base: "0123456789abcdef" } } }],
    ["a delete that carries a value", { ...base, formId: "connection.openai", changes: {}, secrets: { "openai.apiKey": { op: "delete", value: "x", base: "0123456789abcdef" } } }],
    ["an empty replacement", { ...base, formId: "connection.openai", changes: {}, secrets: { "openai.apiKey": { op: "replace", value: "", base: "0123456789abcdef" } } }],
    ["a secret operation on a plain field", { ...base, secrets: { "ast.downloadGrammars": { op: "delete", base: "0123456789abcdef" } } }],
    ["a command id", { type: "form.submit", command: "workbench.action.openSettings" }],
  ])("drops %s", (_name, msg) => {
    expect(decodeWebviewMessage(msg)).toBeUndefined();
    if (typeof msg === "object") expect(decodeFormSubmit(msg)).toBeUndefined();
  });
  it("keeps the older message kinds exactly as they were", () => {
    expect(decodeWebviewMessage({ type: "ready" })).toEqual({ type: "ready" });
    expect(decodeWebviewMessage({ type: "navigate", route: "authentication" })).toEqual({ type: "navigate", route: "authentication" });
    expect(decodeWebviewMessage({ type: "navigate", route: "elsewhere" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "action", action: "workbench.action.reloadWindow" })).toBeUndefined();
  });
  it("accepts a replacement only for a declared secret field", () => {
    const m = decodeWebviewMessage({ ...base, formId: "connection.openai", changes: {}, secrets: { "openai.apiKey": { op: "replace", value: "sk-1234567890", base: "0123456789abcdef" } } });
    expect(m).toMatchObject({ type: "form.submit", secrets: { "openai.apiKey": { op: "replace" } } });
  });
  it("has a registry in which every select and multiselect value is a known option", () => {
    for (const f of FIELDS) if (f.kind === "select" || f.kind === "multiselect") expect((f.options ?? []).length).toBeGreaterThan(0);
    expect(FIELD_BY_ID.get("cloudflare.named.scopes")!.options!.map((o) => o.value)).toEqual(["read", "write", "execute", "network", "control"]);
  });
});

describe("terminal management settings", () => {
  it("the form edits exactly the keys the terminal manager reads, with the manager's defaults and limits, and the manifest agrees", async () => {
    const { DEFAULT_TERMINAL_SETTINGS, REVEAL_POLICIES, TERMINAL_LIMITS, readTerminalSettings } = await import("../src/workspace/terminal-manager.js");
    const form = FORMS.find((f) => f.id === "settings.terminal")!;
    const fields = form.fields.map((id) => FIELD_BY_ID.get(id)!);
    // Reading what the form stores by default gives the manager's defaults and no problem.
    const defaults = new Map(fields.map((f) => [(f.storage as { key: string }).key, (f.storage as { default: unknown }).default]));
    const read = readTerminalSettings(<T>(key: string, fallback: T): T => (defaults.has(key) ? (defaults.get(key) as T) : fallback));
    expect(read.problems).toEqual([]);
    expect(read.settings).toEqual(DEFAULT_TERMINAL_SETTINGS);
    expect([...defaults.keys()].sort()).toEqual(["terminal.cleanup.enabled", "terminal.cleanup.failureTtlMinutes", "terminal.cleanup.maxCompleted", "terminal.cleanup.onDeactivate", "terminal.cleanup.successTtlMinutes", "terminal.reveal"]);
    // The form bounds equal the manager's, so a value the form accepts is never ignored by the reader.
    const num = (id: string) => FIELD_BY_ID.get(id)!;
    expect([num("terminal.cleanup.maxCompleted").min, num("terminal.cleanup.maxCompleted").max]).toEqual([TERMINAL_LIMITS.maxCompleted.min, TERMINAL_LIMITS.maxCompleted.max]);
    expect([num("terminal.cleanup.failureTtlMinutes").min, num("terminal.cleanup.failureTtlMinutes").max]).toEqual([TERMINAL_LIMITS.failureTtlMinutes.min, TERMINAL_LIMITS.failureTtlMinutes.max]);
    expect(FIELD_BY_ID.get("terminal.reveal")!.options!.map((o) => o.value)).toEqual([...REVEAL_POLICIES]);
    const m = props["codemcp.terminal.cleanup.maxCompleted"] as unknown as { minimum: number; maximum: number };
    expect([m.minimum, m.maximum]).toEqual([TERMINAL_LIMITS.maxCompleted.min, TERMINAL_LIMITS.maxCompleted.max]);
    expect((props["codemcp.terminal.reveal"] as unknown as { enum: string[] }).enum).toEqual([...REVEAL_POLICIES]);
  });
});

describe("the page may ask for a path dialog only for a path field", () => {
  it("accepts a pick for a path field and drops any other field, form or extra key", () => {
    expect(decodeWebviewMessage({ type: "form.pick", formId: "managed.config", fieldId: "managed.userDataDir" })).toEqual({ type: "form.pick", formId: "managed.config", fieldId: "managed.userDataDir" });
    expect(decodeWebviewMessage({ type: "form.pick", formId: "managed.config", fieldId: "managed.connectorName" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "form.pick", formId: "managed.config", fieldId: "managed.maxAgents" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "form.pick", formId: "nope", fieldId: "managed.userDataDir" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "form.pick", formId: "managed.config", fieldId: "managed.userDataDir", path: "C:/x" })).toBeUndefined();
  });
});
