import { describe, expect, it } from "vitest";
import { connectionsBlocks } from "../src/ui/presentation/connections-page.js";
import { copyMcpUrl, mcpUrlOf, type McpChannel } from "../src/ui/presentation/mcp-url.js";
import type { AuthRoute, AuthSnapshot } from "../src/ui/auth-policy.js";
import type { Row } from "../src/ui/presentation/blocks.js";
import type { CloudflareView } from "../src/ui/cloudflare.js";
import type { Snapshot } from "../src/ui/status.js";
import { snap, state } from "./support/ui-state.js";

const view = (over: Partial<CloudflareView> = {}): CloudflareView => ({
  namedEnabled: true, hasNamedToken: true,
  named: { configured: true, state: "ready", routesReady: true, hostname: "cm.example.org" },
  quick: { configured: true, state: "ready", url: "https://quick-one.trycloudflare.com" },
  oauthQuick: { configured: true, state: "ready", url: "https://oauth-two.trycloudflare.com" },
  ...over,
});
const live = (cloudflare: CloudflareView = view()): Snapshot => snap({ cloudflare, localHttp: { enabled: true, actual: { enabled: true, url: "http://127.0.0.1:53138/mcp", error: null } } });
const url = (s: Snapshot, c: McpChannel): string | undefined => { const r = mcpUrlOf(s, c); return "url" in r ? r.url : undefined; };

async function copy(channel: McpChannel, first: Snapshot, after: Snapshot = first, auth?: AuthSnapshot): Promise<{ written: string[]; ok: boolean }> {
  let now = first;
  const written: string[] = [];
  const r = await copyMcpUrl(channel, { refresh: async () => { now = after; }, snapshot: () => now, authPolicy: async () => auth, write: async (t) => void written.push(t) });
  return { written, ok: r.ok };
}

describe("MCP URL per channel", () => {
  it("gives each channel its own endpoint, with the two Quick sessions apart", () => {
    const s = live();
    expect(url(s, "local")).toBe("http://127.0.0.1:53138/mcp");
    expect(url(s, "named")).toBe("https://cm.example.org/mcp");
    expect(url(s, "quick")).toBe("https://quick-one.trycloudflare.com/mcp");
    expect(url(s, "oauthQuick")).toBe("https://oauth-two.trycloudflare.com/mcp");
    expect(url(live(view({ quick: { configured: false } })), "oauthQuick")).toBe("https://oauth-two.trycloudflare.com/mcp");
    expect(url(live(view({ quick: { configured: false } })), "quick")).toBeUndefined();
  });

  it("writes exactly the URL resolved after the fresh read, never an older one", async () => {
    const restarted = live(view({ quick: { configured: true, state: "ready", url: "https://fresh.trycloudflare.com" } }));
    expect(await copy("quick", live(), restarted)).toEqual({ ok: true, written: ["https://fresh.trycloudflare.com/mcp"] });
  });

  it("writes nothing once the channel is stopped, stale, waiting for a route or the gateway is gone", async () => {
    const gone = { ...live(), link: { state: "failed", reason: "stopped" } } as Snapshot;
    for (const [channel, after] of [
      ["quick", live(view({ quick: { configured: false } }))],
      ["quick", live(view({ stale: true }))],
      ["named", live(view({ named: { configured: true, state: "ready", routesReady: false, hostname: "cm.example.org" } }))],
      ["named", live(view({ namedEnabled: false }))],
      ["local", gone],
    ] as const) {
      expect(await copy(channel, live(), after), channel).toEqual({ ok: false, written: [] });
    }
  });

  it("never offers an address that carries credentials", () => {
    expect(url(live(view({ quick: { configured: true, state: "ready", url: "https://u:secret@x.trycloudflare.com" } })), "quick")).toBeUndefined();
  });
});

const route = (id: AuthRoute["id"], over: Partial<AuthRoute> = {}): AuthRoute => ({ id, configured: true, layer: null, supported: ["oauth", "bearer"], effective: ["bearer"], issues: [], ...over });
const policy = (over: Partial<AuthRoute>, requireAuth = true): AuthSnapshot => ({ revision: 1, requireAuth, methods: { oauth: false, bearer: true }, routes: [route("local"), route("named", over), route("quick", over), route("oauth")], offBlockers: [], storageError: null });

describe("Copy and the sign-in policy", () => {
  it("refuses a configured route that no credential can use, and only that one", async () => {
    const none = policy({ effective: [] });
    expect(await copy("named", live(), live(), none)).toEqual({ ok: false, written: [] });
    expect(await copy("quick", live(), live(), none)).toEqual({ ok: false, written: [] });
    expect(await copy("local", live(), live(), none)).toMatchObject({ ok: true });
    for (const open of [policy({ effective: [], layer: "access" }), policy({ effective: [], configured: false }), policy({ effective: [] }, false)]) {
      expect(await copy("named", live(), live(), open)).toMatchObject({ ok: true });
    }
  });

  it("disables the button with the reason", () => {
    const card = connectionsBlocks(state({ snapshot: live(), authPolicy: policy({ effective: [] }) }), "quick", new Map()).find((b) => b.t === "card")!;
    expect(card.t === "card" ? card.buttons?.[0]?.disabledReason : undefined).toContain("No sign-in method");
  });
});

describe("Connections shows the shared channel state", () => {
  const rows = (s: Snapshot): Row[] => connectionsBlocks(state({ snapshot: s }), "overview", new Map()).flatMap((b) => (b.t === "rows" ? b.items : []));
  const lead = (s: Snapshot): string => { const b = connectionsBlocks(state({ snapshot: s }), "overview", new Map()).find((x) => x.t === "text"); return b?.t === "text" ? b.text : ""; };
  const statusOf = (s: Snapshot, id: string): string | undefined => rows(s).find((r) => r.id === id)?.status?.tone;

  it("never reads stale channels as ready", () => {
    const stale = live(view({ stale: true }));
    expect(statusOf(stale, "cloudflare-named")).toBe("warn");
    expect(statusOf(stale, "cloudflare-quick")).toBe("warn");
    expect(statusOf(stale, "cloudflare-oauth-quick")).toBe("warn");
    expect(rows(stale).find((r) => r.id === "cloudflare-named")?.status?.label).toContain("Last known");
    expect(lead(stale)).not.toContain("remote connections ready");
    expect(lead(stale)).not.toContain("No remote");
  });

  it("lists every channel as unavailable when the gateway is gone", () => {
    const gone = { ...live(), link: { state: "failed", reason: "stopped" } } as Snapshot;
    const listed = rows(gone).filter((r) => ["local", "openai", "cloudflare-named", "cloudflare-quick", "cloudflare-oauth-quick"].includes(r.id));
    expect(listed.map((r) => r.status?.label)).toEqual(Array(5).fill("Unavailable"));
    expect(lead(gone)).toContain("Unavailable".toLowerCase());
  });

  it("tells a failed OAuth Quick session from one that is still starting", () => {
    const tone = (s: "failed" | "auth_failed" | "stopped" | "connecting") => statusOf(live(view({ oauthQuick: { configured: true, state: s } })), "cloudflare-oauth-quick");
    expect([tone("failed"), tone("auth_failed"), tone("stopped"), tone("connecting")]).toEqual(["error", "error", "neutral", "warn"]);
  });
});

describe("Named Tunnel token rows", () => {
  const tokenButtons = (hasNamedToken: boolean): (string | undefined)[] => connectionsBlocks(state({ snapshot: live(view({ hasNamedToken })) }), "named", new Map())
    .flatMap((b) => (b.t === "rows" ? b.items : [])).find((r) => r.id === "named-token")!.buttons!.map((b) => b.action);

  it("offers Set when there is none, Update and Delete when there is one", () => {
    expect(tokenButtons(false)).toEqual(["cloudflare.setNamedToken"]);
    expect(tokenButtons(true)).toEqual(["cloudflare.setNamedToken", "cloudflare.removeNamedToken"]);
  });
});

describe("Local MCP and Quick tabs", () => {
  it("keeps both copies beside the local endpoint, each with its own action", () => {
    const blocks = connectionsBlocks(state({ snapshot: live() }), "local", new Map());
    const card = blocks.find((b) => b.t === "card")!;
    expect(card.buttons!.map((b) => b.action)).toEqual(["connections.copyUrl", "gateway.copyConnection"]);
    expect(blocks.filter((b) => b.t === "buttons")).toEqual([]);
  });

  it("lists no address row while Quick is off", () => {
    const rows = (s: Snapshot) => connectionsBlocks(state({ snapshot: s }), "quick", new Map()).flatMap((b) => (b.t === "rows" ? b.items.map((r) => r.id) : []));
    expect(rows(live(view({ quick: { configured: false }, oauthQuick: { configured: false } })))).toEqual(["quick-auth", "quick-limit"]);
    expect(rows(live())).toContain("quick-address");
  });
});
