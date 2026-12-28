import { describe, expect, it } from "vitest";
import { effectiveMcpMode, McpMode, type McpModeName } from "../src/ui/mcp-mode.js";
import { freshView, pageOf } from "../src/ui/presentation/pages.js";
import { staleClientBlocks } from "../src/ui/presentation/whats-new-page.js";
import { info, snap, state } from "./support/ui-state.js";

function rig(o: { setting?: McpModeName; explicit?: boolean }) {
  const state = { setting: o.setting ?? "code", explicit: o.explicit ?? false, attachment: "1" as string | undefined, gateway: "direct" as McpModeName };
  const calls: string[] = [];
  const mode = new McpMode({
    requested: () => state.setting,
    explicit: () => state.explicit,
    attachment: () => state.attachment,
    request: async (method, payload) => {
      calls.push(method);
      if (method === "mcp.configure") state.gateway = payload["mode"] as McpModeName;
      const answer = { mode: state.gateway, toolCount: 90, publicToolCount: state.gateway === "code" ? 2 : 90, staleSessions: 0 };
      return method === "gateway.info" ? { mcp: answer } : answer;
    },
    log: () => undefined,
  });
  return { state, calls, mode };
}

describe("MCP tool mode", () => {
  it("does not change the gateway's mode on attach while the user has not set one", async () => {
    const r = rig({});
    await r.mode.sync();
    expect(r.calls).toEqual(["gateway.info"]);
    expect(effectiveMcpMode()).toBe("direct");
    expect(r.mode.view()).toMatchObject({ requested: "code", actual: { mode: "direct", publicToolCount: 90 } });
  });

  it("pushes an explicit setting on every attach, a changed one always, and forgets the mode when detached", async () => {
    const r = rig({ setting: "code", explicit: true });
    await r.mode.sync();
    await r.mode.sync();
    r.state.attachment = "2";
    await r.mode.sync();
    expect(r.calls).toEqual(["mcp.configure", "mcp.configure"]);
    expect(effectiveMcpMode()).toBe("code");

    r.state.setting = "direct";
    r.state.explicit = false;
    await r.mode.apply();
    expect(r.mode.view()).toMatchObject({ changed: true, actual: { mode: "direct" } });

    r.state.attachment = undefined;
    await r.mode.sync();
    expect(effectiveMcpMode()).toBeUndefined();
  });
});

describe("clients whose tool list may be old", () => {
  const client = { principal: "oauth:abc", label: "ChatGPT", fingerprint: "f1" };
  const view = async (contact?: Record<string, unknown>) => {
    const mode = new McpMode({
      requested: () => "code", explicit: () => false, attachment: () => "1", log: () => undefined,
      request: async () => ({ mcp: { mode: "code", toolCount: 90, publicToolCount: 2, staleSessions: 0, clients: [client], contacts: contact ? [{ principal: client.principal, label: client.label, ...contact }] : [] } }),
    });
    await mode.sync();
    return snap({ mcp: mode.view() });
  };
  const notice = async (contact?: Record<string, unknown>): Promise<string> => JSON.stringify(staleClientBlocks(await view(contact)));

  it("claims only what the gateway saw: not fetched, or connected without asking for the list", async () => {
    expect(await notice()).toMatch(/has not seen it fetch the current tool list/);
    expect(await notice({ initializeMs: 5000, listMs: null, refused: null })).toMatch(/connected at .* but did not ask for the tool list/);
    expect(await notice({ initializeMs: 5000, listMs: 6000 })).toMatch(/has not seen it fetch/);
  });

  it("lists in Diagnostics what each client asked for and was refused", async () => {
    const snapshot = await view({ discoverMs: 5000, refused: { method: "tools/list", code: -32001, atMs: 6000 } });
    const page = JSON.stringify(pageOf("diagnostics", state({ snapshot, info: info() }), freshView()));
    expect(page).toContain("What MCP clients asked for");
    expect(page).toContain("tools/list: not since the gateway started");
    expect(page).toContain("last refusal: tools/list -32001 at");
  });
});
