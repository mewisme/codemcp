import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import type { UiState } from "../src/ui/models.js";
import { copyUrl, createClient, deleteClient, deleteRevokedGrant, disableOAuth, enableOAuth, reviewPending, revokeAll, revokeGrant, setMode, setPublicUrl, showClients, switchIngress, testConnection, type OAuthFlowDeps, type OAuthFlowUi } from "../src/ui/oauth-flow.js";
import { parseGrantPage, parseOAuthStatus, type AuthChange, type LocalAuth, type OAuthStatus } from "../src/ui/oauth.js";
import { GRANT, STATUS } from "./support/oauth.js";
import { parseRedirectUris } from "../src/ui/oauth-flow.js";
import { info, snap, state } from "./support/ui-state.js";

/** Test double: a scripted gateway and editor UI that record every call, so what was and was not asked can be asserted. */
function rig(over: { status?: Record<string, unknown> | undefined; localAuth?: LocalAuth; grants?: unknown[]; clients?: unknown[]; pending?: { consentId: string; client: string; remainingText: string; open: boolean }[] } = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const said: string[] = [];
  const asked: { kind: string; title: string; detail: string }[] = [];
  const script = { confirm: true, input: undefined as string | undefined, choice: undefined as string | undefined, gatewayError: undefined as ((m: string, p: Record<string, unknown>) => Error | undefined) | undefined };
  const facts = {
    oauth: "status" in over ? (over.status ? parseOAuthStatus(over.status) : undefined) : parseOAuthStatus(STATUS),
    localAuth: over.localAuth ?? "bearer",
    grants: over.grants ?? [GRANT],
  };
  const copied: string[] = [];
  const tests: unknown[] = [];
  let authChange: AuthChange | undefined;
  const changes: (AuthChange | undefined)[] = [];
  const reviewed: string[] = [];
  const revealed: { title: string; detail: string; copies: { label: string; text: string }[] }[] = [];
  const clients = over.clients ?? [{ clientId: "cm_app_abc123", name: "Gemini", redirectUris: ["https://gemini.example/cb"], createdMs: 1 }];
  const ui: OAuthFlowUi = {
    reveal: async (title, detail, copies) => { revealed.push({ title, detail, copies }); },
    choose: async (title, _p, items) => { asked.push({ kind: "choose", title, detail: items.map((i) => i.label).join("|") }); return script.choice as never; },
    confirm: async (title, detail, button) => { asked.push({ kind: "confirm", title, detail: `${detail} [${button}]` }); return script.confirm; },
    input: async (o) => { asked.push({ kind: "input", title: o.title, detail: o.prompt }); if (script.input !== undefined) { const bad = o.validate(script.input); if (bad) return undefined; } return script.input; },
    info: (m) => said.push(`info: ${m}`),
    warn: (m) => said.push(`warn: ${m}`),
    copy: async (t) => { copied.push(t); },
  };
  const d: OAuthFlowDeps = {
    gateway: async (m, p) => {
      calls.push([m, p]);
      const e = script.gatewayError?.(m, p);
      if (e) throw e;
      if (m === "oauth.grants") return { grants: facts.grants, total: facts.grants.length };
      if (m === "oauth.clients") return { clients };
      if (m === "oauth.clientCreate") return { client: { clientId: "cm_app_new", name: p["name"], redirectUris: p["redirectUris"], createdMs: 2 }, clientSecret: "SECRET_VALUE_123" };
      if (m === "oauth.clientDelete") return { deleted: true, revoked: 2 };
      if (m === "oauth.deleteRevoked") return { deleted: true };
      if (m === "oauth.test") return { ok: false, checks: [{ id: "metadata.reachable", ok: false, detail: "HTTP 502" }] };
      if (m === "oauth.configure") {
        const base = facts.oauth ?? (parseOAuthStatus({ ...STATUS, enabled: false, state: "not_configured", issuer: "", mcpUrl: "", grants: { active: 0, total: 0 } }) as OAuthStatus);
        facts.oauth = { ...base, enabled: p["enabled"] === true, ...(typeof p["publicUrl"] === "string" ? { issuer: p["publicUrl"], mcpUrl: `${p["publicUrl"]}/mcp` } : {}), state: p["enabled"] === true ? "ready" : "not_configured" };
      }
      if (m === "ingress.setLocalAuth") facts.localAuth = p["mode"] === "none" ? "none" : "bearer";
      return {};
    },
    ui,
    state: (): UiState => state({ snapshot: snap(), info: info({ localAuth: facts.localAuth }), oauth: facts.oauth, authChange, oauthGrants: parseGrantPage({ grants: facts.grants, total: facts.grants.length }, 0) }),
    refresh: async () => undefined,
    setTest: (r) => { tests.push(r); },
    setAuthChange: (c) => { authChange = c; changes.push(c); },
    consents: { pending: () => over.pending ?? [], review: (id) => { reviewed.push(id); return true; } },
    now: () => 10_000_000,
  };
  return { d, changes, calls, said, asked, script, copied, tests, reviewed, revealed, facts, methods: () => calls.map((c) => c[0]) };
}

describe("enable and URL", () => {
  it("turns OAuth on without asking for an address and says how it is published", async () => {
    const quick = { ...STATUS, enabled: true, ingress: "quick", issuer: "https://odd-name.trycloudflare.com", mcpUrl: "https://odd-name.trycloudflare.com/mcp" };
    const r = rig({ status: { ...quick, enabled: false, state: "not_configured", ingress: "auto", issuer: null, mcpUrl: null } });
    await enableOAuth(r.d);
    expect(r.calls).toEqual([["oauth.configure", { enabled: true }]]);
    expect(r.asked.filter((a) => a.kind === "input")).toEqual([]);
    const m = rig({ status: { ...STATUS, enabled: false, state: "not_configured", ingress: "named" } });
    await enableOAuth(m.d);
    expect(m.said.join(" ")).toMatch(/Named Tunnel/);
  });
  it("turns OAuth on without asking again when a URL is already configured", async () => {
    const r = rig({ status: { ...STATUS, enabled: false, state: "not_configured" } });
    await enableOAuth(r.d);
    expect(r.asked.filter((a) => a.kind === "input")).toEqual([]);
    expect(r.calls).toEqual([["oauth.configure", { enabled: true }]]);
  });
  it("tightens no-authentication back to a bearer token before it turns OAuth on", async () => {
    const r = rig({ localAuth: "none", status: { ...STATUS, enabled: false, state: "not_configured" } });
    await enableOAuth(r.d);
    expect(r.methods()).toEqual(["ingress.setLocalAuth", "oauth.configure"]);
    expect(r.calls[0]![1]).toEqual({ mode: "bearer" });
  });
  it("says a changed URL invalidates every grant before asking, and sends the confirmation only after Yes", async () => {
    const r = rig();
    r.script.input = "https://other.example.com";
    r.script.confirm = false;
    await setPublicUrl(r.d);
    expect(r.calls).toEqual([]);
    expect(r.asked.find((a) => a.kind === "confirm")!.detail).toMatch(/Every authorized client stops working/);
    expect(r.asked.find((a) => a.kind === "confirm")!.detail).toMatch(/2 authorized clients will stop working/);
    r.script.confirm = true;
    await setPublicUrl(r.d);
    expect(r.calls).toEqual([["oauth.configure", { enabled: true, publicUrl: "https://other.example.com", confirmIssuerChange: true }]]);
  });
  it("an empty answer hands the address back to CodeMCP", async () => {
    const r = rig();
    r.script.input = "";
    await setPublicUrl(r.d);
    expect(r.calls).toEqual([["oauth.configure", { enabled: true, publicUrl: null }]]);
    expect(r.said.join(" ")).toMatch(/chooses the OAuth address/);
  });
  it("does not ask for confirmation when the origin did not change", async () => {
    const r = rig();
    r.script.input = "https://mcp.example.com";
    await setPublicUrl(r.d);
    expect(r.asked.filter((a) => a.kind === "confirm")).toEqual([]);
    expect(r.calls[0]![1]).toEqual({ enabled: true, publicUrl: "https://mcp.example.com" });
  });
  it("answers a gateway that asks for the issuer confirmation itself, once", async () => {
    const r = rig({ status: { ...STATUS, enabled: false, state: "not_configured", issuer: null, mcpUrl: null } });
    let n = 0;
    r.script.gatewayError = (m, p) => (m === "oauth.configure" && p["confirmIssuerChange"] !== true && n++ === 0 ? new ProtocolError("InvalidRequest", "the issuer changed: confirmIssuerChange is required") : undefined);
    await enableOAuth(r.d);
    expect(r.calls.map((c) => c[1])).toEqual([{ enabled: true }, { enabled: true, confirmIssuerChange: true }]);
  });
  it("surfaces any other gateway failure instead of hiding it", async () => {
    const r = rig({ status: { ...STATUS, enabled: false, state: "not_configured" } });
    r.script.gatewayError = () => new ProtocolError("InvalidRequest", "port in use");
    await expect(enableOAuth(r.d)).rejects.toThrow(/port in use/);
  });
});

describe("switching the OAuth address", () => {
  const both = { ...STATUS, ingress: "named", available: ["named", "quick"] };
  it("says the address changes, and moves to the other tunnel only after Yes", async () => {
    const r = rig({ status: both });
    r.script.confirm = false;
    await switchIngress(r.d);
    expect(r.calls).toEqual([]);
    expect(r.asked.find((a) => a.kind === "confirm")!.detail).toMatch(/every authorized client stops working/);
    r.script.confirm = true;
    await switchIngress(r.d);
    expect(r.calls).toEqual([["oauth.configure", { enabled: true, ingress: "quick", confirmIssuerChange: true }]]);
    const back = rig({ status: { ...both, ingress: "quick" } });
    await switchIngress(back.d);
    expect(back.calls).toEqual([["oauth.configure", { enabled: true, ingress: "named", confirmIssuerChange: true }]]);
  });
  it("does nothing when there is no Named Tunnel in OAuth mode to switch to, or OAuth is off", async () => {
    const one = rig({ status: { ...STATUS, ingress: "quick", available: ["quick"] } });
    await switchIngress(one.d);
    expect(one.calls).toEqual([]);
    const off = rig({ status: { ...both, enabled: false } });
    await switchIngress(off.d);
    expect(off.calls).toEqual([]);
  });
});

describe("disable and modes", () => {
  it("asks before turning OAuth off and never says it falls back to anything", async () => {
    const r = rig();
    r.script.confirm = false;
    expect(await disableOAuth(r.d)).toBe(false);
    expect(r.calls).toEqual([]);
    expect(r.asked[0]!.detail).toMatch(/never switches to a bearer token or to no authentication/);
    r.script.confirm = true;
    await disableOAuth(r.d);
    expect(r.calls).toEqual([["oauth.configure", { enabled: false }]]);
  });
  it("needs an explicit confirmation with the risk text for No authentication, and acknowledges it to the gateway", async () => {
    const r = rig({ status: { ...STATUS, enabled: false, state: "not_configured" } });
    r.script.confirm = false;
    await setMode(r.d, "none");
    expect(r.calls).toEqual([]);
    expect(r.asked[0]!.detail).toMatch(/Any program or web page that can reach 127\.0\.0\.1/);
    r.script.confirm = true;
    await setMode(r.d, "none");
    expect(r.calls).toEqual([["ingress.setLocalAuth", { mode: "none", acknowledge: true }]]);
    expect(r.said.at(-1)).toMatch(/^warn: .*local development only/);
  });
  it("refuses to ask for No authentication while OAuth is on", async () => {
    const r = rig();
    await setMode(r.d, "none");
    expect(r.calls).toEqual([]);
    expect(r.said.join(" ")).toMatch(/Turn OAuth off first/);
  });
  it("returns to a bearer token from no authentication and, when OAuth is on, asks before turning it off", async () => {
    const r = rig({ localAuth: "none", status: { ...STATUS, enabled: false, state: "not_configured" } });
    await setMode(r.d, "bearer");
    expect(r.calls).toEqual([["ingress.setLocalAuth", { mode: "bearer" }]]);
    const on = rig();
    on.script.confirm = false;
    await setMode(on.d, "bearer");
    expect(on.calls).toEqual([]);
    on.script.confirm = true;
    await setMode(on.d, "bearer");
    expect(on.calls).toEqual([["oauth.configure", { enabled: false }]]);
  });
});

describe("copy and test", () => {
  it("copies the MCP URL exactly, and only when the state is ready or awaiting approval", async () => {
    const ok = rig();
    await copyUrl(ok.d);
    expect(ok.copied).toEqual(["https://mcp.example.com/mcp"]);
    const waiting = rig({ status: { ...STATUS, state: "awaiting_approval", pendingConsents: 1 } });
    await copyUrl(waiting.d);
    expect(waiting.copied).toHaveLength(1);
    for (const status of [{ ...STATUS, state: "unreachable" }, { ...STATUS, state: "starting" }, { ...STATUS, enabled: false, state: "not_configured" }, { ...STATUS, state: "error" }, undefined]) {
      const r = rig({ status });
      await copyUrl(r.d);
      expect(r.copied).toEqual([]);
      expect(r.said[0]).toMatch(/^warn: The OAuth MCP URL cannot be copied yet/);
    }
  });
  it("renders the self-test as words and keeps it with the facts, never as raw JSON", async () => {
    const r = rig();
    await testConnection(r.d);
    expect(r.tests).toEqual([{ ok: false, checks: [{ id: "metadata.reachable", ok: false, detail: "HTTP 502", key: "", params: {} }] }]);
    expect(r.said[0]).toMatch(/^warn: OAuth test failed: metadata reachable/);
    const off = rig({ status: { ...STATUS, enabled: false, state: "not_configured" } });
    await testConnection(off.d);
    expect(off.methods()).toEqual([]);
  });
});

describe("authorized clients", () => {
  it("confirms by name before revoking one, and does nothing on Cancel", async () => {
    const r = rig();
    r.script.confirm = false;
    await revokeGrant(r.d, "g-1");
    expect(r.methods()).toEqual(["oauth.grants"]);
    expect(r.asked[0]!.title).toBe("Revoke Acme?");
    r.script.confirm = true;
    await revokeGrant(r.d, "g-1");
    expect(r.calls.at(-1)).toEqual(["oauth.revoke", { grantId: "g-1" }]);
  });
  it("refuses an id of the wrong shape and tells when the client is gone", async () => {
    const r = rig();
    await expect(revokeGrant(r.d, "../x")).rejects.toThrow(ProtocolError);
    await revokeGrant(r.d, "gone");
    expect(r.said[0]).toMatch(/no longer in the list/);
    expect(r.methods()).not.toContain("oauth.revoke");
  });
  it("deletes only revoked grants after explicit confirmation, never active or stale ones", async () => {
    const r = rig({ grants: [GRANT, { ...GRANT, id: "g-2", status: "revoked", clientDisplay: "Gone" }] });
    await deleteRevokedGrant(r.d, "g-1");
    expect(r.calls).toEqual([]);
    expect(r.said.join(" ")).toContain("Only revoked clients");
    await deleteRevokedGrant(r.d, "g-2");
    expect(r.asked.at(-1)?.title).toContain("Gone");
    expect(r.calls).toEqual([["oauth.deleteRevoked", { grantId: "g-2" }]]);
    const cancel = rig({ grants: [{ ...GRANT, status: "revoked" }] });
    cancel.script.confirm = false;
    await deleteRevokedGrant(cancel.d, "g-1");
    expect(cancel.calls).toEqual([]);
    await expect(deleteRevokedGrant(cancel.d, "../etc")).rejects.toThrow(ProtocolError);
  });

  it("revokes everything only after the count and the consequence were shown", async () => {
    const r = rig();
    r.script.confirm = false;
    await revokeAll(r.d);
    expect(r.calls).toEqual([]);
    expect(r.asked[0]!.detail).toMatch(/1 client stops working immediately/);
    r.script.confirm = true;
    await revokeAll(r.d);
    expect(r.calls).toEqual([["oauth.revokeAll", {}]]);
    const none = rig({ status: { ...STATUS, grants: { active: 0, total: 1 } } });
    await revokeAll(none.d);
    expect(none.calls).toEqual([]);
  });
  it("lists clients in a Quick Pick and offers revoke only for active ones", async () => {
    const r = rig({ grants: [GRANT, { ...GRANT, id: "g-2", clientDisplay: "Old", status: "revoked" }] });
    await showClients(r.d);
    expect(r.asked[0]!.detail).toContain("Acme");
    expect(r.asked[0]!.detail).toContain("Revoke all");
    r.script.choice = "g-2";
    await showClients(r.d);
    expect(r.methods().filter((m) => m === "oauth.revoke")).toEqual([]);
    expect(r.said.at(-1)).toMatch(/Old is revoked\. Run its connect flow again/);
    const empty = rig({ grants: [] });
    await showClients(empty.d);
    expect(empty.said[0]).toMatch(/No MCP client is authorized/);
  });
  it("shows only the first parsed page (hostile rows are dropped before the list)", () => {
    expect(parseGrantPage({ grants: [GRANT, { ...GRANT, id: "../etc" }], total: 2 }, 0)?.grants).toHaveLength(1);
  });
});

describe("connector clients", () => {
  it("asks a name and the redirect URI, then shows id and secret once with a Copy button each", async () => {
    const r = rig();
    const inputs: (string | undefined)[] = ["Gemini", "https://gemini.example/cb https://gemini.example/cb2"];
    r.d.ui.input = async (o) => { r.asked.push({ kind: "input", title: o.title, detail: o.prompt }); const v = inputs.shift(); if (v !== undefined && o.validate(v)) return undefined; return v; };
    await createClient(r.d);
    expect(r.calls).toEqual([["oauth.clientCreate", { name: "Gemini", redirectUris: ["https://gemini.example/cb", "https://gemini.example/cb2"] }]]);
    expect(r.revealed).toHaveLength(1);
    expect(r.revealed[0]!.detail).toMatch(/shown only now/);
    expect(r.revealed[0]!.detail).not.toContain("SECRET_VALUE_123");
    expect(r.revealed[0]!.copies).toEqual([{ label: "Copy client ID", text: "cm_app_new" }, { label: "Copy secret", text: "SECRET_VALUE_123" }]);
    // nothing else saw the secret: no info/warn message, no clipboard write, no state, no refresh payload
    expect(r.said.join("\n")).not.toContain("SECRET_VALUE_123");
    expect(r.copied).toEqual([]);
    expect(JSON.stringify(r.d.state())).not.toContain("SECRET_VALUE_123");
  });
  it("does not suggest a connector name", async () => {
    const r = rig();
    let seen: string | undefined = "unset";
    r.d.ui.input = async (o) => { seen = o.value; return undefined; };
    await createClient(r.d);
    expect(seen).toBeUndefined();
    expect(r.calls).toEqual([]);
  });
  it("creates nothing when either question is dismissed, and refuses a redirect URI the gateway would refuse", async () => {
    const r = rig();
    let n = 0;
    r.d.ui.input = async () => (n++ === 0 ? "Gemini" : undefined);
    await createClient(r.d);
    expect(r.calls).toEqual([]);
    for (const bad of ["", "http://evil.example/cb", "ftp://x/cb", "not a url", "https://u:p@x.example/cb", "https://x.example/cb#f", Array.from({ length: 11 }, (_, i) => `https://x.example/${i}`).join(" ")]) expect(parseRedirectUris(bad).ok, bad).toBe(false);
    expect(parseRedirectUris("http://127.0.0.1:8080/cb, http://localhost/cb")).toEqual({ ok: true, uris: ["http://127.0.0.1:8080/cb", "http://localhost/cb"] });
  });
  it("surfaces a gateway refusal and shows no secret", async () => {
    const r = rig();
    r.d.ui.input = async (o) => (o.title.includes("redirect") ? "https://x.example/cb" : "Gemini");
    r.script.gatewayError = (m) => (m === "oauth.clientCreate" ? new ProtocolError("InvalidRequest", "invalid redirect URI") : undefined);
    await expect(createClient(r.d)).rejects.toThrow(/invalid redirect URI/);
    expect(r.revealed).toEqual([]);
  });
  it("deletes only after a confirmation naming the client and its consequence; Cancel does nothing", async () => {
    const r = rig();
    r.script.confirm = false;
    await deleteClient(r.d, "cm_app_abc123");
    expect(r.methods()).toEqual(["oauth.clients"]);
    expect(r.asked[0]!.title).toBe("Delete Gemini?");
    expect(r.asked[0]!.detail).toMatch(/stops working immediately/);
    r.script.confirm = true;
    await deleteClient(r.d, "cm_app_abc123");
    expect(r.calls.at(-1)).toEqual(["oauth.clientDelete", { clientId: "cm_app_abc123" }]);
    expect(r.said.at(-1)).toBe("info: Deleted Gemini and revoked 2 connections.");
  });
  it("refuses a malformed id, says when the client is gone, and picks one when no id is given", async () => {
    const r = rig();
    await expect(deleteClient(r.d, "../x")).rejects.toThrow(ProtocolError);
    await deleteClient(r.d, "cm_app_gone");
    expect(r.said[0]).toMatch(/no longer in the list/);
    expect(r.methods()).not.toContain("oauth.clientDelete");
    await deleteClient(r.d);
    expect(r.asked.at(-1)!.kind).toBe("choose");
    expect(r.methods()).not.toContain("oauth.clientDelete");
  });
});

describe("review pending", () => {
  it("says so when nothing waits, opens the only one, and asks which when several wait", async () => {
    const none = rig();
    await reviewPending(none.d);
    expect(none.said[0]).toMatch(/No OAuth connection is waiting/);
    const one = rig({ pending: [{ consentId: "c1", client: "A", remainingText: "1 min", open: true }] });
    await reviewPending(one.d);
    expect(one.reviewed).toEqual(["c1"]);
    const two = rig({ pending: [{ consentId: "c1", client: "A", remainingText: "1 min", open: true }, { consentId: "c2", client: "B", remainingText: "2 min", open: false }] });
    two.script.choice = "c2";
    await reviewPending(two.d);
    expect(two.reviewed).toEqual(["c2"]);
    two.script.choice = undefined;
    await reviewPending(two.d);
    expect(two.reviewed).toEqual(["c2"]);
  });
});

describe("choosing a sign-in method", () => {
  const off = { ...STATUS, enabled: false, state: "not_configured" };

  it("asks before publishing OAuth, keeps the old mark while applying, and changes nothing when declined", async () => {
    const no = rig({ status: off });
    no.script.confirm = false;
    await setMode(no.d, "oauth");
    expect(no.calls).toEqual([]);
    expect(no.changes).toEqual([{ mode: "oauth", from: "bearer", phase: "pending" }, undefined]);

    const yes = rig({ status: off });
    await setMode(yes.d, "oauth");
    expect(yes.asked.filter((a) => a.kind === "confirm")).toHaveLength(1);
    expect(yes.calls).toEqual([["oauth.configure", { enabled: true }]]);
    expect(yes.changes.at(-1)).toBeUndefined();
  });

  it("keeps the failure beside the previous method, and a retry clears it", async () => {
    const r = rig({ status: off });
    r.script.gatewayError = (m) => (m === "oauth.configure" ? new Error("tunnel did not start") : undefined);
    await expect(setMode(r.d, "oauth")).rejects.toThrow("tunnel did not start");
    expect(r.changes.at(-1)).toEqual({ mode: "oauth", phase: "failed", error: "tunnel did not start" });
    r.script.gatewayError = undefined;
    await setMode(r.d, "oauth");
    expect(r.changes.at(-1)).toBeUndefined();
    expect(r.facts.oauth?.enabled).toBe(true);
  });

  it("restores no-authentication when OAuth could not be turned on from it", async () => {
    const r = rig({ status: off, localAuth: "none" });
    r.script.gatewayError = (m) => (m === "oauth.configure" ? new Error("nope") : undefined);
    await expect(setMode(r.d, "oauth")).rejects.toThrow("nope");
    expect(r.calls.map(([m, p]) => [m, p["mode"] ?? p["enabled"]])).toEqual([["ingress.setLocalAuth", "bearer"], ["oauth.configure", true], ["ingress.setLocalAuth", "none"]]);
    expect(r.facts.localAuth).toBe("none");
  });

  it("ignores a second choice while the first is still being applied", async () => {
    const r = rig({ status: off });
    let answer!: (ok: boolean) => void;
    r.d.ui.confirm = () => new Promise<boolean>((resolve) => { answer = resolve; });
    const first = setMode(r.d, "oauth");
    await setMode(r.d, "none");
    answer(false);
    await first;
    expect(r.calls).toEqual([]);
    expect(r.changes).toHaveLength(2);
  });
});
