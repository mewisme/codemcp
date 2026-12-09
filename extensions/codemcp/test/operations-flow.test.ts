import { describe, expect, it, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import type { OperationView } from "../src/ui/models.js";
import { chooseMode, deactivateFlow, reconcileFlow, setMode, stopEligibleAndDeactivate, stopOperation, type Choice, type FlowCoordination, type FlowDeps } from "../src/ui/operations-flow.js";
import { Coordination } from "../src/ui/coordination.js";
import { NOW, operation } from "./support/ui-state.js";

type Script = (title: string, items: Choice<unknown>[]) => unknown;

/** A UI whose Quick Pick answers come from a script; it records every pick it was asked. */
function harness(over: { gateway?: (m: string, p: Record<string, unknown>) => Promise<Record<string, unknown>>; pick?: Script } = {}) {
  const picks: { title: string; items: Choice<unknown>[] }[] = [];
  const infos: string[] = [];
  const warns: string[] = [];
  const gateway = vi.fn(over.gateway ?? (async () => ({})));
  const coord: FlowCoordination & { deactivate: ReturnType<typeof vi.fn>; reconcile: ReturnType<typeof vi.fn> } = { deactivate: vi.fn(async () => ({})), reconcile: vi.fn(async () => ({})) };
  const openOperations = vi.fn();
  const d: FlowDeps = {
    gateway,
    now: () => NOW,
    openOperations,
    refresh: vi.fn(async () => undefined),
    ui: {
      choose: <T>(title: string, _placeholder: string, items: Choice<T>[]): Promise<T | undefined> => { picks.push({ title, items }); return Promise.resolve(over.pick?.(title, items) as T | undefined); },
      info: (m) => { infos.push(m); },
      warn: (m) => { warns.push(m); },
    },
  };
  return { d, gateway, coord, picks, infos, warns, openOperations };
}
const byLabel = (label: string): Script => (_t, items) => items.find((i) => i.label === label)?.value;
const sentTo = (g: ReturnType<typeof harness>["gateway"], method: string): unknown[][] => g.mock.calls.filter(([m]) => m === method);
const busy = (): ProtocolError => new ProtocolError("InvalidRequest", "2 operation(s) still in flight");

describe("Stop one operation", () => {
  it("asks first (Cancel is the default line) and calls the gateway only after the person chose Stop", async () => {
    const h = harness({ pick: byLabel("Stop process"), gateway: async () => ({ operation: operation(), state: "terminating", confirmed: false }) });
    expect(await stopOperation(h.d, operation({ id: "p1" }))).toBe("requested");
    expect(h.picks[0]!.items[0]).toMatchObject({ label: "Cancel", value: false });
    expect(sentTo(h.gateway, "operations.stop")).toEqual([["operations.stop", { id: "p1" }]]);
  });
  it("Cancel and dismissing both leave the gateway untouched", async () => {
    for (const pick of [byLabel("Cancel"), () => undefined]) {
      const h = harness({ pick });
      expect(await stopOperation(h.d, operation())).toBe("cancelled");
      expect(h.gateway).not.toHaveBeenCalled();
      expect(h.infos).toEqual([]);
    }
  });
  it("tells 'requested' from 'confirmed': success is claimed only when the gateway confirmed the end", async () => {
    const requested = harness({ pick: byLabel("Stop process"), gateway: async () => ({ state: "cancel_requested", confirmed: false }) });
    expect(await stopOperation(requested.d, operation())).toBe("requested");
    expect(requested.infos[0]).toMatch(/not confirmed yet/);
    expect(requested.infos[0]).not.toMatch(/^Stopped/);
    const confirmed = harness({ pick: byLabel("Stop process"), gateway: async () => ({ state: "cancelled", confirmed: true }) });
    expect(await stopOperation(confirmed.d, operation())).toBe("stopped");
    expect(confirmed.infos[0]).toMatch(/^Stopped:/);
  });
  it("refuses an operation that cannot be stopped without asking the gateway, and says why", async () => {
    const h = harness({ pick: byLabel("Stop debug session") });
    const mine: OperationView = operation({ kind: "debug", owner: "user" });
    expect(await stopOperation(h.d, mine)).toBe("refused");
    expect(h.picks).toEqual([]);
    expect(h.gateway).not.toHaveBeenCalled();
    expect(h.warns[0]).toContain("your own session");
  });
  it("a gateway failure is thrown to the caller's error report, not reported as success", async () => {
    const h = harness({ pick: byLabel("Stop process"), gateway: async () => { throw new ProtocolError("InvalidRequest", "it is no longer running"); } });
    await expect(stopOperation(h.d, operation())).rejects.toThrow("no longer running");
    expect(h.infos).toEqual([]);
  });
});

describe("Deactivate", () => {
  it("deactivates directly when nothing blocks, with no prompt and no blocker lookup", async () => {
    const h = harness();
    expect(await deactivateFlow(h.d, h.coord)).toBe("deactivated");
    expect(h.coord.deactivate).toHaveBeenCalledWith(undefined);
    expect(h.picks).toEqual([]);
    expect(h.gateway).not.toHaveBeenCalled();
  });
  it("on a Busy refusal fetches the blockers and offers Stop eligible & Deactivate, Open Operations and Cancel, listing each blocker", async () => {
    const blockers = [operation({ id: "p1" }), operation({ id: "d1", kind: "debug", owner: "user", tool: "debug_start", summary: "my session" })];
    const h = harness({ gateway: async (m) => (m === "operations.blockers" ? { blockers, canDeactivate: false } : {}), pick: byLabel("Cancel") });
    h.coord.deactivate.mockRejectedValueOnce(busy());
    expect(await deactivateFlow(h.d, h.coord)).toBe("cancelled");
    const { title, items } = h.picks[0]!;
    expect(title).toBe("Deactivate is blocked by 2 running operations");
    expect(items.slice(0, 3).map((i) => i.label)).toEqual(["Stop eligible & Deactivate", "Open Operations", "Cancel"]);
    const listed = items.filter((i) => i.value === undefined && !i.separator);
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatchObject({ label: "Process: run_command: npm test", description: expect.stringMatching(/caller alice · running 2 min · Running/), detail: "CodeMCP can stop this." });
    expect(listed[1]!.detail).toContain("CodeMCP cannot stop this: This is your own session");
    expect(h.coord.deactivate).toHaveBeenCalledTimes(1);
  });
  it("Open Operations opens the page and stops nothing", async () => {
    const h = harness({ gateway: async () => ({ blockers: [operation()] }), pick: byLabel("Open Operations") });
    h.coord.deactivate.mockRejectedValueOnce(busy());
    expect(await deactivateFlow(h.d, h.coord)).toBe("opened");
    expect(h.openOperations).toHaveBeenCalledTimes(1);
    expect(h.coord.deactivate).toHaveBeenCalledTimes(1);
    expect(sentTo(h.gateway, "operations.stop")).toEqual([]);
  });
  it("Stop eligible & Deactivate from the blocker list deactivates with stopEligible and claims success only after the gateway did", async () => {
    const h = harness({ gateway: async () => ({ blockers: [operation()] }), pick: byLabel("Stop eligible & Deactivate") });
    h.coord.deactivate.mockRejectedValueOnce(busy());
    expect(await deactivateFlow(h.d, h.coord)).toBe("deactivated");
    expect(h.coord.deactivate).toHaveBeenLastCalledWith({ stopEligible: true });
    expect(h.infos).toEqual(["Stopped what CodeMCP could stop and deactivated this workspace."]);
  });
  it("if blockers remain after Stop eligible, no success is claimed and the list is offered again", async () => {
    const picks = ["Stop eligible & Deactivate", "Cancel"];
    const h = harness({ gateway: async () => ({ blockers: [operation()] }), pick: (t, items) => items.find((i) => i.label === picks.shift())?.value });
    h.coord.deactivate.mockRejectedValue(busy());
    expect(await deactivateFlow(h.d, h.coord)).toBe("cancelled");
    expect(h.infos).toEqual([]);
    expect(h.warns[0]).toMatch(/Deactivate did not complete: 1 operation is still running/);
    expect(h.picks).toHaveLength(2);
  });
  it("when none of the blockers can be stopped, Stop eligible explains instead of pretending", async () => {
    const h = harness({ gateway: async () => ({ blockers: [operation({ cancellable: false, terminable: false, stopDisabledReason: "It belongs to an earlier activation." })] }), pick: byLabel("Stop eligible & Deactivate") });
    h.coord.deactivate.mockRejectedValueOnce(busy());
    expect(await deactivateFlow(h.d, h.coord)).toBe("blocked");
    expect(h.coord.deactivate).toHaveBeenCalledTimes(1);
    expect(h.warns[0]).toContain("None of the blocking operations can be stopped");
  });
  it("a refusal that is not about running work (not the active window, lost link) is rethrown untouched and no blockers are fetched", async () => {
    const h = harness();
    h.coord.deactivate.mockRejectedValueOnce(new ProtocolError("NotActive", "this window is not the active workspace"));
    await expect(deactivateFlow(h.d, h.coord)).rejects.toThrow("not the active workspace");
    expect(h.gateway).not.toHaveBeenCalled();
    h.coord.deactivate.mockRejectedValueOnce(busy());
    h.gateway.mockResolvedValueOnce({ blockers: [] });
    await expect(deactivateFlow(h.d, h.coord)).rejects.toThrow("still in flight");
  });
});

describe("Stop eligible & Deactivate (the explicit command)", () => {
  it("lists what will be stopped and what cannot be, with counts, and deactivates only after the confirmation", async () => {
    const blockers = [operation({ id: "p1" }), operation({ id: "t1", kind: "test" }), operation({ id: "d1", kind: "debug", owner: "user" })];
    const h = harness({ gateway: async () => ({ blockers }), pick: byLabel("Stop eligible & Deactivate") });
    expect(await stopEligibleAndDeactivate(h.d, h.coord)).toBe("deactivated");
    const { items } = h.picks[0]!;
    expect(items[0]).toMatchObject({ label: "Cancel", value: false });
    expect(items[1]).toMatchObject({ label: "Stop eligible & Deactivate", description: "Stop 2 (1 process, 1 test run), then deactivate", detail: expect.stringContaining("1 cannot be stopped by CodeMCP") });
    expect(items.filter((i) => i.separator).map((i) => i.label)).toEqual(["Will be stopped", "Cannot be stopped by CodeMCP"]);
    expect(h.coord.deactivate).toHaveBeenCalledWith({ stopEligible: true });
  });
  it("Cancel and dismiss never reach the coordinator", async () => {
    for (const pick of [byLabel("Cancel"), () => undefined]) {
      const h = harness({ gateway: async () => ({ blockers: [operation()] }), pick });
      expect(await stopEligibleAndDeactivate(h.d, h.coord)).toBe("cancelled");
      expect(h.coord.deactivate).not.toHaveBeenCalled();
    }
  });
  it("still works (and says nothing to stop) when the blockers cannot be read", async () => {
    const h = harness({ gateway: async () => { throw new Error("no"); }, pick: byLabel("Stop eligible & Deactivate") });
    await stopEligibleAndDeactivate(h.d, h.coord);
    expect(h.picks[0]!.items[1]!.description).toBe("Nothing to stop; deactivate this workspace");
  });
});

describe("Reconcile", () => {
  const unknownOps = [operation({ id: "u1", state: "unknown", blocking: false, outcome: "unknown", tool: "run_command", summary: "make release" })];
  it("lists the unknown operations in the confirmation and reconciles only after the person says they checked", async () => {
    const h = harness({ gateway: async (m, p) => (m === "operations.list" ? (p["state"] === "unknown" ? { items: unknownOps } : { items: [] }) : {}), pick: byLabel("I checked: Reconcile workspace") });
    expect(await reconcileFlow(h.d, h.coord)).toBe("reconciled");
    expect(sentTo(h.gateway, "operations.list")[0]![1]).toEqual({ state: "unknown", limit: 100 });
    const { items } = h.picks[0]!;
    expect(items[0]).toMatchObject({ label: "Cancel", value: false });
    expect(items[1]!.description).toContain("1 unknown outcome will be marked reconciled by you, not stopped");
    expect(items.some((i) => i.label.includes("make release"))).toBe(true);
    expect(h.coord.reconcile).toHaveBeenCalledTimes(1);
    expect(h.coord.reconcile).toHaveBeenCalledWith(true);
    expect(h.infos[0]).toContain("did not stop or verify anything");
  });
  it("Cancel or dismissing never calls reconcile", async () => {
    for (const pick of [byLabel("Cancel"), () => undefined]) {
      const h = harness({ gateway: async () => ({ items: unknownOps }), pick });
      expect(await reconcileFlow(h.d, h.coord)).toBe("cancelled");
      expect(h.coord.reconcile).not.toHaveBeenCalled();
      expect(h.infos).toEqual([]);
    }
  });
  it("still asks (with an honest note) when there is nothing listed or the list could not be read", async () => {
    const h = harness({ gateway: async () => { throw new Error("down"); }, pick: byLabel("Cancel") });
    await reconcileFlow(h.d, h.coord);
    expect(h.picks[0]!.items[1]!.description).toContain("No unknown operation is listed");
  });
  it("Coordination.reconcile refuses without the acknowledgement and sends acknowledged:true with it", async () => {
    const sent: [string, Record<string, unknown>][] = [];
    const c = new Coordination({ windowInstanceId: "me", editor: "Code", environment: () => "local", label: () => "x", folders: () => [], bridgeCall: async () => ({}), approve: async () => ({}), log: () => undefined });
    const fake = { request: async (m: string, p: Record<string, unknown>) => { sent.push([m, p]); return {}; }, handle: () => undefined, onEvent: () => undefined, onClose: () => undefined };
    (c as unknown as { client: unknown }).client = fake;
    await expect(c.reconcile(false)).rejects.toThrow("needs the person's confirmation");
    expect(sent).toEqual([]);
    await c.reconcile(true);
    expect(sent).toEqual([["coordinator.reconcile", { acknowledged: true }]]);
  });
});

describe("Permission mode", () => {
  it("Full Control needs the explicit confirmation: the warning is shown, Cancel is the default, and policy.set carries confirmed:true only after it", async () => {
    const h = harness({ pick: byLabel("Enable Full Control") });
    expect(await setMode(h.d, "full_control")).toBe("set");
    const { title, items } = h.picks[0]!;
    expect(title).toBe("Turn on Full Control?");
    expect(items[0]).toMatchObject({ label: "Cancel", value: false });
    expect(items[1]!.detail).toContain("removes the approval prompts");
    expect(h.gateway.mock.calls).toEqual([["policy.set", { mode: "full_control", confirmed: true }]]);
    expect(h.infos).toEqual(["Permission mode: Full Control."]);
  });
  it("Cancel and dismissing leave the mode alone", async () => {
    for (const pick of [byLabel("Cancel"), () => undefined]) {
      const h = harness({ pick });
      expect(await setMode(h.d, "full_control")).toBe("cancelled");
      expect(h.gateway).not.toHaveBeenCalled();
      expect(h.infos).toEqual([]);
    }
  });
  it("every other mode applies without a confirmation and never sends confirmed", async () => {
    for (const mode of ["read_only", "ask", "auto_execute", "trusted_workspace"] as const) {
      const h = harness();
      expect(await setMode(h.d, mode)).toBe("set");
      expect(h.picks).toEqual([]);
      expect(h.gateway.mock.calls).toEqual([["policy.set", { mode }]]);
    }
  });
  it("a gateway refusal surfaces as an error and no success message", async () => {
    const h = harness({ gateway: async () => { throw new ProtocolError("InvalidRequest", "full_control needs confirmed"); } });
    await expect(setMode(h.d, "ask")).rejects.toThrow("needs confirmed");
    expect(h.infos).toEqual([]);
  });
  it("the Command Palette picker lists the five presets with the current one marked and returns only a real mode", async () => {
    const h = harness({ pick: (_t, items) => items.find((i) => i.label.startsWith("Read Only"))?.value });
    expect(await chooseMode(h.d, "ask")).toBe("read_only");
    expect(h.picks[0]!.items.map((i) => i.label)).toEqual(["Read Only", "Ask for Approval (current)", "Auto Execute", "Trusted Workspace", "Full Control"]);
    expect(await chooseMode(harness({ pick: () => "root" }).d, undefined)).toBeUndefined();
    expect(await chooseMode(harness().d, undefined)).toBeUndefined();
  });
});
