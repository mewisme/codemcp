// Two editors (or profiles) with settings of their own attach to the one gateway of this user.
import { describe, expect, it } from "vitest";
import { CloudflareTunnels, namedDigest, type NamedSettings } from "../src/ui/cloudflare.js";
import { LocalHttp } from "../src/ui/local-http.js";
import { OwnSettings } from "../src/ui/own-settings.js";
import { tunnelCommands } from "../src/ui/tunnel-commands.js";
import { OpenAiTunnel } from "../src/ui/tunnel.js";

type Call = { method: string; payload: Record<string, unknown> };
type Request = (method: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
const NAMED: NamedSettings = { enabled: true, hostname: "mcp.example.com", authMode: "access", teamDomain: "acme.cloudflareaccess.com", audience: "aud", allowedCallers: ["a@example.com"], scopes: ["read"], allowedOrigins: [] };

/** A gateway that runs what it is told. */
function gateway() {
  const calls: Call[] = [];
  let openai: Record<string, unknown> = { configured: false };
  let named: Record<string, unknown> = { configured: false };
  let local = false;
  const request: Request = async (method, payload) => {
    calls.push({ method, payload });
    if (method === "tunnel.openai.configure") openai = { configured: true, tunnelId: payload["tunnelId"], state: "connected" };
    if (method === "tunnel.openai.clear") openai = { configured: false };
    if (method === "tunnel.cloudflare.configure") named = { configured: true, state: "auth_failed", detail: { hostname: NAMED.hostname, authMode: "access", configDigest: namedDigest(NAMED) } };
    if (method === "tunnel.cloudflare.stop") named = { configured: false };
    if (method === "localhttp.configure") local = payload["enabled"] === true;
    if (method.startsWith("tunnel.openai.")) return openai;
    if (method.startsWith("localhttp.")) return { enabled: local, url: local ? "http://127.0.0.1:1/mcp" : null, error: null };
    return { named, quick: { configured: false } };
  };
  return { calls, request };
}

/** The parts of one window that push settings; `secrets` is what this editor has stored. */
function editor(request: Request, enabled: boolean, secret?: string) {
  const on = { openai: enabled, named: enabled, local: enabled };
  const secrets = { get: async () => secret, store: async () => undefined, delete: async () => undefined };
  const log = (): void => undefined;
  const attachment = (): string => "1";
  const openai = new OpenAiTunnel({ secrets, request, log, sleep: async () => undefined, settings: { tunnelId: () => (enabled ? "tun_1" : ""), enabled: () => on.openai, off: () => false } });
  const cloudflare = new CloudflareTunnels({ secrets, request, log, attachment, settings: () => ({ ...NAMED, enabled: on.named }), namedOff: () => false });
  const local = new LocalHttp({ request, log, attachment, setting: () => on.local, chosen: () => on.local, update: async () => undefined, descriptor: async () => undefined });
  return { on, openai, cloudflare, attach: async () => { await openai.sync("attach"); await cloudflare.sync("attach"); await local.sync("attach"); }, local };
}

describe("a gateway shared by two editors", () => {
  it.each([
    ["with default settings", false],
    ["with the settings but without the secrets", true],
  ])("keeps its connections when an editor %s attaches", async (_what, enabled) => {
    const gw = gateway();
    await editor(gw.request, true, "sk-secret-secret").attach();
    gw.calls.length = 0;
    const other = editor(gw.request, enabled);
    await other.attach();
    await other.openai.refresh();
    expect(gw.calls.filter((c) => !c.method.endsWith(".status") && c.payload["enabled"] !== true)).toEqual([]);
    expect(await gw.request("tunnel.openai.status", {})).toMatchObject({ configured: true });
    if (!enabled) {
      expect(other.openai.view()).toMatchObject({ enabled: false, state: "connected" });
      expect(other.local.view().elsewhere).toBe(true);
    }
  });

  it("follows a setting that was turned on in this window and reset to its default", async () => {
    const gw = gateway();
    const mine = editor(gw.request, true, "sk-secret-secret");
    await mine.attach();
    mine.on.openai = mine.on.named = mine.on.local = false;
    await mine.attach();
    expect(gw.calls.map((c) => c.method)).toEqual(expect.arrayContaining(["tunnel.openai.clear", "tunnel.cloudflare.stop"]));
    expect(await gw.request("localhttp.status", {})).toMatchObject({ enabled: false });
  });

  it("is sent only the values the owner chose, and the default again after a reset", () => {
    const own = new OwnSettings();
    expect(own.pick({ a: { value: false, chosen: false }, b: { value: 1, chosen: true } })).toEqual({ b: 1 });
    expect(own.pick({ a: { value: false, chosen: false }, b: { value: 0, chosen: false } })).toEqual({ b: 0 });
  });
});

describe("tunnel buttons", () => {
  const rig = (enabled: boolean) => {
    const gw = gateway();
    const e = editor(gw.request, enabled, "sk-secret-secret");
    const failures: string[] = [];
    const commands = tunnelCommands({
      openai: e.openai, cloudflare: e.cloudflare,
      update: async () => undefined,
      run: async (_what, fn) => { await fn().catch((err: unknown) => failures.push(String(err))); },
    });
    return { gw, e, commands, failures };
  };

  it("Reconnect connects again although no setting changed", async () => {
    const r = rig(true);
    await r.e.attach();
    r.gw.calls.length = 0;
    await r.commands["codemcp.cloudflare.named.reconnect"]!();
    await r.commands["codemcp.openai.reconnect"]!();
    const sent = r.gw.calls.filter((c) => c.method.endsWith(".configure"));
    expect(sent.map((c) => c.method)).toEqual(["tunnel.cloudflare.configure", "tunnel.openai.configure"]);
    for (const c of sent) expect(c.payload).not.toHaveProperty("onlyIfChanged");
    expect(r.failures).toEqual([]);
  });

  it("Turn off ends a tunnel that another editor set up", async () => {
    const r = rig(false);
    await editor(r.gw.request, true, "sk-secret-secret").attach();
    await r.commands["codemcp.openai.disable"]!();
    await r.commands["codemcp.cloudflare.named.disable"]!();
    expect(await r.gw.request("tunnel.openai.status", {})).toEqual({ configured: false });
    expect(await r.gw.request("tunnel.cloudflare.status", {})).toMatchObject({ named: { configured: false } });
  });
});
