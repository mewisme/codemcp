import { describe, expect, it } from "vitest";
import { saveAuthPolicy, type AuthPolicyDeps } from "../src/ui/auth-policy-flow.js";
import { parseAuthPreview, type AuthChoice } from "../src/ui/auth-policy.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";

const snapshot = (over: Record<string, unknown> = {}) => ({
  revision: 3, requireAuth: true, methods: { oauth: true, bearer: true }, offBlockers: [], storageError: null,
  routes: [{ id: "local", configured: true, layer: null, supported: ["bearer"], effective: ["bearer"], issues: [] }],
  ...over,
});
const preview = (over: Record<string, unknown> = {}) => ({ revision: 3, after: snapshot({ revision: 4 }), reduces: true, sessions: { oauth: 2, bearer: 1, anonymous: 0 }, blockers: [], warnings: [], ...over });

function rig(over: { preview?: unknown; confirm?: boolean; applyError?: Error } = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const asked: { title: string; detail: string; button: string }[] = [];
  let refreshed = 0;
  const d: AuthPolicyDeps = {
    gateway: async (method, payload) => {
      calls.push([method, payload]);
      if (method === "auth.preview") return (over.preview ?? preview()) as Record<string, unknown>;
      if (over.applyError) throw over.applyError;
      return snapshot({ revision: 4 });
    },
    confirm: async (title, detail, button) => { asked.push({ title, detail, button }); return over.confirm ?? true; },
    refresh: async () => { refreshed++; },
  };
  const applied = () => calls.filter(([m]) => m === "auth.apply").map(([, p]) => p);
  return { d, calls, asked, applied, refreshed: () => refreshed };
}

const bearerOnly: AuthChoice = { requireAuth: true, oauth: false, bearer: true };
const off: AuthChoice = { requireAuth: false, oauth: false, bearer: true };

describe("saving the authentication switches", () => {
  it("shows what would end, then applies against the previewed revision", async () => {
    const r = rig();
    await expect(saveAuthPolicy(r.d, bearerOnly, 3)).resolves.toEqual({ status: "applied" });
    expect(r.asked[0]!.detail).toContain("2 OAuth, 1 Bearer token, 0 without authentication");
    expect(r.asked[0]!.detail).toContain("Local MCP: Bearer token");
    expect(r.applied()).toEqual([{ ...bearerOnly, revision: 3 }]);
    expect(r.refreshed()).toBe(1);
  });

  it("says how many clients another OAuth address cuts off, and sends that confirmation only then", async () => {
    const r = rig({ preview: preview({ warnings: [{ key: "issuer_changes", params: { grants: 2 } }] }) });
    await saveAuthPolicy(r.d, { ...bearerOnly, oauth: true }, 3);
    expect(r.asked[0]!.detail).toContain("2 authorized clients stop working");
    expect(r.applied()).toEqual([{ ...bearerOnly, oauth: true, revision: 3, confirmIssuerChange: true }]);
  });

  it("applies nothing until the person confirms", async () => {
    const r = rig({ confirm: false });
    await expect(saveAuthPolicy(r.d, bearerOnly, 3)).resolves.toEqual({ status: "declined" });
    expect(r.applied()).toEqual([]);
  });

  it("turns authentication off only after the loopback risk was confirmed, and only then acknowledges it", async () => {
    const no = rig({ confirm: false });
    await saveAuthPolicy(no.d, off, 3);
    expect(no.asked[0]!.detail).toMatch(/127\.0\.0\.1/);
    expect(no.asked[0]!.detail).toMatch(/loopback/);
    expect(no.asked[0]!.button).toBe("Turn off authentication");
    expect(no.applied()).toEqual([]);
    const yes = rig();
    await saveAuthPolicy(yes.d, off, 3);
    expect(yes.applied()).toEqual([{ ...off, revision: 3, acknowledge: true }]);
  });

  it.each([
    [{ preview: preview({ blockers: [{ key: "named_tunnel_configured", params: {} }] }) }, /Remove the Cloudflare Named Tunnel/],
    [{ preview: preview({ blockers: [{ key: "something_new", params: {} }] }) }, /could not read/],
    [{ preview: preview({ revision: 9 }) }, /changed while you were editing/],
  ])("never asks or applies when the preview forbids it", async (over, error) => {
    const r = rig(over);
    const out = await saveAuthPolicy(r.d, off, 3);
    expect(out).toMatchObject({ status: "failed", error: expect.stringMatching(error) });
    expect(r.asked).toEqual([]);
    expect(r.applied()).toEqual([]);
  });

  it("reports a refused apply in words and re-reads the unchanged policy", async () => {
    const r = rig({ applyError: new Error("oauth_failed: the Quick Tunnel did not start") });
    await expect(saveAuthPolicy(r.d, bearerOnly, 3)).resolves.toEqual({ status: "failed", error: "OAuth could not be changed, so nothing was changed: the Quick Tunnel did not start" });
    expect(r.refreshed()).toBe(1);
  });

  it("does not let the page carry the consent or an incomplete choice", () => {
    const message = { type: "auth.save", requireAuth: false, oauth: false, bearer: true, revision: 3 };
    expect(decodeWebviewMessage(message)).toEqual(message);
    expect(decodeWebviewMessage({ ...message, acknowledge: true })).toBeUndefined();
    expect(decodeWebviewMessage({ ...message, requireAuth: "false" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "auth.save", requireAuth: true, revision: 3 })).toBeUndefined();
  });

  it("reads a preview strictly", () => {
    expect(parseAuthPreview(preview({ sessions: { oauth: -1, bearer: 0, anonymous: 0 } }))).toBeUndefined();
    expect(parseAuthPreview(preview({ after: { ...snapshot(), methods: {} } }))).toBeUndefined();
  });
});
