import { describe, expect, it } from "vitest";
import type { IpcClient } from "../src/ui/ipc-client.js";
import { Coordination } from "../src/ui/coordination.js";

describe("the window's answer to the gateway's request for sign-in credentials", () => {
  it("is always 'unavailable': no account is reviewed for automatic sign-in, so nothing is stored or handed out", async () => {
    const handlers = new Map<string, (p: Record<string, unknown>) => Promise<unknown>>();
    const client = { request: async () => ({}), handle: (m: string, h: (p: Record<string, unknown>) => Promise<unknown>) => { handlers.set(m, h); }, onEvent: () => undefined, onClose: () => undefined } as unknown as IpcClient;
    const logged: string[] = [];
    const c = new Coordination({ windowInstanceId: "me", editor: "Code", environment: () => "local", label: () => "x", folders: () => [], bridgeCall: async () => ({}), approve: async () => ({}), log: (m: string) => { logged.push(m); } });
    await c.attach(client, { lease: { state: "none" } });
    const answer = await handlers.get("accounts.credentials.get")!({ provider: "chatgpt-web" });
    expect(answer).toEqual({ status: "unavailable" });
    expect(Object.keys(answer as object)).toEqual(["status"]);
    expect(logged.join("\n")).not.toContain("chatgpt-web");
  });
});
