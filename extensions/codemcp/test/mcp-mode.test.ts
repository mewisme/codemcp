import { describe, expect, it } from "vitest";
import { effectiveMcpMode, McpMode, type McpModeName } from "../src/ui/mcp-mode.js";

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
