import { describe, expect, it } from "vitest";
import { GatewayFollower } from "../src/ui/runtime.js";
import { switchOn } from "../src/ui/switch-on.js";
import { OpenAiTunnel, setupOpenAi, validateKey, validateTunnelId, type TunnelDeps } from "../src/ui/tunnel.js";

// The gateway is replaced by a recording fake whose answers follow the real tunnel.openai.* contract.
function harness(opts: { enabled?: boolean; tunnelId?: string; key?: string | undefined } = {}) {
  const state = { off: false, enabled: opts.enabled ?? true, tunnelId: opts.tunnelId ?? "tun_1", key: opts.key as string | undefined, gw: { configured: false } as Record<string, unknown>, calls: [] as { method: string; payload: Record<string, unknown> }[], logs: [] as string[], attached: true, refuse: undefined as string | undefined, held: false };
  const deps: TunnelDeps = {
    secrets: { get: async () => state.key, store: async (v) => void (state.key = v), delete: async () => void (state.key = undefined) },
    settings: { tunnelId: () => state.tunnelId, enabled: () => state.enabled, off: () => state.off },
    request: async (method, payload) => {
      state.calls.push({ method, payload });
      if (!state.attached) throw new Error("not attached");
      if (method === "tunnel.openai.status") return state.gw;
      if (method === "tunnel.openai.clear") return (state.gw = { configured: false });
      if (method === "tunnel.openai.configure" && state.refuse !== undefined) throw new Error(state.refuse);
      if (state.held) return { configured: true, tunnelId: "theirs", state: "connected", heldByAnotherEditor: true };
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
  it.each(["false", "true", null, 1])("configures nothing for the setting %j, which is no switch position", async (value) => {
    const h = harness({ enabled: switchOn({ get: () => value }, "openai.enabled"), key: "sk-verysecretkey-123" });
    await h.tunnel.sync();
    expect(methods(h.state)).toEqual(["status"]);
    expect(h.tunnel.view().enabled).toBe(false);
  });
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
    expect(cfg.payload).toEqual({ tunnelId: "tun_1", apiKey: "sk-verysecretkey-123", onlyIfChanged: true });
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

  it("keeps saying what is missing when the status is refreshed, and a test ends there", async () => {
    const h = harness({ key: undefined });
    await h.tunnel.sync();
    await h.tunnel.refresh();
    expect(h.tunnel.view().blocker).toBe("store the tunnel API key");
    const started = Date.now();
    expect((await h.tunnel.test(5000)).blocker).toBe("store the tunnel API key");
    expect(Date.now() - started).toBeLessThan(2000);
    // What is missing now, not what was missing at the last sync.
    h.state.key = "sk-verysecretkey-123";
    h.state.tunnelId = "";
    await h.tunnel.refresh();
    expect(h.tunnel.view().blocker).toBe("set the tunnel ID");
  });

  it("ends the tunnel when its settings are reset here, turned off, or its key is deleted", async () => {
    const running = { configured: true, tunnelId: "tun_1", state: "connected" };
    const reset = harness({ key: "sk-verysecretkey-123" });
    await reset.tunnel.sync("attach");
    reset.state.enabled = false;
    await reset.tunnel.sync("change");
    expect(reset.state.gw).toEqual({ configured: false });

    const off = harness({ enabled: false });
    off.state.gw = running;
    off.state.off = true;
    await off.tunnel.sync("attach");
    expect(off.state.calls.at(-1)).toEqual({ method: "tunnel.openai.clear", payload: { onAttach: true } });

    const deleted = harness({ key: "sk-verysecretkey-123" });
    deleted.state.gw = running;
    await deleted.tunnel.removeCredential();
    expect(deleted.state.gw).toEqual({ configured: false });
  });

  it("says so when another open editor keeps its own tunnel", async () => {
    const h = harness({ key: "sk-verysecretkey-123" });
    h.state.held = true;
    await h.tunnel.sync("attach");
    await h.tunnel.refresh();
    expect(h.tunnel.view().blocker).toContain("another open editor");
  });

  it("reports a missing gateway attachment instead of throwing", async () => {
    const h = harness({ key: "sk-verysecretkey-123" });
    h.state.attached = false;
    await h.tunnel.sync();
    expect(h.tunnel.view().blocker).toBe("not attached to the gateway");
  });

  it("configures a replaced gateway exactly once although no request failed in between", async () => {
    const h = harness({ key: "sk-verysecretkey-123" });
    let pid = "1";
    const f = new GatewayFollower(() => pid, () => h.tunnel.sync());
    const configures = () => methods(h.state).filter((c) => c === "configure").length;
    await f.follow();
    await f.follow();
    expect(configures()).toBe(1);
    pid = "2";
    h.state.gw = { configured: false };
    await h.tunnel.refresh();
    await Promise.all([f.follow(), f.follow()]);
    await f.follow();
    expect(configures()).toBe(2);
    expect(h.tunnel.view().state).toBe("connected");
  });

  it("keeps a refused configuration visible, without the key, until the next attempt", async () => {
    const h = harness({ key: "sk-verysecretkey-123" });
    h.state.refuse = "refused sk-verysecretkey-123";
    await expect(h.tunnel.sync()).rejects.toThrow();
    await h.tunnel.refresh();
    expect(h.tunnel.view().blocker).toContain("the gateway refused the configuration");
    expect(h.tunnel.view().blocker).not.toContain("verysecret");
    h.state.refuse = undefined;
    await h.tunnel.sync();
    expect(h.tunnel.view()).toMatchObject({ state: "connected" });
    expect(h.tunnel.view().blocker).toBeUndefined();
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
});

describe("OpenAI tunnel setup dialogs", () => {
  const run = async (tunnelId: string, answers: (string | undefined)[], stored = false) => {
    const asked: string[] = [];
    const writes: string[] = [];
    await setupOpenAi({
      tunnelId: () => tunnelId,
      ask: async (field) => { asked.push(field); return answers.shift(); },
      saveTunnelId: async (id) => { writes.push(`id:${id}`); },
      hasKey: async () => stored,
      saveKey: async (key, enable) => { writes.push(`key:${key}${enable ? ":enable" : ""}`); },
    });
    return { asked, writes };
  };

  it("asks for both on a first setup and for the key alone once an ID exists", async () => {
    expect(await run("", [" tun_1 ", "sk-abcdefgh1234"])).toEqual({ asked: ["tunnelId", "apiKey"], writes: ["id:tun_1", "key:sk-abcdefgh1234:enable"] });
    expect(await run("tun_1", ["sk-abcdefgh1234"])).toEqual({ asked: ["apiKey"], writes: ["key:sk-abcdefgh1234:enable"] });
  });
  it("replaces a stored key without turning the tunnel on", async () => {
    expect((await run("tun_1", ["sk-abcdefgh1234"], true)).writes).toEqual(["key:sk-abcdefgh1234"]);
  });
  it("writes nothing when either dialog is cancelled", async () => {
    expect((await run("", [undefined])).writes).toEqual([]);
    expect((await run("", ["tun_1", undefined])).writes).toEqual([]);
  });
});
