import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import type { UiState } from "../src/ui/models.js";
import { copyUrl, disableOAuth, enableOAuth, reviewPending, revokeAll, revokeGrant, setMode, setPublicUrl, showClients, switchIngress, testConnection, type OAuthFlowDeps, type OAuthFlowUi } from "../src/ui/oauth-flow.js";
import { parseGrantPage, parseOAuthStatus, type LocalAuth, type OAuthStatus } from "../src/ui/oauth.js";
import { GRANT, STATUS } from "./support/oauth.js";
import { info, snap, state } from "./support/ui-state.js";

/** Test double: a scripted gateway and editor UI that record every call, so what was and was not asked can be asserted. */
function rig(over: { status?: Record<string, unknown> | undefined; localAuth?: LocalAuth; grants?: unknown[]; pending?: { consentId: string; client: string; remainingText: string; open: boolean }[] } = {}) {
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
  const reviewed: string[] = [];
  const ui: OAuthFlowUi = {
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
      if (m === "oauth.test") return { ok: false, checks: [{ id: "metadata.reachable", ok: false, detail: "HTTP 502" }] };
      if (m === "oauth.configure") {
        const base = facts.oauth ?? (parseOAuthStatus({ ...STATUS, enabled: false, state: "not_configured", issuer: "", mcpUrl: "", grants: { active: 0, total: 0 } }) as OAuthStatus);
        facts.oauth = { ...base, enabled: p["enabled"] === true, ...(typeof p["publicUrl"] === "string" ? { issuer: p["publicUrl"], mcpUrl: `${p["publicUrl"]}/mcp` } : {}), state: p["enabled"] === true ? "ready" : "not_configured" };
      }
      if (m === "ingress.setLocalAuth") facts.localAuth = p["mode"] === "none" ? "none" : "bearer";
      return {};
    },
    ui,
    state: (): UiState => state({ snapshot: snap(), info: info({ localAuth: facts.localAuth }), oauth: facts.oauth }),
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
    expect(r.tests).toEqual([{ ok: false, checks: [{ id: "metadata.reachable", ok: false, detail: "HTTP 502" }] }]);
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
    expect(r.asked[0]!.detail).toContain("Revoke all…");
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
