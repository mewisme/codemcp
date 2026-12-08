import { describe, expect, it } from "vitest";
import { OpenAiTunnel, validateKey, validateTunnelId, type TunnelDeps } from "../src/tunnel.js";
import { toRows, type Snapshot } from "../src/status.js";

// The gateway is replaced by a recording fake whose answers follow the real tunnel.openai.* contract.
function harness(opts: { enabled?: boolean; tunnelId?: string; key?: string | undefined } = {}) {
  const state = { enabled: opts.enabled ?? true, tunnelId: opts.tunnelId ?? "tun_1", key: opts.key as string | undefined, gw: { configured: false } as Record<string, unknown>, calls: [] as { method: string; payload: Record<string, unknown> }[], logs: [] as string[], attached: true };
  const deps: TunnelDeps = {
    secrets: { get: async () => state.key, store: async (v) => void (state.key = v), delete: async () => void (state.key = undefined) },
    settings: { tunnelId: () => state.tunnelId, enabled: () => state.enabled },
    request: async (method, payload) => {
      state.calls.push({ method, payload });
      if (!state.attached) throw new Error("not attached");
      if (method === "tunnel.openai.status") return state.gw;
      if (method === "tunnel.openai.clear") return (state.gw = { configured: false });
      if (method === "tunnel.openai.configure") return (state.gw = { configured: true, tunnelId: payload["tunnelId"], state: "connected", failures: 0, inFlight: 0, completed: 0 });
      throw new Error("unexpected");
    },
    sleep: async () => undefined,
    log: (l) => state.logs.push(l),
  };
  return { state, tunnel: new OpenAiTunnel(deps) };
}
const methods = (s: { calls: { method: string }[] }) => s.calls.map((c) => c.method.replace("tunnel.openai.", ""));

describe("OpenAiTunnel", () => {
  it("does nothing until enabled, with an ID and a stored key, and says what is missing", async () => {
    const h = harness({ enabled: true, tunnelId: "", key: undefined });
    await h.tunnel.sync();
    expect(methods(h.state)).toEqual(["status"]);
    expect(h.tunnel.view().blocker).toBe("set the tunnel ID");
    h.state.tunnelId = "tun_1";
    await h.tunnel.sync();
    expect(h.tunnel.view().blocker).toBe("store the tunnel API key");
    h.state.enabled = false;
    await h.tunnel.sync();
    expect(h.tunnel.view().blocker).toBeUndefined();
    expect(h.state.calls.some((c) => c.method.endsWith("configure"))).toBe(false);
  });

  it("sends the stored key to the gateway only on configure, and never exposes it in the view or logs", async () => {
    const h = harness({ key: "sk-verysecretkey-123" });
    await h.tunnel.sync();
    const cfg = h.state.calls.find((c) => c.method === "tunnel.openai.configure")!;
    expect(cfg.payload).toEqual({ tunnelId: "tun_1", apiKey: "sk-verysecretkey-123" });
    expect(JSON.stringify(h.tunnel.view())).not.toContain("verysecret");
    expect(h.state.logs.join("\n")).not.toContain("verysecret");
    expect(h.tunnel.view()).toMatchObject({ state: "connected", hasCredential: true, enabled: true });
  });

  it("is idempotent across windows: an attach does not restart a healthy tunnel with the same ID", async () => {
    const h = harness({ key: "sk-verysecretkey-123" });
    await h.tunnel.sync();
    h.state.calls.length = 0;
    await h.tunnel.sync();
    await h.tunnel.sync();
    expect(methods(h.state)).toEqual(["status", "status"]);
  });

  it("does not retry rejected credentials on every attach, but an explicit new key does", async () => {
    const h = harness({ key: "sk-badbadbadbad" });
    await h.tunnel.sync();
    h.state.gw = { configured: true, tunnelId: "tun_1", state: "authFailed", rejectedStatus: 401 };
    h.state.calls.length = 0;
    await h.tunnel.sync();
    expect(methods(h.state)).toEqual(["status"]);
    expect(h.tunnel.view()).toMatchObject({ state: "authFailed", rejectedStatus: 401 });
    await h.tunnel.setCredential("  sk-newnewnewnew  ");
    expect(h.state.key).toBe("sk-newnewnewnew");
    expect(methods(h.state)).toContain("configure");
  });

  it("changing the tunnel ID replaces the connection; removing the key or disabling clears it", async () => {
    const h = harness({ key: "sk-verysecretkey-123" });
    await h.tunnel.sync();
    h.state.tunnelId = "tun_2";
    await h.tunnel.sync();
    expect(h.state.gw["tunnelId"]).toBe("tun_2");
    await h.tunnel.removeCredential();
    expect(h.state.gw).toEqual({ configured: false });
    expect(h.state.key).toBeUndefined();
  });

  it("reports a missing gateway attachment instead of throwing", async () => {
    const h = harness({ key: "sk-verysecretkey-123" });
    h.state.attached = false;
    await h.tunnel.sync();
    expect(h.tunnel.view().blocker).toBe("not attached to the gateway");
  });

  it("serialises overlapping operations", async () => {
    const h = harness({ key: "sk-verysecretkey-123" });
    await Promise.all([h.tunnel.sync(), h.tunnel.sync(), h.tunnel.sync()]);
    expect(h.state.calls.filter((c) => c.method.endsWith("configure"))).toHaveLength(1);
  });

  it("test() waits for a definite outcome", async () => {
    const h = harness({ key: "sk-verysecretkey-123" });
    expect((await h.tunnel.test(2000)).state).toBe("connected");
  });

  it("validates input", () => {
    for (const bad of ["", "../x", "a/b", "a b", "x".repeat(129)]) expect(validateTunnelId(bad), bad).toBeDefined();
    expect(validateTunnelId("tun_ab-1")).toBeUndefined();
    for (const bad of ["short", "has space1234", "tab\t12345678", "x".repeat(5000)]) expect(validateKey(bad), bad).toBeDefined();
    expect(validateKey("sk-proj-abcdefgh")).toBeUndefined();
  });

  it("status rows reflect each tunnel state honestly", () => {
    const base = { componentVersion: "0", protocolVersion: 1, windowInstanceId: "w", companion: { state: "connecting" }, link: { state: "connecting" }, coordination: { state: "unknown", role: "none", windows: [], youId: "w" } } as unknown as Snapshot;
    const row = (openai: Snapshot["openai"]) => toRows({ ...base, openai }).find((r) => r.label === "OpenAI tunnel")!;
    const v = { enabled: true, tunnelId: "t", hasCredential: true };
    expect(row({ ...v, enabled: false }).value).toBe("disabled");
    expect(row({ ...v, blocker: "store the tunnel API key" })).toMatchObject({ severity: "warn" });
    expect(row({ ...v, state: "connected", inFlight: 1, completed: 4 }).value).toContain("connected");
    expect(row({ ...v, state: "authFailed", rejectedStatus: 403 })).toMatchObject({ severity: "error" });
    expect(row({ ...v, state: "reconnecting", lastError: "network", nextRetryMs: 4000 }).value).toContain("retry in 4s");
  });
});
