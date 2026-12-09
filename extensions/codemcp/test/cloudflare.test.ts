import { describe, expect, it } from "vitest";
import { CloudflareTunnels, namedBlocker, type NamedSettings } from "../src/ui/cloudflare.js";

const GOOD: NamedSettings = { enabled: true, hostname: "MCP.example.com", teamDomain: "acme.cloudflareaccess.com", audience: "aud", allowedCallers: ["alice@example.com"], scopes: [], originPort: 8788, cloudflaredPath: "C:/cf/cloudflared.exe", cloudflaredSha256: "", allowedOrigins: [] };

function harness(over: Partial<NamedSettings> = {}, token: string | undefined = "TUNNEL-TOKEN-SECRET") {
  const st = { settings: { ...GOOD, ...over }, token: token as string | undefined, calls: [] as { method: string; payload: Record<string, unknown> }[], gw: { named: { configured: false }, quick: { configured: false } } as Record<string, unknown>, logs: [] as string[] };
  const t = new CloudflareTunnels({
    secrets: { get: async () => st.token, store: async (v) => void (st.token = v), delete: async () => void (st.token = undefined) },
    settings: () => st.settings,
    request: async (method, payload) => {
      st.calls.push({ method, payload });
      if (method === "tunnel.cloudflare.configure") {
        st.gw = { ...st.gw, named: { configured: true, state: "starting", restarts: 0, detail: { hostname: String(payload["hostname"]).toLowerCase(), originPort: payload["originPort"], scopes: (payload["scopes"] as string[]).length ? payload["scopes"] : ["read"], allowedCallers: (payload["allowed"] as string[]).length } } };
      } else if (method === "tunnel.cloudflare.stop") {
        st.gw = { ...st.gw, [payload["mode"] as string]: { configured: false } };
      } else if (method === "tunnel.cloudflare.quick.start") {
        st.gw = { ...st.gw, quick: { configured: true, state: "running", url: "https://x.trycloudflare.com", token: "QUICK-TOKEN" } };
      }
      return st.gw;
    },
    log: (l) => st.logs.push(l),
  });
  return { st, t };
}
const m = (st: { calls: { method: string }[] }) => st.calls.map((c) => c.method.replace("tunnel.cloudflare.", ""));

describe("CloudflareTunnels", () => {
  it("names the first missing requirement and does not start anything", async () => {
    expect(namedBlocker({ ...GOOD, cloudflaredPath: "" }, true)).toContain("cloudflaredPath");
    expect(namedBlocker(GOOD, false)).toContain("token");
    expect(namedBlocker({ ...GOOD, allowedCallers: [] }, true)).toContain("allowed caller");
    const h = harness({ allowedCallers: [] });
    await h.t.sync();
    expect(m(h.st)).toEqual(["status"]);
    expect(h.t.view().blocker).toContain("allowed caller");
  });

  it("sends the stored token only to the gateway, once, and stays idempotent", async () => {
    const h = harness();
    await h.t.sync();
    const cfg = h.st.calls.find((c) => c.method.endsWith("configure"))!;
    expect(cfg.payload["token"]).toBe("TUNNEL-TOKEN-SECRET");
    expect(cfg.payload["hostname"]).toBe("MCP.example.com");
    expect(JSON.stringify(h.t.view())).not.toContain("TUNNEL-TOKEN");
    expect(h.st.logs.join()).not.toContain("TUNNEL-TOKEN");
    h.st.calls.length = 0;
    await h.t.sync();
    await h.t.sync();
    expect(m(h.st)).toEqual(["status", "status"]);
    expect(h.t.view().named).toMatchObject({ configured: true, hostname: "mcp.example.com" });
  });

  it("reconfigures when a setting changes and stops when disabled or the token is removed", async () => {
    const h = harness();
    await h.t.sync();
    h.st.settings = { ...h.st.settings, originPort: 9000 };
    await h.t.sync();
    expect(h.st.calls.filter((c) => c.method.endsWith("configure"))).toHaveLength(2);
    h.st.settings = { ...h.st.settings, enabled: false };
    await h.t.sync();
    expect(h.t.view().named.configured).toBe(false);
    h.st.settings = { ...h.st.settings, enabled: true };
    await h.t.sync();
    await h.t.removeNamedToken();
    expect(h.t.view().named.configured).toBe(false);
    expect(h.t.view().blocker).toContain("token");
  });

  it("Quick Tunnel requires the gateway acknowledgement and returns its token only from the start call", async () => {
    const h = harness();
    const r = await h.t.startQuick(" C:/cf/cloudflared.exe ", "");
    expect(r.token).toBe("QUICK-TOKEN");
    expect(h.st.calls[0]!.payload).toMatchObject({ acknowledge: true, binary: "C:/cf/cloudflared.exe" });
    expect(JSON.stringify(h.t.view())).not.toContain("QUICK-TOKEN");
    expect(h.t.view().quick).toMatchObject({ configured: true, url: "https://x.trycloudflare.com" });
    await h.t.stopQuick();
    expect(h.t.view().quick.configured).toBe(false);
  });

  it("does not auto-start a Quick Tunnel when Named is enabled", async () => {
    const h = harness();
    await h.t.sync();
    expect(h.st.calls.some((c) => c.method.includes("quick"))).toBe(false);
  });
});
