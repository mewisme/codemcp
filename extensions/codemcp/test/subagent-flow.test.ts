// Cancelling a run and changing the limits: only after an explicit choice, never over settings that could not be read, and the
// message afterwards says what the gateway reported.
import { describe, expect, it } from "vitest";
import { isDangerButton } from "../src/ui/danger-buttons.js";
import { addPathDeny, cancelRun, disableSubagent, enableSubagent, removePathDeny, setBudget, setMaxRunning, setScopeCeiling, type SubagentFlowDeps } from "../src/ui/subagent-flow.js";
import { parseSubagentStatus } from "../src/ui/subagent.js";
import { RUN, RUN_ID_A, RUN_ID_B, STATUS } from "./support/subagent.js";
import { state } from "./support/ui-state.js";

type Json = Record<string, unknown>;

function rig(over: { config?: Json; fault?: string; unread?: boolean; runs?: Json[]; after?: Json; confirm?: boolean; choose?: string; input?: string; refuse?: boolean; idle?: boolean } = {}) {
  const calls: [string, Json][] = [];
  const said: string[] = [];
  const asked: string[] = [];
  const told: string[] = [];
  const gw: Json = { ...STATUS, config: { ...STATUS.config, ...over.config }, fault: over.fault ?? null, ...(over.idle ? { running: 0, queued: 0 } : { running: 1, queued: 1 }) };
  const d: SubagentFlowDeps = {
    gateway: async (method, payload) => {
      if (method !== "subagent.runs") calls.push([method, payload]);
      if (method === "subagent.runs") return { runs: over.runs ?? [RUN] };
      if (method === "subagent.cancel") return over.after ?? { ...RUN, state: "cancelled" };
      if (over.refuse) throw new Error("the settings changed meanwhile");
      gw["config"] = { ...(gw["config"] as Json), ...(payload["patch"] as Json) };
      return gw;
    },
    ui: {
      choose: async (_t, _p, items) => items.find((i) => i.label.includes(over.choose ?? "\0"))?.value,
      confirm: async (_t, detail, button) => { asked.push(button); told.push(detail); return over.confirm ?? true; },
      input: async (o) => (over.input === undefined || o.validate(over.input) ? undefined : over.input),
      info: (m) => said.push(`info: ${m}`),
      warn: (m) => said.push(`warn: ${m}`),
    },
    state: () => state(over.unread ? {} : { subagent: parseSubagentStatus(gw)! }),
    refresh: async () => undefined,
  };
  return { d, calls, said, asked, told };
}
const patches = (r: ReturnType<typeof rig>): unknown[] => r.calls.map(([m, p]) => (m === "subagent.configure" ? p["patch"] : m));

describe("cancelling a run", () => {
  it("asks with a danger button and cancels exactly that run", async () => {
    const no = rig({ confirm: false });
    await cancelRun(no.d, RUN_ID_A);
    expect(no.calls).toEqual([]);
    expect(isDangerButton(no.asked[0]!)).toBe(true);
    const yes = rig();
    await cancelRun(yes.d, RUN_ID_A);
    expect(yes.calls).toEqual([["subagent.cancel", { runId: RUN_ID_A }]]);
    expect(yes.said[0]).toMatch(/^info: /);
  });
  it("sends nothing for a run that is not listed, malformed, or already ended", async () => {
    for (const id of [RUN_ID_B, "magent-0001", ""]) {
      const r = rig();
      await cancelRun(r.d, id);
      expect(r.calls, id).toEqual([]);
      expect(r.said, id).toHaveLength(1);
    }
    const ended = rig({ runs: [{ ...RUN, state: "completed" }] });
    await cancelRun(ended.d, RUN_ID_A);
    expect(ended.calls).toEqual([]);
  });
  it("says cancelled only when the gateway did", async () => {
    for (const after of [{ ...RUN, state: "unknown" }, { ...RUN, state: "running" }, { nonsense: true }]) {
      const r = rig({ after });
      await cancelRun(r.d, RUN_ID_A);
      expect(r.said[0], String(after)).toMatch(/^warn: /);
    }
  });
});

describe("the limits", () => {
  const all = [enableSubagent, disableSubagent, setScopeCeiling, setBudget, setMaxRunning, addPathDeny, removePathDeny];
  it("writes nothing while the settings are unknown or could not be read", async () => {
    for (const f of all) for (const over of [{ unread: true }, { fault: "malformed" }]) {
      const r = rig({ ...over, choose: "", input: "2" });
      await f(r.d);
      expect(r.calls, f.name).toEqual([]);
      expect(r.said[0], f.name).toMatch(/^warn: /);
    }
  });
  it("asks before turning subagents off, not before turning them on", async () => {
    const off = rig({ confirm: false });
    await disableSubagent(off.d);
    expect([off.calls, off.asked.length]).toEqual([[], 1]);
    expect(off.told[0]).toContain("2 unfinished runs will be cancelled");
    const quiet = rig({ confirm: false, idle: true });
    await disableSubagent(quiet.d);
    expect(quiet.told[0]).not.toContain("cancelled");
    const on = rig({ config: { enabled: false } });
    await enableSubagent(on.d);
    expect([patches(on), on.asked]).toEqual([[{ enabled: true }], []]);
  });
  it("asks before runs may write files", async () => {
    const no = rig({ config: { scopeCeiling: ["read"] }, choose: "read, write", confirm: false });
    await setScopeCeiling(no.d);
    expect([no.calls, no.asked.length]).toEqual([[], 1]);
    const yes = rig({ config: { scopeCeiling: ["read"] }, choose: "read, write" });
    await setScopeCeiling(yes.d);
    expect(patches(yes)).toEqual([{ scopeCeiling: ["read", "write"] }]);
  });
  it("asks before runs may run commands, and before narrowing only while runs would be cancelled", async () => {
    const no = rig({ choose: "read, write, execute", confirm: false });
    await setScopeCeiling(no.d);
    expect(no.calls).toEqual([]);
    const yes = rig({ choose: "read, write, execute" });
    await setScopeCeiling(yes.d);
    expect(patches(yes)).toEqual([{ scopeCeiling: ["read", "write", "execute"] }]);
    const less = { config: { scopeCeiling: ["read", "write", "execute"] }, choose: "read" };
    const kept = rig({ ...less, confirm: false });
    await setScopeCeiling(kept.d);
    expect(kept.calls).toEqual([]);
    expect(kept.told[0]).toContain("are cancelled");
    expect(isDangerButton(kept.asked[0]!)).toBe(true);
    const narrow = rig({ idle: true, config: { scopeCeiling: ["read", "write", "execute"] }, choose: "read" });
    await setScopeCeiling(narrow.d);
    expect([patches(narrow), narrow.asked]).toEqual([[{ scopeCeiling: ["read"] }], []]);
  });
  it("sends one budget limit and refuses a value above the hard limit", async () => {
    const r = rig({ choose: "Tool calls", input: "40" });
    await setBudget(r.d);
    expect(patches(r)).toEqual([{ budget: { maxToolCalls: 40 } }]);
    for (const input of ["2001", "0", "lots"]) {
      const bad = rig({ choose: "Tool calls", input });
      await setBudget(bad.d);
      expect(bad.calls, input).toEqual([]);
    }
    const many = rig({ input: "5" });
    await setMaxRunning(many.d);
    expect(many.calls).toEqual([]);
  });
  it("adds and removes a denied path, asking before a path is reachable again", async () => {
    const kept = rig({ input: "**/*.pem", confirm: false });
    await addPathDeny(kept.d);
    expect(kept.calls).toEqual([]);
    expect(kept.told[0]).toContain("2 unfinished runs will be cancelled");
    const add = rig({ idle: true, input: "**/*.pem" });
    await addPathDeny(add.d);
    expect([patches(add), add.asked]).toEqual([[{ pathDeny: ["secrets/**", "**/*.pem"] }], []]);
    const twice = rig({ input: "secrets/**" });
    await addPathDeny(twice.d);
    expect(twice.calls).toEqual([]);
    const no = rig({ choose: "secrets", confirm: false });
    await removePathDeny(no.d);
    expect(no.calls).toEqual([]);
    expect(isDangerButton(no.asked[0]!)).toBe(true);
    const yes = rig({ choose: "secrets" });
    await removePathDeny(yes.d);
    expect(patches(yes)).toEqual([{ pathDeny: [] }]);
  });
  it("says a refused change was not made", async () => {
    const r = rig({ config: { enabled: false }, refuse: true });
    await enableSubagent(r.d);
    expect(r.said).toHaveLength(1);
    expect(r.said[0]).toMatch(/^warn: .*changed meanwhile/);
  });
});
