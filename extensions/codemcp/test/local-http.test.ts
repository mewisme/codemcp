import { describe, expect, it } from "vitest";
import { cachedStateDir } from "../src/ui/endpoint.js";
import { LocalHttp, type LocalDescriptor } from "../src/ui/local-http.js";
import { switchOn } from "../src/ui/switch-on.js";

function harness(initial = false) {
  const st = {
    setting: initial,
    chosen: initial,
    attachment: "100" as string | undefined,
    calls: [] as { method: string; payload: Record<string, unknown> }[],
    down: false,
    reply: undefined as Record<string, unknown> | undefined,
    descriptor: undefined as LocalDescriptor | undefined,
    logs: [] as string[],
  };
  const t = new LocalHttp({
    setting: () => st.setting,
    chosen: () => st.chosen,
    update: async (v) => { st.setting = v; st.chosen = true; },
    attachment: () => st.attachment,
    request: async (method, payload) => {
      st.calls.push({ method, payload });
      if (st.down) throw new Error("gateway unreachable");
      if (st.reply) return st.reply;
      const on = payload["enabled"] === true;
      if (on) st.descriptor = { url: "http://127.0.0.1:5000/mcp", token: "LOCAL-BEARER-TOKEN" };
      else st.descriptor = undefined;
      return { enabled: on, url: on ? "http://127.0.0.1:5000/mcp" : null, error: null };
    },
    descriptor: async () => st.descriptor,
    log: (l) => st.logs.push(l),
  });
  return { st, t };
}
const methods = (st: { calls: { method: string }[] }) => st.calls.map((c) => c.method);

it("asks the gateway binary for the state folder once, and again only after a failure", async () => {
  let asked = 0;
  let broken = true;
  const dir = cachedStateDir(async () => { asked += 1; if (broken) throw new Error("no answer"); return "/state"; });
  await expect(Promise.all([dir(), dir()])).rejects.toThrow("no answer");
  expect(asked).toBe(1);
  broken = false;
  expect([await dir(), await dir()]).toEqual(["/state", "/state"]);
  expect(asked).toBe(2);
});

describe("LocalHttp", () => {
  it.each(["false", "true", null, 1])("stays off for the setting %j, which is no switch position", async (value) => {
    const h = harness();
    h.st.chosen = true;
    h.st.setting = switchOn({ get: () => value }, "localHttp.enabled");
    await h.t.sync();
    expect(h.st.calls).toEqual([{ method: "localhttp.configure", payload: { enabled: false } }]);
    expect(h.t.view().enabled).toBe(false);
  });
  it("pushes an off the owner chose only once per gateway, and only asks while nothing was chosen", async () => {
    const h = harness();
    await h.t.sync("attach");
    await h.t.sync("attach");
    expect(h.st.calls).toEqual([{ method: "localhttp.status", payload: {} }]);
    h.st.chosen = true;
    h.st.attachment = "200";
    await h.t.sync("attach");
    await h.t.sync("attach");
    expect(h.st.calls.slice(1)).toEqual([{ method: "localhttp.configure", payload: { enabled: false, onAttach: true } }]);
    expect(h.t.view()).toMatchObject({ enabled: false, actual: { enabled: false, url: null, error: null }, descriptorPresent: false });
  });

  it("enabling pushes once and publishes the descriptor view; repeating is idempotent", async () => {
    const h = harness();
    await h.t.sync();
    await h.t.setEnabled(true);
    await h.t.sync();
    expect(h.st.calls.map((c) => c.payload["enabled"])).toEqual([undefined, true]);
    expect(h.t.view()).toMatchObject({ enabled: true, actual: { enabled: true, url: "http://127.0.0.1:5000/mcp" }, descriptorPresent: true });
    expect(JSON.stringify(h.t.view())).not.toContain("LOCAL-BEARER-TOKEN");
  });

  it("re-pushes after the gateway is replaced, and not while detached", async () => {
    const h = harness(true);
    await h.t.sync();
    h.st.attachment = undefined;
    await h.t.sync();
    expect(h.st.calls).toHaveLength(1);
    expect(h.t.view().stale).toBe(true);
    h.st.attachment = "200";
    await h.t.sync();
    expect(h.st.calls).toHaveLength(2);
    expect(h.t.view().stale).toBeUndefined();
  });

  it("keeps the requested and the actual state apart when the gateway refuses", async () => {
    const h = harness(true);
    h.st.reply = { enabled: false, url: null, error: "address in use C:\\Users\\mew\\x" };
    await h.t.sync();
    expect(h.t.view().enabled).toBe(true);
    expect(h.t.view().actual).toMatchObject({ enabled: false });
    expect(h.t.view().actual?.error).not.toContain("mew");
    await expect(h.t.copyConnection(async () => true, async () => undefined)).rejects.toThrow("Turn on Local MCP HTTP first.");
  });

  it("keeps the last known view when the gateway cannot be asked, and retries the push", async () => {
    const h = harness(true);
    await h.t.sync();
    h.st.down = true;
    await h.t.refresh();
    expect(h.t.view()).toMatchObject({ stale: true, actual: { enabled: true } });
    await h.t.sync();
    expect(h.t.view()).toMatchObject({ stale: true, enabled: true, actual: { enabled: true } });
    h.st.down = false;
    await h.t.sync();
    expect(h.t.view().stale).toBeUndefined();
  });

  it("turns off what another open editor turned on only when the owner asks here", async () => {
    const h = harness();
    h.st.chosen = true;
    h.st.reply = { enabled: true, url: "http://127.0.0.1:5000/mcp", error: null, heldByAnotherEditor: true };
    await h.t.sync("attach");
    await h.t.sync("attach");
    expect(h.st.calls).toHaveLength(1);
    expect(h.t.view().elsewhere).toBe(true);
    h.st.reply = undefined;
    await h.t.setEnabled(false);
    expect(h.st.calls.at(-1)).toEqual({ method: "localhttp.configure", payload: { enabled: false } });
    expect(h.t.view().elsewhere).toBeUndefined();
  });

  it("never issues tunnel or OAuth requests", async () => {
    const h = harness();
    await h.t.sync();
    await h.t.setEnabled(true);
    await h.t.setEnabled(false);
    await h.t.refresh();
    expect(methods(h.st).every((m) => m === "localhttp.configure" || m === "localhttp.status")).toBe(true);
  });

  it("a double click on turn on pushes a single enable", async () => {
    const h = harness();
    await Promise.all([h.t.setEnabled(true), h.t.setEnabled(true)]);
    expect(h.st.calls.filter((c) => c.payload["enabled"] === true)).toHaveLength(1);
  });

  it("refuses to copy the connection while off, without asking or reading the descriptor", async () => {
    const h = harness();
    await h.t.sync();
    let asked = 0;
    await expect(h.t.copyConnection(async () => { asked++; return true; }, async () => undefined)).rejects.toThrow("Turn on Local MCP HTTP first");
    expect(asked).toBe(0);
  });

  it("copies only after the user confirms and only if the descriptor exists", async () => {
    const h = harness(true);
    await h.t.sync();
    const out: string[] = [];
    expect(await h.t.copyConnection(async () => false, async (t) => void out.push(t))).toBe(false);
    expect(out).toEqual([]);
    h.st.descriptor = undefined;
    await expect(h.t.copyConnection(async () => true, async (t) => void out.push(t))).rejects.toThrow("not published");
    h.st.descriptor = { url: "http://127.0.0.1:5000/mcp", token: "LOCAL-BEARER-TOKEN" };
    expect(await h.t.copyConnection(async () => true, async (t) => void out.push(t))).toBe(true);
    expect(JSON.parse(out[0]!)).toEqual({ type: "http", url: "http://127.0.0.1:5000/mcp", headers: { Authorization: "Bearer LOCAL-BEARER-TOKEN" } });
  });

  it("turning it off after copying refuses again", async () => {
    const h = harness(true);
    await h.t.sync();
    await h.t.setEnabled(false);
    await expect(h.t.copyConnection(async () => true, async () => undefined)).rejects.toThrow("Turn on Local MCP HTTP first.");
  });
});
