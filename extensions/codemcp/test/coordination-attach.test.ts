// What a window does with a gateway link whose first announcements fail or that closes while they run.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import type { IpcClient } from "../src/ui/ipc-client.js";
import { Coordination } from "../src/ui/coordination.js";

type Payload = Record<string, unknown>;
const NOBODY = { lease: { state: "none", windowId: null, generation: 0, workspaceIdentity: null, blockedReason: null }, windows: [] };

/** A window whose gateway answers `workspace.update` and the rest with `answer`. */
function windowWith(answer: (method: string, payload: Payload) => Promise<Payload>, label = "x") {
  const requests: { method: string; payload: Payload }[] = [];
  const links: boolean[] = [];
  let closed: () => void = () => undefined;
  const client = {
    request: (method: string, payload: Payload) => { requests.push({ method, payload }); return answer(method, payload); },
    handle: () => undefined, onEvent: () => undefined, onClose: (fn: () => void) => { closed = fn; },
  } as unknown as IpcClient;
  const c = new Coordination({
    windowInstanceId: "me", editor: "Code", environment: () => "local", environmentName: () => "wsl", label: () => label, folders: () => [],
    bridgeCall: async () => ({}), approve: async () => ({}), log: () => undefined,
  });
  onTestFinished(() => c.dispose());
  c.onLink((up) => links.push(up));
  return { c, requests, links, attach: () => c.attach(client, NOBODY), close: () => closed(), updates: () => requests.filter((r) => r.method === "workspace.update") };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a window whose folders the gateway refused", () => {
  const refuse = async (method: string): Promise<Payload> => {
    if (method === "workspace.update") throw new ProtocolError("InvalidRequest", "too many or oversized folders");
    return {};
  };

  it("is linked all the same, says why, and does not ask again for the same folders", async () => {
    const w = windowWith(refuse);
    await w.attach();
    expect(w.links).toEqual([true]);
    expect(w.c.view().problem).toEqual({ what: "folders", reason: "too many or oversized folders" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.updates()).toHaveLength(1);
  });

  it("gives that reason on Activate Here instead of an unrelated one", async () => {
    const w = windowWith(refuse);
    await w.attach();
    await expect(w.c.activate()).rejects.toThrow("too many or oversized folders");
    expect(w.requests.some((r) => r.method === "coordinator.activate")).toBe(false);
  });
});

it("announces the folders again when the gateway did not answer, and then has no problem left", async () => {
  let silent = 2;
  const w = windowWith(async (method) => {
    if (method === "workspace.update" && silent-- > 0) throw new ProtocolError("DeadlineExceeded", "no answer");
    return {};
  });
  await w.attach();
  expect(w.links).toEqual([true]);
  expect(w.c.view().problem).toMatchObject({ what: "folders" });
  await vi.advanceTimersByTimeAsync(4000);
  expect(w.c.view().problem).toBeUndefined();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(w.updates()).toHaveLength(3);
});

it("stops announcing after a few tries, and never on a link that closed", async () => {
  const silent = async (method: string): Promise<Payload> => { if (method === "workspace.update") throw new ProtocolError("DeadlineExceeded", "no answer"); return {}; };
  const w = windowWith(silent);
  await w.attach();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(w.updates()).toHaveLength(6);
  const gone = windowWith(silent);
  await gone.attach();
  gone.close();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(gone.updates()).toHaveLength(1);
});

it.each(["workspace.update", "workspace.hostState"])("reports a link that closes during %s only as down", async (during) => {
  const w = windowWith(async (method) => {
    if (method === during) {
      w.close();
      throw new ProtocolError("TransportUnavailable", "gateway connection closed");
    }
    return {};
  });
  await w.attach();
  expect(w.links).toEqual([false]);
  expect(w.c.view().state).toBe("unknown");
});

it("cuts a long name to what the gateway takes, never inside a character", async () => {
  const w = windowWith(async () => ({}), `a${"é".repeat(200)}`);
  await w.attach();
  const label = w.updates()[0]!.payload["label"] as string;
  expect(label).toBe(`a${"é".repeat(127)}`);
  expect(new TextEncoder().encode(label)).toHaveLength(255);
});

it("sends the shown environment beside the one the workspace identity is made of", async () => {
  const w = windowWith(async () => ({}));
  await w.attach();
  expect(w.updates()[0]!.payload).toMatchObject({ environment: "local", environmentName: "wsl" });
});
