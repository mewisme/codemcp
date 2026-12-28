import { describe, expect, it, vi } from "vitest";
import { isDangerButton } from "../src/ui/danger-buttons.js";
import { workEndedBySwitch } from "../src/ui/operations-flow.js";
import { mayActivateHere, switchPrompt } from "../src/ui/switch-confirm.js";
import type { OperationView } from "../src/ui/models.js";
import { NOW, operation } from "./support/ui-state.js";

const promptFor = async (items: OperationView[], hostAnswered = true) =>
  switchPrompt({ holder: "project-alpha", work: await workEndedBySwitch({ now: () => NOW, gateway: async () => ({ items, hostAnswered }) }) }, "demo-project");

const OTHER = { state: "active", role: "other", holderLabel: "api" } as const;
const WORK = { waiting: [], uncertain: [], stopped: [], unknown: false };

describe("activating while another window holds the workspace", () => {
  it("asks first, naming that window and the work that ends there, and follows the answer", async () => {
    for (const answer of [true, false]) {
      const confirm = vi.fn(async () => answer);
      // The command can be run with an unrelated argument (a menu passes its item): that is no confirmation.
      expect(await mayActivateHere(OTHER, { confirmed: "yes" }, async () => WORK, confirm)).toBe(answer);
      expect(confirm).toHaveBeenCalledWith({ holder: "api", work: WORK });
    }
  });

  it("does not ask when nothing is taken from another window, or the request is already confirmed", async () => {
    const confirm = vi.fn(async () => false);
    const work = vi.fn(async () => WORK);
    expect(await mayActivateHere({ state: "none", role: "other", holderLabel: null }, undefined, work, confirm)).toBe(true);
    expect(await mayActivateHere({ ...OTHER, role: "holder" }, undefined, work, confirm)).toBe(true);
    expect(await mayActivateHere(OTHER, { confirmed: true }, work, confirm)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });
});

describe("the switch question", () => {
  it("names source and destination and counts one process on the button", async () => {
    const p = await promptFor([operation({ id: "p1", summary: "npm run dev" })]);
    expect(p.title).toBe("Switch to demo-project?");
    expect(p.detail).toContain("Active now: project-alpha\nAbout to activate: demo-project");
    expect(p.detail).toContain("npm run dev");
    expect(p.button).toBe("Stop 1 process and switch");
    expect(isDangerButton(p.button)).toBe(true);
  });

  it("counts many of one kind", async () => {
    const p = await promptFor([operation({ id: "p1" }), operation({ id: "p2" }), operation({ id: "p3" })]);
    expect(p.button).toBe("Stop 3 processes and switch");
  });

  it("separates what is stopped from the calls that are waited for, and leaves out what survives", async () => {
    const p = await promptFor([
      operation({ id: "c1", kind: "call", summary: "cargo build" }),
      operation({ id: "e1", kind: "eval_cell", parentId: "c1", summary: "inside the call" }),
      operation({ id: "p1", summary: "npm run dev" }),
      operation({ id: "s1", kind: "subagent", blocking: false, summary: "refactor the parser" }),
      operation({ id: "d1", kind: "debug", owner: "user", summary: "my session" }),
      operation({ id: "old", state: "completed", blocking: false, summary: "finished long ago" }),
    ]);
    expect(p.button).toBe("Stop 1 process, 1 subagent run and switch");
    expect(p.detail.indexOf("Waited for (1 tool call)")).toBeLessThan(p.detail.indexOf("cargo build"));
    expect(p.detail.indexOf("refactor the parser")).toBeLessThan(p.detail.indexOf("Waited for"));
    expect(p.detail).toContain("the switch is blocked and the calls keep running");
    for (const left of ["inside the call", "my session", "finished long ago"]) expect(p.detail).not.toContain(left);
  });

  it("does not promise to wait out a call with an unknown outcome", async () => {
    const p = await promptFor([operation({ id: "c1", kind: "call", state: "unknown", summary: "git push" })]);
    expect(p.button).toBe("Activate here");
    expect(p.detail).toContain("Outcome unknown");
    expect(p.detail).not.toContain("Waited for (");
  });

  it("reads every page of work, so an old server is not missed", async () => {
    const pages = [{ items: [operation({ id: "old", state: "completed", blocking: false })], hostAnswered: true, nextCursor: "1" }, { items: [operation({ id: "p1", summary: "dev server" })], hostAnswered: true }];
    const work = await workEndedBySwitch({ now: () => NOW, gateway: async (_method, params) => pages[(params as { cursor?: string }).cursor === "1" ? 1 : 0]! });
    expect(work.stopped.map((r) => r.title)).toEqual(["run_command: dev server"]);
    expect(work.unknown).toBe(false);
  });

  it("claims no stop when only calls run, and admits when the work could not be checked", async () => {
    const calls = await promptFor([operation({ id: "c1", kind: "call" })]);
    expect(calls.button).toBe("Wait for calls and switch");
    expect(isDangerButton(calls.button)).toBe(false);
    const unknown = await promptFor([], false);
    expect(unknown.detail).toContain("could not check");
    expect(unknown.button).toBe("Stop running work and switch");
    expect((await promptFor([])).button).toBe("Activate here");
  });

  it("cancel does not go on", async () => {
    const confirm = vi.fn(async () => false);
    expect(await mayActivateHere(OTHER, undefined, async () => WORK, confirm)).toBe(false);
  });
});
