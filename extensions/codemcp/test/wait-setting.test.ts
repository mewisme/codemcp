import { describe, expect, it } from "vitest";
import { WaitSetting } from "../src/ui/wait-setting.js";

function harness(user: Record<string, unknown>, fail?: string) {
  const store = new Map(Object.entries(user));
  const lines: string[] = [];
  const s = new WaitSetting({
    global: (k) => store.get(k),
    update: async (k, v) => { if (k === fail) throw new Error("settings.json is read-only"); if (v === undefined) store.delete(k); else store.set(k, v); },
    log: (l) => lines.push(l),
  });
  return { s, store, lines };
}

describe("codemcp.timeouts.waitSeconds", () => {
  it.each([[undefined, 120], [10, 10], [600, 600], [1, 10], [9000, 600], [45.4, 45], ["60", 120], [Number.NaN, 120]])("%s counts as %s seconds", (value, seconds) => {
    expect(harness(value === undefined ? {} : { "timeouts.waitSeconds": value }).s.seconds()).toBe(seconds);
  });

  it("takes over the approval timeout the person had set, and drops the former key", async () => {
    const h = harness({ "approvals.timeoutSeconds": 300 });
    await h.s.migrate();
    expect(Object.fromEntries(h.store)).toEqual({ "timeouts.waitSeconds": 300 });
    expect(h.s.seconds()).toBe(300);
    await h.s.migrate();
    expect(h.lines).toHaveLength(1);
  });

  it("never overwrites a value of the new key, and keeps a former one within the limits", async () => {
    const both = harness({ "approvals.timeoutSeconds": 300, "timeouts.waitSeconds": 60 });
    await both.s.migrate();
    expect(Object.fromEntries(both.store)).toEqual({ "timeouts.waitSeconds": 60 });
    const high = harness({ "approvals.timeoutSeconds": 100_000 });
    await high.s.migrate();
    expect(high.s.seconds()).toBe(600);
  });

  it("drops a former value that was never usable", async () => {
    const h = harness({ "approvals.timeoutSeconds": "soon" });
    await h.s.migrate();
    expect(h.store.size).toBe(0);
    expect(h.s.seconds()).toBe(120);
  });

  it("does not lose the former value when the settings cannot be written", async () => {
    const h = harness({ "approvals.timeoutSeconds": 300 }, "timeouts.waitSeconds");
    await h.s.migrate();
    expect(h.store.get("approvals.timeoutSeconds")).toBe(300);
    expect(h.s.seconds()).toBe(300);
    expect(h.lines[0]).toContain("could not move");
  });
});
