// The user's Plans page in a multi-root window: plans of each open folder's own store are listed with the folder name,
// every action reaches the store that holds the plan, and a plan of a removed folder is refused.
import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { projectStoreHost, type PlanProject } from "../src/ui/project-stores.js";
import { parsePlanList } from "../src/ui/plans.js";

const WS = "plan-000000000000";
const BACK = "plan-bbbbbbbbbbbb";
const back: PlanProject = { id: `r1:${"b".repeat(32)}`, identity: `ws1:${"b".repeat(32)}`, name: "back" };

function setup() {
  const stores: Record<string, string> = { "ws1:both": WS, [back.identity]: BACK };
  const calls: { identity: string; method: string; args: Record<string, unknown> }[] = [];
  let open = [back];
  const host = projectStoreHost(async (_m, payload) => {
    const c = payload as unknown as (typeof calls)[number];
    calls.push(c);
    const planId = stores[c.identity]!;
    if (c.method === "list") return { plans: [{ planId, title: planId, status: "in_review" }] };
    if (c.args["planId"] !== planId) throw new ProtocolError("InvalidRequest", "no such plan");
    return c.method === "implement_prompt" ? { prompt: `for ${String(c.args["identity"])}` } : { plan: { planId } };
  }, () => "ws1:both", () => open);
  const call = (method: string, args: Record<string, unknown> = {}) => host("plans.call", { identity: "ws1:both", method, args });
  return { call, calls, close: () => { open = []; } };
}

describe("project plans in a multi-root window", () => {
  it("lists them beside the workspace plans, labelled with their folder", async () => {
    const plans = parsePlanList(await setup().call("list"))!;
    expect(plans.map((p) => [p.planId, p.project])).toEqual([[WS, undefined], [BACK, "back"]]);
  });

  it("reaches the store that holds the plan, listed before or not", async () => {
    const { call, calls } = setup();
    await call("approve", { planId: BACK });
    expect(calls.at(-1)).toMatchObject({ identity: back.identity, method: "approve" });
    await call("approve", { planId: WS });
    expect(calls.at(-1)).toMatchObject({ identity: "ws1:both", method: "approve" });
    const r = await call("implement_prompt", { planId: BACK, identity: "workspace-hash" });
    expect(r["prompt"]).not.toContain("workspace-hash");
    expect(r["prompt"]).toContain(`pass project "${back.id}"`);
  });

  it("refuses a plan whose folder was removed, without touching any store", async () => {
    const { call, calls, close } = setup();
    await call("list");
    close();
    const before = calls.length;
    await expect(call("approve", { planId: BACK })).rejects.toMatchObject({ code: "WorkspaceChanged" });
    expect(calls.length).toBe(before);
  });
});

describe("project memory in a multi-root window", () => {
  function memory() {
    const calls: { identity: string; method: string }[] = [];
    let open = [back];
    let workspace = "ws1:both";
    const host = projectStoreHost(async (_m, payload) => {
      const c = payload as unknown as (typeof calls)[number];
      calls.push(c);
      return c.method === "list" ? { memories: [{ id: "m1", text: c.identity }] } : {};
    }, () => workspace, () => open);
    const call = (method: string, project?: string) => host("memory.call", { identity: "ws1:both", method, args: {}, ...(project ? { project } : {}) });
    const older = (from: Record<string, number>) => host("memory.call", { identity: "ws1:both", method: "list", args: {}, older: from });
    return { call, older, calls, close: () => { open = []; }, move: () => { workspace = "ws1:other"; } };
  }

  it("lists each folder's memories with its name and store beside the workspace's", async () => {
    const r = await memory().call("list");
    expect(r["memories"]).toEqual([{ id: "m1", text: "ws1:both" }, { id: "m1", text: back.identity, project: "back", store: back.identity }]);
  });

  it("refuses to go on in a store whose folder is gone or whose workspace changed", async () => {
    for (const change of ["close", "move"] as const) {
      const m = memory();
      m[change]();
      await expect(m.older({ "ws1:both": 7, [back.identity]: 3 })).rejects.toMatchObject({ code: "WorkspaceChanged" });
      expect(m.calls).toEqual([]);
    }
  });

  it("acts on the store the entry came from", async () => {
    const { call, calls } = memory();
    await call("delete", back.identity);
    expect(calls).toEqual([{ identity: back.identity, method: "delete", args: {} }]);
    await call("delete");
    expect(calls.at(-1)).toMatchObject({ identity: "ws1:both" });
  });

  it("refuses once the folder is gone or the workspace changed, writing nowhere", async () => {
    for (const change of ["close", "move"] as const) {
      const m = memory();
      m[change]();
      await expect(m.call("delete", back.identity)).rejects.toMatchObject({ code: "WorkspaceChanged" });
      expect(m.calls).toEqual([]);
    }
  });
});
