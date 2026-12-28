import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import type { UiState } from "../src/ui/models.js";
import { copyUrl, deleteClient, deleteRevokedGrant, disableOAuth, enableOAuth, reviewPending, revokeAll, revokeGrant, setPublicUrl, showClients, switchIngress, testConnection, type OAuthFlowDeps, type OAuthFlowUi } from "../src/ui/oauth-flow.js";
import { parseGrantPage, parseOAuthStatus, validatePublicUrl, type LocalAuth, type OAuthStatus } from "../src/ui/oauth.js";
import { GRANT, STATUS } from "./support/oauth.js";
import { info, snap, state } from "./support/ui-state.js";

/** Test double: a scripted gateway and editor UI that record every call, so what was and was not asked can be asserted. */
function rig(over: { status?: Record<string, unknown> | undefined; localAuth?: LocalAuth; grants?: unknown[]; clients?: unknown[]; pending?: { consentId: string; client: string; remainingText: string; open: boolean }[] } = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const said: string[] = [];
  const asked: { kind: string; title: string; detail: string }[] = [];
  const script = { confirm: true, input: undefined as string | undefined, port: "8790" as string | undefined, choice: undefined as string | undefined, gatewayError: undefined as ((m: string, p: Record<string, unknown>) => Error | undefined) | undefined };
  const facts = {
    oauth: "status" in over ? (over.status ? parseOAuthStatus(over.status) : undefined) : parseOAuthStatus(STATUS),
    localAuth: over.localAuth ?? "bearer",
    grants: over.grants ?? [GRANT],
  };
  const copied: string[] = [];
  const tests: unknown[] = [];
  const reviewed: string[] = [];
  const clients = over.clients ?? [{ clientId: "cm_app_abc123", name: "Gemini", redirectUris: ["https://gemini.example/cb"], createdMs: 1 }];
  const ui: OAuthFlowUi = {
    choose: async (title, _p, items) => { asked.push({ kind: "choose", title, detail: items.map((i) => i.label).join("|") }); return script.choice as never; },
    confirm: async (title, detail, button) => { asked.push({ kind: "confirm", title, detail: `${detail} [${button}]` }); return script.confirm; },
    input: async (o) => { asked.push({ kind: "input", title: o.title, detail: `${o.prompt} [${o.value ?? ""}]` }); if (o.title.includes("port")) return script.port; if (script.input !== undefined) { const bad = o.validate(script.input); if (bad) return undefined; } return script.input; },
    info: (m) => said.push(`info: ${m}`),
    warn: (m) => said.push(`warn: ${m}`),
    copy: async (t) => { copied.push(t); },
  };
  const d: OAuthFlowDeps = {
    gateway: async (m, p) => {
      calls.push([m, p]);
      const e = script.gatewayError?.(m, p);
      if (e) throw e;
      if (m === "oauth.grants") { const at = Number(p["offset"]); return { grants: facts.grants.slice(at, at + Number(p["limit"])), total: facts.grants.length }; }
      if (m === "oauth.revoke") return { revoked: true };
      if (m === "oauth.clients") return { clients };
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
    state: (): UiState => state({ snapshot: snap(), info: info({ localAuth: facts.localAuth }), oauth: facts.oauth, oauthGrants: parseGrantPage({ grants: facts.grants, total: facts.grants.length }, 0) }),
    refresh: async () => undefined,
    setTest: (r) => { tests.push(r); },
    consents: { pending: () => over.pending ?? [], review: (id) => { reviewed.push(id); return true; } },
    now: () => 10_000_000,
  };
  return { d, calls, said, asked, script, copied, tests, reviewed, facts, methods: () => calls.map((c) => c[0]) };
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
  it("asks before handing the person's own address back to CodeMCP, because every client loses access", async () => {
    const r = rig();
    r.script.input = "";
    r.script.confirm = false;
    await setPublicUrl(r.d);
    expect(r.asked.at(-1)!.detail).toMatch(/2 authorized clients will stop working/);
    expect(r.calls).toEqual([]);
    r.script.confirm = true;
    await setPublicUrl(r.d);
    expect(r.calls).toEqual([["oauth.configure", { enabled: true, publicUrl: null, confirmIssuerChange: true }]]);
    expect(r.said.join(" ")).toMatch(/chooses the OAuth address/);
    const off = rig({ status: { ...STATUS, enabled: false, state: "not_configured" } });
    off.script.input = "";
    await setPublicUrl(off.d);
    expect(off.asked.filter((a) => a.kind === "confirm")).toEqual([]);
  });
  it("offers only the person's own address again, never a tunnel's, and refuses a Quick Tunnel address", async () => {
    const quick = "https://odd-name.trycloudflare.com";
    const r = rig({ status: { ...STATUS, ingress: "quick", issuer: quick, mcpUrl: `${quick}/mcp` } });
    r.script.input = quick;
    await setPublicUrl(r.d);
    expect(r.asked[0]!.detail).toMatch(/\[\]$/);
    expect(r.calls).toEqual([]);
    expect(validatePublicUrl(quick)).toMatchObject({ ok: false, reason: expect.stringMatching(/Quick Tunnel/) });
    const own = rig();
    await setPublicUrl(own.d);
    expect(own.asked[0]!.detail).toContain("[https://mcp.example.com]");
  });
  it("lets the person move the local port their proxy forwards to", async () => {
    const r = rig();
    r.script.input = "https://mcp.example.com";
    r.script.port = "9000";
    await setPublicUrl(r.d);
    expect(r.asked[1]!.detail).toContain("[8790]");
    expect(r.calls).toEqual([["oauth.configure", { enabled: true, publicUrl: "https://mcp.example.com", port: 9000 }]]);
    for (const port of ["80", "70000", "x", undefined]) {
      const no = rig();
      no.script.input = "https://mcp.example.com";
      no.script.port = port;
      await setPublicUrl(no.d);
      expect(no.calls).toEqual([]);
    }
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

describe("disable", () => {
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
  it("points at the other method instead of leaving no way in", async () => {
    const r = rig();
    r.script.gatewayError = (m) => (m === "oauth.configure" ? new Error("method_required: turn Bearer on first") : undefined);
    await expect(disableOAuth(r.d)).resolves.toBe(false);
    expect(r.said).toEqual(["warn: Choose at least one method while authentication is required."]);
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
  it("finds a client beyond the newest hundred", async () => {
    const r = rig({ grants: Array.from({ length: 101 }, (_, i) => ({ ...GRANT, id: `g-${i}`, clientDisplay: `Client ${i}` })) });
    await revokeGrant(r.d, "g-100");
    expect(r.asked[0]!.title).toBe("Revoke Client 100?");
    expect(r.calls.at(-1)).toEqual(["oauth.revoke", { grantId: "g-100" }]);
    expect(r.said.at(-1)).toMatch(/^info: Revoked/);
  });
  it("never says a client was revoked when the gateway could not save it or did not find it", async () => {
    const r = rig();
    r.script.gatewayError = (m) => (m.startsWith("oauth.revoke") ? new Error("storage: could not be saved") : undefined);
    await revokeGrant(r.d, "g-1");
    await revokeAll(r.d);
    expect(r.said).toHaveLength(2);
    for (const line of r.said) expect(line).toMatch(/^warn: Access is cut off now, but this could not be saved/);
    const gone = rig();
    const ask = gone.d.gateway;
    gone.d.gateway = async (m, p) => (m === "oauth.revoke" ? { revoked: false } : ask(m, p));
    await revokeGrant(gone.d, "g-1");
    expect(gone.said).toEqual(["warn: That client is no longer in the list."]);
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

describe("turning OAuth on from no authentication", () => {
  it("restores no authentication when OAuth could not be turned on", async () => {
    const r = rig({ status: { ...STATUS, enabled: false, state: "not_configured" }, localAuth: "none" });
    r.script.gatewayError = (m) => (m === "oauth.configure" ? new Error("nope") : undefined);
    await expect(enableOAuth(r.d)).rejects.toThrow("nope");
    expect(r.calls.map(([m, p]) => [m, p["mode"] ?? p["enabled"]])).toEqual([["ingress.setLocalAuth", "bearer"], ["oauth.configure", true], ["ingress.setLocalAuth", "none"]]);
    expect(r.facts.localAuth).toBe("none");
  });
});
