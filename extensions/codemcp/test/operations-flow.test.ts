import { describe, expect, it, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import type { OperationView } from "../src/ui/models.js";
import { chooseMode, deactivateFlow, reconcileFlow, setMode, stopEligibleAndDeactivate, stopOperation, workEndedBySwitch, type Choice, type FlowCoordination, type FlowDeps } from "../src/ui/operations-flow.js";
import { Coordination } from "../src/ui/coordination.js";
import { NOW, operation } from "./support/ui-state.js";

type Script = (title: string, items: Choice<unknown>[]) => unknown;

/** A UI whose answers come from a script; it records every choice and every confirmation it was asked. A confirmation is refused unless `yes`. */
function harness(over: { gateway?: (m: string, p: Record<string, unknown>) => Promise<Record<string, unknown>>; pick?: Script; yes?: boolean; lease?: string } = {}) {
  const asked: { title: string; detail: string; button: string }[] = [];
  const picks: { title: string; items: Choice<unknown>[] }[] = [];
  const infos: string[] = [];
  const warns: string[] = [];
  const gateway = vi.fn(over.gateway ?? (async () => ({})));
  const coord: FlowCoordination & { deactivate: ReturnType<typeof vi.fn>; reconcile: ReturnType<typeof vi.fn> } = { deactivate: vi.fn(async () => ({})), reconcile: vi.fn(async () => ({ reconciled: true })), view: () => ({ state: over.lease ?? "blocked" }) };
  const openOperations = vi.fn();
  const d: FlowDeps = {
    gateway,
    now: () => NOW,
    openOperations,
    refresh: vi.fn(async () => undefined),
    ui: {
      choose: <T>(title: string, _placeholder: string, items: Choice<T>[]): Promise<T | undefined> => { picks.push({ title, items }); return Promise.resolve(over.pick?.(title, items) as T | undefined); },
      confirm: (title, detail, button) => { asked.push({ title, detail, button }); return Promise.resolve(over.yes === true); },
      info: (m) => { infos.push(m); },
      warn: (m) => { warns.push(m); },
    },
  };
  return { d, gateway, coord, picks, asked, infos, warns, openOperations };
}
const byLabel = (label: string): Script => (_t, items) => items.find((i) => i.label === label)?.value;
const sentTo = (g: ReturnType<typeof harness>["gateway"], method: string): unknown[][] => g.mock.calls.filter(([m]) => m === method);
const busy = (): ProtocolError => new ProtocolError("InvalidRequest", "2 operation(s) still in flight");

describe("Stop one operation", () => {
  it("asks a confirmation naming the consequences and calls the gateway only after the person confirmed", async () => {
    const h = harness({ yes: true, gateway: async () => ({ operation: operation(), state: "terminating", confirmed: false }) });
    expect(await stopOperation(h.d, operation({ id: "p1" }))).toBe("requested");
    expect(h.picks).toEqual([]);
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0]).toMatchObject({ title: "Stop process?", button: "Stop operation" });
    expect(h.asked[0]!.detail).toContain("alice");
    expect(sentTo(h.gateway, "operations.stop")).toEqual([["operations.stop", { id: "p1" }]]);
  });
  it("a refused confirmation leaves the gateway untouched", async () => {
    const h = harness();
    expect(await stopOperation(h.d, operation())).toBe("cancelled");
    expect(h.gateway).not.toHaveBeenCalled();
    expect(h.infos).toEqual([]);
  });
  it("tells 'requested' from 'confirmed': success is claimed only when the gateway confirmed the end", async () => {
    const requested = harness({ yes: true, gateway: async () => ({ state: "cancel_requested", confirmed: false }) });
    expect(await stopOperation(requested.d, operation())).toBe("requested");
    expect(requested.infos[0]).toMatch(/not confirmed yet/);
    expect(requested.infos[0]).not.toMatch(/^Stopped/);
    const confirmed = harness({ yes: true, gateway: async () => ({ state: "cancelled", confirmed: true }) });
    expect(await stopOperation(confirmed.d, operation())).toBe("stopped");
    expect(confirmed.infos[0]).toMatch(/^Stopped:/);
  });
  it("refuses an operation that cannot be stopped without asking the gateway, and says why", async () => {
    const h = harness({ yes: true });
    const mine: OperationView = operation({ kind: "debug", owner: "user" });
    expect(await stopOperation(h.d, mine)).toBe("refused");
    expect(h.asked).toEqual([]);
    expect(h.gateway).not.toHaveBeenCalled();
    expect(h.warns[0]).toContain("your own session");
  });
  it("a gateway failure is thrown to the caller's error report, not reported as success", async () => {
    const h = harness({ yes: true, gateway: async () => { throw new ProtocolError("InvalidRequest", "it is no longer running"); } });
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
  it("on a Busy refusal fetches the blockers and offers Stop eligible & Deactivate, Open Operations without a Cancel line, listing each blocker", async () => {
    const blockers = [operation({ id: "p1" }), operation({ id: "d1", kind: "debug", owner: "user", tool: "debug_start", summary: "my session" })];
    const h = harness({ gateway: async (m) => (m === "operations.blockers" ? { blockers, canDeactivate: false } : {}), pick: () => undefined });
    h.coord.deactivate.mockRejectedValueOnce(busy());
    expect(await deactivateFlow(h.d, h.coord)).toBe("cancelled");
    const { title, items } = h.picks[0]!;
    expect(title).toBe("Deactivate is blocked by 2 running operations");
    expect(items.slice(0, 2).map((i) => i.label)).toEqual(["Stop eligible & Deactivate", "Open Operations"]);
    expect(items.map((i) => i.label)).not.toContain("Cancel");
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
    const picks = ["Stop eligible & Deactivate"];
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
  it("confirms what will be stopped and what cannot be, with counts, and deactivates only after the confirmation", async () => {
    const blockers = [operation({ id: "p1" }), operation({ id: "t1", kind: "test" }), operation({ id: "d1", kind: "debug", owner: "user" })];
    const h = harness({ yes: true, gateway: async () => ({ blockers }) });
    expect(await stopEligibleAndDeactivate(h.d, h.coord)).toBe("deactivated");
    expect(h.picks).toEqual([]);
    const { detail, button } = h.asked[0]!;
    expect(button).toBe("Stop eligible & Deactivate");
    expect(detail).toContain("Stop 2 (1 process, 1 test run), then deactivate");
    expect(detail).toContain("1 cannot be stopped by CodeMCP");
    expect(detail.split("\n")).toEqual(expect.arrayContaining(["Will be stopped", "Cannot be stopped by CodeMCP"]));
    expect(h.coord.deactivate).toHaveBeenCalledWith({ stopEligible: true });
  });
  it("a refused confirmation never reaches the coordinator", async () => {
    const h = harness({ gateway: async () => ({ blockers: [operation()] }) });
    expect(await stopEligibleAndDeactivate(h.d, h.coord)).toBe("cancelled");
    expect(h.coord.deactivate).not.toHaveBeenCalled();
  });
  it("still works (and says nothing to stop) when the blockers cannot be read", async () => {
    const h = harness({ yes: true, gateway: async () => { throw new Error("no"); } });
    await stopEligibleAndDeactivate(h.d, h.coord);
    expect(h.asked[0]!.detail).toContain("Nothing to stop; deactivate this workspace");
  });
});

describe("What a switch to another window ends", () => {
  it("counts and names the running work, subagent runs included, and leaves out what survives", async () => {
    const items = [
      operation({ id: "p1", summary: "npm run dev" }),
      operation({ id: "s1", kind: "subagent", blocking: false, summary: "refactor the parser" }),
      operation({ id: "d1", kind: "debug", owner: "user", summary: "my session" }),
      operation({ id: "old", state: "completed", blocking: false, summary: "finished long ago" }),
    ];
    const text = (await workEndedBySwitch(harness({ gateway: async () => ({ items, hostAnswered: true }) }).d)).join("\n");
    expect(text).toContain("2 operations are still running there");
    expect(text).toContain("npm run dev");
    expect(text).toContain("refactor the parser");
    expect(text).not.toContain("my session");
    expect(text).not.toContain("finished long ago");
  });
  it("is empty when nothing runs, and admits when it could not be checked", async () => {
    expect(await workEndedBySwitch(harness({ gateway: async () => ({ items: [], hostAnswered: true }) }).d)).toEqual([]);
    for (const gateway of [async () => ({ items: [], hostAnswered: false }), async () => { throw new Error("down"); }]) {
      expect((await workEndedBySwitch(harness({ gateway }).d)).join()).toContain("could not check");
    }
  });
});

describe("Reconcile", () => {
  const unknownOps = [operation({ id: "u1", state: "unknown", blocking: false, outcome: "unknown", tool: "run_command", summary: "make release" })];
  it("lists the unknown operations in the confirmation and reconciles only after the person says they checked", async () => {
    const h = harness({ yes: true, gateway: async (m, p) => (m === "operations.list" ? (p["state"] === "unknown" ? { items: unknownOps } : { items: [] }) : {}) });
    expect(await reconcileFlow(h.d, h.coord)).toBe("reconciled");
    expect(sentTo(h.gateway, "operations.list")[0]![1]).toEqual({ state: "unknown", limit: 100 });
    expect(h.asked[0]!.button).toBe("I checked: Reconcile workspace");
    expect(h.asked[0]!.detail).toContain("1 unknown outcome will be marked reconciled by you, not stopped");
    expect(h.asked[0]!.detail).toContain("make release");
    expect(h.coord.reconcile).toHaveBeenCalledTimes(1);
    expect(h.coord.reconcile).toHaveBeenCalledWith(true);
    expect(h.infos[0]).toContain("did not stop or verify anything");
  });
  it("names a call that still runs because the handoff stopped waiting for it, and says it will be stopped", async () => {
    const running = [operation({ id: "r1", state: "running", blocking: true, tool: "run_command", summary: "make all" })];
    const h = harness({ yes: true, gateway: async (m, p) => (m === "operations.list" && p["blockingOnly"] === true ? { items: running } : { items: [] }) });
    await reconcileFlow(h.d, h.coord);
    expect(h.asked[0]!.detail).toContain("1 call is still running; reconciling stops it");
    expect(h.asked[0]!.detail).toContain("make all");
    expect(h.asked[0]!.detail).not.toContain("No unknown operation is listed");
  });
  it("in an active workspace names no running call as stopped, and says that the workspace stays", async () => {
    const running = [operation({ id: "r1", state: "running", blocking: true, summary: "make all" })];
    const h = harness({ yes: true, lease: "active", gateway: async (_m, p) => ({ items: p["state"] === "unknown" ? unknownOps : running }) });
    expect(await reconcileFlow(h.d, h.coord)).toBe("reconciled");
    expect(h.asked[0]!.detail).toContain("make release");
    expect(h.asked[0]!.detail).not.toContain("make all");
    expect(h.asked[0]!.detail).toContain("Calls that still run are not touched");
    expect(h.infos[0]).toContain("stays active");
  });
  it("claims nothing when the gateway reconciled nothing", async () => {
    const h = harness({ yes: true, lease: "active" });
    h.coord.reconcile.mockResolvedValueOnce({ reconciled: false, hostReconciled: 0 });
    expect(await reconcileFlow(h.d, h.coord)).toBe("nothing");
    expect(h.infos).toEqual([]);
    expect(h.warns[0]).toContain("nothing to reconcile");
    h.coord.reconcile.mockResolvedValueOnce({ reconciled: false, hostReconciled: 1 });
    expect(await reconcileFlow(h.d, h.coord)).toBe("reconciled");
  });
  it("a refused confirmation never calls reconcile", async () => {
    const h = harness({ gateway: async () => ({ items: unknownOps }) });
    expect(await reconcileFlow(h.d, h.coord)).toBe("cancelled");
    expect(h.coord.reconcile).not.toHaveBeenCalled();
    expect(h.infos).toEqual([]);
  });
  it("still asks (with an honest note) when there is nothing listed or the list could not be read", async () => {
    const h = harness({ gateway: async () => { throw new Error("down"); } });
    await reconcileFlow(h.d, h.coord);
    expect(h.asked[0]!.detail).toContain("No unknown operation is listed");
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
  it("Full Control needs the explicit confirmation with its consequences, and policy.set carries confirmed:true only after it", async () => {
    const h = harness({ yes: true });
    expect(await setMode(h.d, "full_control")).toBe("set");
    expect(h.picks).toEqual([]);
    expect(h.asked[0]).toMatchObject({ title: "Turn on Full Control?", button: "Enable Full Control", detail: expect.stringContaining("removes the approval prompts") });
    expect(h.gateway.mock.calls).toEqual([["policy.set", { mode: "full_control", confirmed: true }]]);
    expect(h.infos).toEqual(["Permission mode: Full Control."]);
  });
  it("a refused confirmation leaves the mode alone", async () => {
    const h = harness();
    expect(await setMode(h.d, "full_control")).toBe("cancelled");
    expect(h.gateway).not.toHaveBeenCalled();
    expect(h.infos).toEqual([]);
  });
  it("every other mode applies without a confirmation and never sends confirmed", async () => {
    for (const mode of ["read_only", "ask", "auto_execute", "trusted_workspace"] as const) {
      const h = harness();
      expect(await setMode(h.d, mode)).toBe("set");
      expect(h.asked).toEqual([]);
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
    expect(h.picks[0]!.items.filter((i) => i.selected).map((i) => i.value)).toEqual(["ask"]);
    expect(await chooseMode(harness({ pick: () => "root" }).d, undefined)).toBeUndefined();
    expect(await chooseMode(harness().d, undefined)).toBeUndefined();
  });
});
