import { describe, expect, it, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { CloudflareTunnels, deleteTokenWithConfirm, namedBlocker, namedDigest, setTokenFromDialog, type NamedSettings } from "../src/ui/cloudflare.js";
import { cloudflareQuickHealth } from "../src/ui/models.js";
import { GatewayFollower } from "../src/ui/runtime.js";

const GOOD: NamedSettings = { enabled: true, hostname: "MCP.example.com", authMode: "access", teamDomain: "acme.cloudflareaccess.com", audience: "aud", allowedCallers: ["alice@example.com"], scopes: [], allowedOrigins: [] };
const SLOT = { edgeLocation: "FRA", routesReady: false, consecutiveFailures: 0, sessions: 0, lastError: null, counters: {} };

function harness(over: Partial<NamedSettings> = {}, token: string | undefined = "TUNNEL-TOKEN-SECRET") {
  const st = {
    settings: { ...GOOD, ...over },
    token: token as string | undefined,
    calls: [] as { method: string; payload: Record<string, unknown> }[],
    gw: { named: { configured: false }, quick: { configured: false } } as Record<string, unknown>,
    logs: [] as string[],
    down: false,
    refuse: undefined as string | undefined,
    pid: "1" as string | undefined,
    /** An older gateway reports no digest. */
    legacy: false,
    /** What the connector reports once configured. */
    after: { state: "connecting", lastError: null as string | null },
  };
  const t = new CloudflareTunnels({
    secrets: { get: async () => st.token, store: async (v) => void (st.token = v), delete: async () => void (st.token = undefined) },
    settings: () => st.settings,
    namedOff: () => false,
    attachment: () => st.pid,
    request: async (method, payload) => {
      st.calls.push({ method, payload });
      if (st.down) throw new Error("gateway unreachable");
      if (method === "tunnel.cloudflare.configure") {
        if (st.refuse) throw new Error(st.refuse);
        const oauth = payload["authMode"] === "oauth";
        const list = (k: string) => payload[k] as string[];
        const configDigest = st.legacy ? undefined : namedDigest({ hostname: String(payload["hostname"]), authMode: oauth ? "oauth" : "access", teamDomain: String(payload["teamDomain"]), audience: String(payload["audience"]), allowedCallers: list("allowed"), scopes: list("scopes"), allowedOrigins: list("allowedOrigins") });
        st.gw = { ...st.gw, named: { configured: true, ...SLOT, ...st.after, detail: oauth ? { hostname: String(payload["hostname"]).toLowerCase(), authMode: "oauth", configDigest } : { hostname: String(payload["hostname"]).toLowerCase(), authMode: "access", scopes: (payload["scopes"] as string[]).length ? payload["scopes"] : ["read"], allowedCallers: list("allowed").length, configDigest } } };
      } else if (method === "tunnel.cloudflare.stop") {
        st.gw = { ...st.gw, [payload["mode"] as string]: { configured: false } };
      } else if (method === "tunnel.cloudflare.quick.start") {
        if (st.refuse) throw new Error(st.refuse);
        st.gw = { ...st.gw, quick: { configured: true, state: "ready", ...SLOT, routesReady: true, detail: {}, url: "https://x.trycloudflare.com", token: "QUICK-TOKEN" } };
      }
      return st.gw;
    },
    log: (l) => st.logs.push(l),
    pause: async () => {},
  });
  return { st, t };
}
const m = (st: { calls: { method: string }[] }) => st.calls.map((c) => c.method.replace("tunnel.cloudflare.", ""));
const gw = (h: ReturnType<typeof harness>, named: Record<string, unknown>): void => void (h.st.gw = { ...h.st.gw, named: { configured: true, ...SLOT, detail: {}, ...named } });

describe("CloudflareTunnels", () => {
  it("names the first missing requirement (never cloudflared) and does not start anything", async () => {
    expect(namedBlocker(GOOD, false)).toContain("token");
    expect(namedBlocker({ ...GOOD, hostname: " " }, true)).toContain("hostname");
    expect(namedBlocker({ ...GOOD, allowedCallers: [] }, true)).toContain("allowed caller");
    expect(namedBlocker(GOOD, true)).toBeUndefined();
    for (const s of [GOOD, { ...GOOD, teamDomain: "" }, { ...GOOD, audience: "" }, { ...GOOD, allowedCallers: [] }]) expect(namedBlocker(s, false) ?? "").not.toContain("cloudflared");
    const h = harness({ allowedCallers: [] });
    await h.t.sync();
    expect(m(h.st)).toEqual(["status"]);
    expect(h.t.view().blocker).toContain("allowed caller");
  });

  it("OAuth mode needs no team domain, audience, callers or scopes and sends none of them", async () => {
    const o = { authMode: "oauth" as const, teamDomain: "", audience: "", allowedCallers: [] };
    expect(namedBlocker({ ...GOOD, ...o }, true)).toBeUndefined();
    expect(namedBlocker({ ...GOOD, ...o, hostname: "" }, true)).toContain("hostname");
    const h = harness({ ...o, scopes: ["write"] });
    await h.t.sync();
    const cfg = h.st.calls.find((c) => c.method.endsWith("configure"))!;
    expect(cfg.payload).toEqual({ token: "TUNNEL-TOKEN-SECRET", hostname: "MCP.example.com", authMode: "oauth", teamDomain: "", audience: "", allowed: [], scopes: [], allowedOrigins: [], onlyIfChanged: true });
    expect(h.t.view().named).toMatchObject({ configured: true, authMode: "oauth", hostname: "mcp.example.com" });
    h.st.calls.length = 0;
    await h.t.sync();
    expect(m(h.st)).toEqual(["status"]);
  });

  it("sends the stored token only to the gateway, once, with exactly the new payload, and stays idempotent", async () => {
    const h = harness();
    await h.t.sync();
    const cfg = h.st.calls.find((c) => c.method.endsWith("configure"))!;
    expect(cfg.payload["token"]).toBe("TUNNEL-TOKEN-SECRET");
    expect(cfg.payload["hostname"]).toBe("MCP.example.com");
    expect(Object.keys(cfg.payload).sort()).toEqual(["allowed", "allowedOrigins", "audience", "authMode", "hostname", "onlyIfChanged", "scopes", "teamDomain", "token"]);
    expect(cfg.payload["authMode"]).toBe("access");
    expect(JSON.stringify(h.t.view())).not.toContain("TUNNEL-TOKEN");
    expect(h.st.logs.join()).not.toContain("TUNNEL-TOKEN");
    h.st.calls.length = 0;
    await h.t.sync();
    await h.t.sync();
    expect(m(h.st)).toEqual(["status", "status"]);
    expect(h.t.view().named).toMatchObject({ configured: true, hostname: "mcp.example.com", authMode: "access" });
  });

  it("ignores the removed settings: nothing about a binary or an origin port reaches the gateway", async () => {
    const legacy = { cloudflaredPath: "C:/cf/cloudflared.exe", cloudflaredSha256: "ab", originPort: 9000 };
    const h = harness({ ...(legacy as unknown as Partial<NamedSettings>) });
    await h.t.sync();
    const text = JSON.stringify(h.st.calls);
    for (const k of ["binary", "sha256", "originPort", "cloudflared"]) expect(text, k).not.toContain(k);
  });

  it("reconfigures when a setting changes and stops when disabled or the token is removed", async () => {
    const h = harness();
    await h.t.sync();
    h.st.settings = { ...h.st.settings, scopes: ["read", "write"] };
    await h.t.sync();
    expect(h.st.calls.filter((c) => c.method.endsWith("configure"))).toHaveLength(2);
    h.st.settings = { ...h.st.settings, authMode: "oauth" };
    await h.t.sync();
    expect(h.st.calls.filter((c) => c.method.endsWith("configure"))).toHaveLength(3);
    h.st.settings = { ...h.st.settings, authMode: "access", enabled: false };
    await h.t.sync();
    expect(h.t.view().named.configured).toBe(false);
    h.st.settings = { ...h.st.settings, enabled: true };
    await h.t.sync();
    await h.t.removeNamedToken();
    expect(h.t.view().named.configured).toBe(false);
    expect(h.t.view().blocker).toContain("token");
  });

  it("stops the named tunnel on disable even when the status does not show it yet", async () => {
    const h = harness();
    await h.t.sync();
    // A configure the gateway is still working on: its status shows nothing configured.
    h.st.gw = { ...h.st.gw, named: { configured: false } };
    h.st.settings = { ...h.st.settings, enabled: false };
    h.st.calls.length = 0;
    await h.t.sync();
    expect(m(h.st)).toEqual(["status", "stop"]);
  });

  it("reports a refused configuration as a blocker instead of throwing, and keeps the token out of it", async () => {
    const h = harness();
    h.st.refuse = "OAuth must be enabled and running before it can be published";
    await h.t.sync();
    expect(h.t.view().blocker).toContain("OAuth must be enabled");
    expect(h.t.view().blocker).not.toContain("TUNNEL-TOKEN");
  });

  it.each([
    ["connecting", undefined],
    ["waiting_for_remote_config", undefined],
    ["ready", undefined],
    ["retrying", "dial failed"],
    ["auth_failed", "token refused"],
    ["failed", "gave up"],
    ["stopping", undefined],
    ["stopped", undefined],
  ] as const)("maps the gateway state %s", async (state, lastError) => {
    const h = harness();
    await h.t.sync();
    gw(h, { state, lastError: lastError ?? null, routesReady: state === "ready", edgeLocation: "FRA", detail: { hostname: "mcp.example.com", authMode: "access", scopes: ["read"], allowedCallers: 1 } });
    await h.t.refresh();
    expect(h.t.view().named).toMatchObject({ configured: true, state, edgeLocation: "FRA", routesReady: state === "ready" });
    expect(h.t.view().named.lastError).toBe(lastError);
  });

  it("an unknown state is not shown as healthy, and a long error is sanitized", async () => {
    const h = harness();
    await h.t.sync();
    gw(h, { state: "running", lastError: "bad C:\\Users\\mew\\secret\\x token=abcdefghijklmnopqrstuvwxyz0123456789ABCDEF" });
    await h.t.refresh();
    expect(h.t.view().named.state).toBeUndefined();
    expect(h.t.view().named.lastError).not.toContain("mew");
  });

  it("Quick Tunnel sends exactly the acknowledgement and returns its token only from the start call", async () => {
    const h = harness();
    const r = await h.t.startQuick();
    expect(r.token).toBe("QUICK-TOKEN");
    expect(h.st.calls[0]).toEqual({ method: "tunnel.cloudflare.quick.start", payload: { acknowledge: true } });
    expect(JSON.stringify(h.t.view())).not.toContain("QUICK-TOKEN");
    expect(h.t.view().quick).toMatchObject({ configured: true, state: "ready", url: "https://x.trycloudflare.com" });
    await h.t.stopQuick();
    expect(h.t.view().quick.configured).toBe(false);
  });

  it("does not auto-start a Quick Tunnel when Named is enabled", async () => {
    const h = harness();
    await h.t.sync();
    expect(h.st.calls.some((c) => c.method.includes("quick"))).toBe(false);
  });

  it("serializes overlapping syncs: a double click configures once", async () => {
    const h = harness();
    await Promise.all([h.t.sync(), h.t.sync(), h.t.sync()]);
    expect(h.st.calls.filter((c) => c.method.endsWith("configure"))).toHaveLength(1);
  });

  it("keeps the last known view when the gateway is unreachable and says so, then recovers", async () => {
    const h = harness();
    await h.t.sync();
    h.st.down = true;
    await h.t.refresh();
    expect(h.t.view()).toMatchObject({ stale: true, named: { configured: true, hostname: "mcp.example.com" } });
    await h.t.sync();
    expect(h.t.view()).toMatchObject({ stale: true, blocker: "not attached to the gateway", named: { configured: true } });
    h.st.down = false;
    await h.t.refresh();
    expect(h.t.view().stale).toBe(false);
  });
});

describe("Named Tunnel token dialog", () => {
  it("keeps the stored token when the dialog is cancelled and does not call the gateway", async () => {
    const h = harness();
    await setTokenFromDialog(async () => undefined, (v) => h.t.setNamedToken(v));
    expect(h.st.token).toBe("TUNNEL-TOKEN-SECRET");
    expect(h.st.calls).toEqual([]);
  });

  it("restores the previous token and never logs the new one when the gateway refuses it", async () => {
    const h = harness();
    await h.t.sync();
    h.st.refuse = "Unauthorized NEW-TOKEN-VALUE";
    await expect(h.t.setNamedToken("NEW-TOKEN-VALUE")).rejects.toThrow(/nothing changed/);
    expect(h.st.token).toBe("TUNNEL-TOKEN-SECRET");
    expect(h.st.logs.join()).not.toContain("NEW-TOKEN-VALUE");
    expect(JSON.stringify(h.t.view())).not.toContain("NEW-TOKEN-VALUE");
    expect(h.t.view().hasNamedToken).toBe(true);
    expect(h.t.view().named.configured).toBe(true);
  });

  it.each([
    ["auth_failed", "the Edge permanently refused this connector: Unauthorized"],
    ["retrying", "the Edge refused registration: bad secret"],
    ["connecting", null],
  ])("brings the previous token back when the new one stays %s after the gateway accepted it", async (state, lastError) => {
    const h = harness();
    await h.t.sync();
    h.st.after = { state, lastError };
    await expect(h.t.setNamedToken("NEW-TOKEN-VALUE")).rejects.toThrow(/previous token was restored/);
    expect(h.st.token).toBe("TUNNEL-TOKEN-SECRET");
    expect(h.st.calls.filter((c) => c.method.endsWith("configure")).at(-1)!.payload["token"]).toBe("TUNNEL-TOKEN-SECRET");
  });

  it.each([
    ["ready", null],
    ["waiting_for_remote_config", null],
    ["retrying", "edge handshake timed out (UDP may be blocked)"],
    ["retrying", "no Edge address could be resolved"],
  ])("keeps the new token when it is %s (%s)", async (state, lastError) => {
    const h = harness();
    await h.t.sync();
    h.st.after = { state, lastError };
    await h.t.setNamedToken("NEW-TOKEN-VALUE");
    expect(h.st.token).toBe("NEW-TOKEN-VALUE");
  });

  it("stores nothing when the first token is refused", async () => {
    const h = harness({}, "");
    h.st.refuse = "refused";
    await expect(h.t.setNamedToken("FIRST-TOKEN")).rejects.toThrow();
    expect(h.st.token).toBeUndefined();
  });

  it("deletes only after the impact is confirmed", async () => {
    const h = harness();
    await deleteTokenWithConfirm(async () => false, () => h.t.removeNamedToken());
    expect(h.st.token).toBe("TUNNEL-TOKEN-SECRET");
    await deleteTokenWithConfirm(async () => true, () => h.t.removeNamedToken());
    expect(h.st.token).toBeUndefined();
  });
});

const configures = (h: ReturnType<typeof harness>): number => h.st.calls.filter((c) => c.method.endsWith("configure")).length;
/** Another gateway process: nothing of the old one's memory is left. */
const replaceGateway = (h: ReturnType<typeof harness>, pid: string): void => {
  h.st.pid = pid;
  h.st.gw = { named: { configured: false }, quick: { configured: false } };
};

describe("Named Tunnel configuration in effect", () => {
  it.each([
    ["a caller swapped for another", { allowedCallers: ["bob@example.com"] }],
    ["the audience", { audience: "other" }],
    ["the team domain", { teamDomain: "other.cloudflareaccess.com" }],
    ["the allowed origins", { allowedOrigins: ["https://chat.example.com"] }],
  ])("is replaced when %s changes, once", async (_what, change) => {
    for (const legacy of [false, true]) {
      const h = harness();
      h.st.legacy = legacy;
      await h.t.sync();
      h.st.settings = { ...h.st.settings, ...change };
      await h.t.sync();
      expect(configures(h)).toBe(2);
      await h.t.sync();
      expect(configures(h)).toBe(2);
    }
  });

  it("stays when the lists are only written differently", async () => {
    const h = harness({ allowedCallers: ["alice@example.com", "bob@example.com"], scopes: ["read", "write"], allowedOrigins: ["https://a", "https://b"] });
    await h.t.sync();
    h.st.settings = { ...h.st.settings, allowedCallers: ["Bob@example.com", "alice@example.com", "bob@example.com"], scopes: ["write", "read"], allowedOrigins: ["https://b", "https://a"] };
    await h.t.sync();
    expect(configures(h)).toBe(1);
  });

  // The same vector as in the gateway's cloudflare.rs.
  it("has the digest the gateway computes", () => {
    expect(namedDigest({
      hostname: " MCP.Example.com", authMode: "access", teamDomain: "acme.cloudflareaccess.com", audience: "aud-xyz",
      allowedCallers: ["Bob@example.com", "alice@example.com", "bob@example.com", "\u00e9\"\\\u007f\u2028\u0001"],
      scopes: ["write", "read"], allowedOrigins: ["https://b.example.com", "https://a.example.com"],
    })).toBe("f5b5a4c93b5ef9c2aab6fa8ef93cde1f52a894b2b38ceb2a5ef0c22693137154");
  });
});

describe("a replaced gateway", () => {
  const follower = (h: ReturnType<typeof harness>) => new GatewayFollower(() => h.st.pid, () => h.t.sync());

  it("gets the Named Tunnel again exactly once although no request failed in between", async () => {
    for (const legacy of [false, true]) {
      const h = harness();
      h.st.legacy = legacy;
      const f = follower(h);
      await f.follow();
      await f.follow();
      expect(configures(h)).toBe(1);
      replaceGateway(h, "2");
      await h.t.refresh();
      await Promise.all([f.follow(), f.follow()]);
      await f.follow();
      expect(configures(h)).toBe(2);
      expect(h.t.view().named.configured).toBe(true);
    }
  });

  it("is left alone when another window has already configured it", async () => {
    const h = harness();
    const f = follower(h);
    await f.follow();
    h.st.pid = "2";
    await f.follow();
    expect(configures(h)).toBe(1);
  });

  it("is not asked again and again after a refusal, but is after a request that did not reach it", async () => {
    const h = harness();
    const f = follower(h);
    h.st.refuse = "no";
    await f.follow();
    await f.follow();
    await h.t.refresh();
    expect(configures(h)).toBe(1);
    expect(h.t.view().blocker).toContain("no");
    h.st.refuse = undefined;
    replaceGateway(h, "2");
    h.st.down = true;
    await f.follow();
    expect(configures(h)).toBe(1);
    h.st.down = false;
    await f.follow();
    expect(configures(h)).toBe(2);
    expect(h.t.view().blocker).toBeUndefined();
  });

  it("attached again with the same pid is only looked at", async () => {
    const h = harness();
    const f = follower(h);
    await f.follow();
    h.st.pid = undefined;
    await f.follow();
    h.st.pid = "1";
    h.st.calls.length = 0;
    await f.follow();
    expect(m(h.st)).toEqual(["status"]);
  });

  const starts = (h: ReturnType<typeof harness>) => h.st.calls.filter((c) => c.method.endsWith("quick.start"));

  it("gets the Quick Tunnel again, also from a window that only saw it on", async () => {
    const h = harness({ enabled: false });
    h.st.gw = { ...h.st.gw, quick: { configured: true, state: "ready", ...SLOT, detail: {} } };
    await h.t.sync();
    expect(await h.t.resumeQuick()).toBeUndefined();
    replaceGateway(h, "2");
    await h.t.refresh();
    expect(await h.t.resumeQuick()).toEqual({ url: "https://x.trycloudflare.com", token: "QUICK-TOKEN" });
    expect(starts(h).map((c) => c.payload)).toEqual([{ acknowledge: true, resume: true }]);
    expect(await h.t.resumeQuick()).toBeUndefined();
    expect(starts(h)).toHaveLength(1);
  });

  it("does not get a Quick Tunnel the owner stopped, in this window or in another", async () => {
    const here = harness({ enabled: false });
    await here.t.startQuick();
    await here.t.stopQuick();
    replaceGateway(here, "2");
    expect(await here.t.resumeQuick()).toBeUndefined();
    expect(starts(here)).toHaveLength(1);

    const other = harness({ enabled: false });
    await other.t.startQuick();
    other.st.gw = { ...other.st.gw, quick: { configured: false } };
    await other.t.refresh();
    replaceGateway(other, "2");
    expect(await other.t.resumeQuick()).toBeUndefined();
    expect(starts(other)).toHaveLength(1);
  });

  it("shows why the Quick Tunnel did not come back and leaves the next start to the owner", async () => {
    const h = harness({ enabled: false });
    await h.t.startQuick();
    replaceGateway(h, "2");
    h.st.refuse = "rate limited";
    await expect(h.t.resumeQuick()).rejects.toThrow("rate limited");
    await h.t.refresh();
    await h.t.sync();
    expect(cloudflareQuickHealth(h.t.view())).toMatchObject({ health: "blocked", detail: expect.stringContaining("rate limited") });
    expect(await h.t.resumeQuick()).toBeUndefined();
    expect(starts(h)).toHaveLength(2);
    h.st.refuse = undefined;
    await h.t.startQuick();
    expect(h.t.view().quickBlocker).toBeUndefined();
  });
});

describe("a gateway that answers too late", () => {
  const late = (h: ReturnType<typeof harness>, method: string, effect: () => void): CloudflareTunnels => {
    const inner = h.t as unknown as { d: { request(m: string, p: Record<string, unknown>): Promise<Record<string, unknown>> } };
    const request = inner.d.request;
    inner.d.request = async (name, payload) => {
      if (name !== `tunnel.cloudflare.${method}`) return request(name, payload);
      h.st.calls.push({ method: name, payload });
      effect();
      throw new ProtocolError("DeadlineExceeded", "gateway did not answer in time");
    };
    return h.t;
  };
  const running = (h: ReturnType<typeof harness>): void =>
    gw(h, { state: "retrying", lastError: "edge handshake timed out (UDP may be blocked)", detail: { hostname: "mcp.example.com", configDigest: namedDigest(GOOD) } });

  it("keeps the first token and shows no refusal when its status has the tunnel", async () => {
    const h = harness({}, "");
    await late(h, "configure", () => running(h)).setNamedToken("FIRST-TOKEN");
    expect(h.st.token).toBe("FIRST-TOKEN");
    expect(h.t.view()).toMatchObject({ hasNamedToken: true, named: { configured: true, state: "retrying" } });
    expect(h.t.view().blocker).toBeUndefined();
  });

  it("keeps the token when nothing is known yet, does not call that a refusal, and clears the notice once the tunnel is there", async () => {
    const h = harness({}, "");
    await late(h, "configure", () => undefined).setNamedToken("FIRST-TOKEN");
    expect(h.st.token).toBe("FIRST-TOKEN");
    expect(h.t.view().blocker).toContain("not answered yet");
    running(h);
    await h.t.refresh();
    expect(h.t.view()).toMatchObject({ named: { configured: true } });
    expect(h.t.view().blocker).toBeUndefined();
  });

  it("stops a Quick Tunnel whose token nobody received", async () => {
    const h = harness({ enabled: false });
    const up = { configured: true, state: "ready", ...SLOT, detail: {}, url: "https://x.trycloudflare.com" };
    await expect(late(h, "quick.start", () => void (h.st.gw = { ...h.st.gw, quick: up })).startQuick()).rejects.toThrow(/too long/);
    await vi.waitFor(() => expect(h.t.view().quick.configured).toBe(false));
    expect(h.st.calls.at(-1)).toEqual({ method: "tunnel.cloudflare.stop", payload: { mode: "quick" } });
  });
});
