// Cancelling a run and changing the limits: only after an explicit choice, never over settings that could not be read, and the
// message afterwards says what the gateway reported.
import { ProtocolError } from "@codemcp/protocol";
import { describe, expect, it } from "vitest";
import { isDangerButton } from "../src/ui/danger-buttons.js";
import { addPathDeny, cancelRun, disableSubagent, enableSubagent, removePathDeny, setBudget, setMaxRunning, setScopeCeiling, type SubagentFlowDeps } from "../src/ui/subagent-flow.js";
import { parseSubagentStatus } from "../src/ui/subagent.js";
import { RUN, RUN_ID_A, RUN_ID_B, STATUS } from "./support/subagent.js";
import { state } from "./support/ui-state.js";

type Json = Record<string, unknown>;
type Ends = { runId: string; title: string }[];
const ENDS: Ends = [{ runId: RUN_ID_A, title: "Review the parser" }, { runId: RUN_ID_B, title: "" }];

function rig(over: { config?: Json; fault?: string; unread?: boolean; runs?: Json[]; after?: Json; confirm?: boolean | ((n: number) => boolean); choose?: string; input?: string; refuse?: boolean; idle?: boolean; meanwhile?: (gw: Gateway) => void; asked?: (n: number, gw: Gateway) => void; old?: boolean } = {}) {
  const calls: [string, Json][] = [];
  const said: string[] = [];
  const refused: Json[] = [];
  const asked: string[] = [];
  const told: string[] = [];
  const titles: string[] = [];
  const now: Gateway = { set: (patch) => { gw["config"] = { ...(gw["config"] as Json), ...patch }; }, ends: over.idle ? [] : ENDS };
  const known: string[] = [];
  const revision = (): string => {
    const text = JSON.stringify(gw["config"]);
    if (!known.includes(text)) known.push(text);
    return `r${known.indexOf(text)}`;
  };
  // As the gateway works it out: turning off and a new denied path end every run, a lower ceiling those of `ends`.
  const ending = (patch: Json): Ends => {
    const c = gw["config"] as { scopeCeiling: string[]; pathDeny: string[] };
    const scopes = patch["scopeCeiling"] as string[] | undefined;
    const paths = patch["pathDeny"] as string[] | undefined;
    return patch["enabled"] === false || paths?.some((p) => !c.pathDeny.includes(p)) || (scopes && c.scopeCeiling.some((x) => !scopes.includes(x))) ? now.ends : [];
  };
  const gw: Json = { ...STATUS, config: { ...STATUS.config, ...over.config }, fault: over.fault ?? null, ...(over.idle ? { running: 0, queued: 0 } : { running: 1, queued: 1 }) };
  const d: SubagentFlowDeps = {
    gateway: async (method, payload) => {
      const patch = payload["patch"] as Json;
      if (method === "subagent.review") {
        if (over.old) throw new ProtocolError("UnknownMethod", "unknown method");
        return { config: gw["config"], revision: revision(), endsRuns: ending(patch) };
      }
      if (method === "subagent.configure" && !over.refuse && (payload["expectedRevision"] !== revision() || JSON.stringify(payload["expectedRuns"]) !== JSON.stringify(ending(patch).map((r) => r.runId)))) {
        refused.push(patch);
        throw new ProtocolError("Conflict", "changed");
      }
      if (method !== "subagent.runs") calls.push([method, payload]);
      if (method === "subagent.runs") return { runs: over.runs ?? [RUN] };
      if (method === "subagent.cancel") return over.after ?? { ...RUN, state: "cancelled" };
      if (over.refuse) throw new Error("the settings changed meanwhile");
      now.set({ ...patch, ...(patch["budget"] ? { budget: { ...((gw["config"] as Json)["budget"] as Json), ...(patch["budget"] as Json) } } : {}) });
      return gw;
    },
    ui: {
      choose: async (_t, _p, items) => { over.meanwhile?.(now); return items.find((i) => i.label.includes(over.choose ?? "\0"))?.value; },
      confirm: async (title, detail, button) => { titles.push(title); asked.push(button); told.push(detail); over.asked?.(asked.length, now); return typeof over.confirm === "function" ? over.confirm(asked.length) : over.confirm ?? true; },
      input: async (o) => { over.meanwhile?.(now); return over.input === undefined || o.validate(over.input) ? undefined : over.input; },
      info: (m) => said.push(`info: ${m}`),
      warn: (m) => said.push(`warn: ${m}`),
    },
    state: () => state(over.unread ? {} : { subagent: parseSubagentStatus(gw)! }),
    refresh: async () => undefined,
  };
  return { d, calls, said, asked, told, titles, refused, config: () => gw["config"] as Json };
}
interface Gateway { set(patch: Json): void; ends: Ends }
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
    const no = rig({ config: { scopeCeiling: ["read"] }, choose: "Read, Write", confirm: false });
    await setScopeCeiling(no.d);
    expect([no.calls, no.asked.length]).toEqual([[], 1]);
    const yes = rig({ config: { scopeCeiling: ["read"] }, choose: "Read, Write" });
    await setScopeCeiling(yes.d);
    expect(patches(yes)).toEqual([{ scopeCeiling: ["read", "write"] }]);
  });
  it("asks before runs may run commands, and before narrowing only while runs would be cancelled", async () => {
    const no = rig({ choose: "Read, Write, Execute", confirm: false });
    await setScopeCeiling(no.d);
    expect(no.calls).toEqual([]);
    const yes = rig({ choose: "Read, Write, Execute" });
    await setScopeCeiling(yes.d);
    expect(patches(yes)).toEqual([{ scopeCeiling: ["read", "write", "execute"] }]);
    const less = { config: { scopeCeiling: ["read", "write", "execute"] }, choose: "Read" };
    const kept = rig({ ...less, confirm: false });
    await setScopeCeiling(kept.d);
    expect(kept.calls).toEqual([]);
    expect(kept.asked).toEqual(["Remove write, execute access and cancel runs"]);
    expect(kept.told[0]).toContain("2 unfinished runs will be cancelled");
    expect(kept.told[0]).toContain("• Review the parser");
    expect(isDangerButton(kept.asked[0]!)).toBe(true);
    const narrow = rig({ idle: true, config: { scopeCeiling: ["read", "write", "execute"] }, choose: "Read" });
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
  it("shows what the ceiling is, what is added, what that allows and that it grants nothing", async () => {
    const r = rig({ config: { scopeCeiling: ["read"] }, choose: "Read, Write", confirm: false });
    await setScopeCeiling(r.d);
    expect([r.titles, r.asked]).toEqual([["Raise the scope ceiling of subagents?"], ["Add write access"]]);
    for (const line of ["This window: demo.", "Current: Read\n", "Added: Write\n", "New ceiling: Read, Write\n", "delete files", "No unfinished run is cancelled.", "a maximum, not a grant"]) expect(r.told[0]).toContain(line);
    expect(r.told[0]).not.toContain("Removed:");
    const both = rig({ config: { scopeCeiling: ["read", "network"] }, choose: "Read, Write", confirm: false });
    await setScopeCeiling(both.d);
    expect(both.told[0]).toMatch(/Added: Write\nRemoved: Network\n/);
    expect(isDangerButton(both.asked[0]!)).toBe(true);
  });
  // A opens the list at read, write and execute; B lowers the ceiling to read; A picks read and write.
  const lowered = { idle: true, config: { scopeCeiling: ["read", "write", "execute"] }, choose: "Read, Write", meanwhile: (gw: Gateway) => gw.set({ scopeCeiling: ["read"] }) };
  it("does not raise a ceiling another window lowered while the list was open", async () => {
    const no = rig({ ...lowered, confirm: false });
    await setScopeCeiling(no.d);
    expect([no.calls, no.config()["scopeCeiling"]]).toEqual([[], ["read"]]);
    expect([no.titles, no.asked]).toEqual([["The scope ceiling has just changed"], ["Review permissions"]]);
    expect(no.told[0]).toContain("When you opened this: Read, Write, Execute\nCurrent: Read\nYou chose: Read, Write\n");
    expect(no.told[0]).toContain("This choice would add: Write.");
    const reviewed = rig({ ...lowered, confirm: (n) => n === 1 });
    await setScopeCeiling(reviewed.d);
    expect([reviewed.calls, reviewed.asked]).toEqual([[], ["Review permissions", "Add write access"]]);
    const yes = rig(lowered);
    await setScopeCeiling(yes.d);
    expect([patches(yes), yes.asked.length]).toEqual([[{ scopeCeiling: ["read", "write"] }], 2]);
    const there = rig({ ...lowered, meanwhile: (gw) => gw.set({ scopeCeiling: ["read", "write"] }) });
    await setScopeCeiling(there.d);
    expect([there.calls, there.asked, there.said]).toEqual([[], [], ["info: The scope ceiling is now: Read, Write."]]);
  });
  it("asks again when the ceiling changes while the question is open", async () => {
    const change = { config: { scopeCeiling: ["read", "write"] }, idle: true, choose: "Read, Write, Execute", asked: (n: number, gw: Gateway) => { if (n === 1) gw.set({ scopeCeiling: ["read"] }); } };
    const no = rig({ ...change, confirm: (n) => n === 1 });
    await setScopeCeiling(no.d);
    expect([no.refused.length, no.calls, no.config()["scopeCeiling"]]).toEqual([1, [], ["read"]]);
    expect(no.asked).toEqual(["Add execute access", "Review permissions"]);
    const yes = rig(change);
    await setScopeCeiling(yes.d);
    expect(yes.asked).toEqual(["Add execute access", "Review permissions", "Add write, execute access"]);
    expect(yes.config()["scopeCeiling"]).toEqual(["read", "write", "execute"]);
  });
  it("asks again when other runs would end than the ones that were shown", async () => {
    const config = { scopeCeiling: ["read", "write"] };
    const more = rig({ config, choose: "Read", confirm: (n) => n === 1, asked: (n, gw) => { if (n === 1) gw.ends = [...ENDS, { runId: `sub-${"c".repeat(32)}`, title: "Late" }]; } });
    await setScopeCeiling(more.d);
    expect([more.refused.length, more.calls]).toEqual([1, []]);
    expect(more.told[1]).toContain("Nothing was saved.");
    expect(more.told[1]).toContain("3 unfinished runs will be cancelled");
    // Nothing was asked while no run would end; one that starts before the write is not cancelled unasked.
    const first = rig({ config, idle: true, choose: "Read", confirm: false });
    const gateway = first.d.gateway;
    let raced = false;
    first.d.gateway = async (m, p) => {
      const out = await gateway(m, p);
      if (m !== "subagent.review" || raced) return out;
      raced = true;
      return { ...out, endsRuns: [], revision: "older" };
    };
    await setScopeCeiling(first.d);
    expect([first.refused.length, first.calls, first.asked]).toEqual([1, [], ["Remove write access"]]);
  });
  it("keeps the denied paths another window changed meanwhile", async () => {
    const add = rig({ idle: true, input: "**/*.pem", meanwhile: (gw) => gw.set({ pathDeny: ["secrets/**", "b/**"] }) });
    await addPathDeny(add.d);
    expect(add.config()["pathDeny"]).toEqual(["secrets/**", "b/**", "**/*.pem"]);
    const remove = rig({ choose: "secrets", asked: (n, gw) => { if (n === 1) gw.set({ pathDeny: ["secrets/**", "b/**"] }); } });
    await removePathDeny(remove.d);
    expect([remove.refused.length, remove.asked.length, remove.config()["pathDeny"]]).toEqual([1, 2, ["b/**"]]);
    expect(remove.told[1]).toContain("Nothing was saved.");
    const gone = rig({ choose: "secrets", meanwhile: (gw) => gw.set({ pathDeny: [] }) });
    await removePathDeny(gone.d);
    expect([gone.calls, gone.asked]).toEqual([[], []]);
  });
  it("asks before it writes over a number another window set meanwhile", async () => {
    const set = { choose: "Tool calls", input: "40", meanwhile: (gw: Gateway) => gw.set({ budget: { ...STATUS.config.budget, maxToolCalls: 7 } }) };
    const no = rig({ ...set, confirm: false });
    await setBudget(no.d);
    expect(no.calls).toEqual([]);
    expect(no.told[0]).toContain("When you opened this: 100\nCurrent: 7\nYou chose: 40");
    const yes = rig(set);
    await setBudget(yes.d);
    expect([yes.asked, patches(yes)]).toEqual([["Change to 40"], [{ budget: { maxToolCalls: 40 } }]]);
    const other = rig({ input: "2", meanwhile: (gw) => gw.set({ pathDeny: [] }) });
    await setMaxRunning(other.d);
    expect([other.asked, patches(other)]).toEqual([[], [{ maxRunning: 2 }]]);
  });
  it("writes nothing through a gateway that cannot compare", async () => {
    const r = rig({ old: true, config: { scopeCeiling: ["read"] }, choose: "Read, Write" });
    await setScopeCeiling(r.d);
    expect([r.calls, r.asked]).toEqual([[], []]);
    expect(r.said[0]).toMatch(/^warn: .*Restart the gateway/);
  });
  it("says a refused change was not made", async () => {
    const r = rig({ config: { enabled: false }, refuse: true });
    await enableSubagent(r.d);
    expect(r.said).toHaveLength(1);
    expect(r.said[0]).toMatch(/^warn: .*changed meanwhile/);
  });
});
