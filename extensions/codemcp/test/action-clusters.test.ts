import { describe, expect, it } from "vitest";
import { actionClusters } from "../src/lib/action-clusters.js";
import type { Button } from "../src/ui/presentation/actions.js";

const b = (label: string, more: Partial<Button> = {}): Button => ({ label, action: label as Button["action"], ...more });
const shape = (items: Button[]): string[][] => actionClusters(items).map((c) => c.map((x) => x.label));

describe("toolbar button clusters", () => {
  it("keeps unrelated actions apart, such as Refresh and Settings", () => {
    expect(shape([b("Refresh"), b("Settings")])).toEqual([["Refresh"], ["Settings"]]);
  });
  it("joins only neighbouring parts of the same split button", () => {
    expect(shape([b("Open JSON", { group: "json" }), b("More", { group: "json" }), b("Refresh"), b("Open", { group: "open" }), b("Where", { group: "open" })]))
      .toEqual([["Open JSON", "More"], ["Refresh"], ["Open", "Where"]]);
  });
  it("sets a destructive or unavailable part apart and does not join across it", () => {
    expect(shape([b("Stop", { group: "g" }), b("Delete", { group: "g", danger: true }), b("Start", { group: "g" })]))
      .toEqual([["Stop"], ["Delete"], ["Start"]]);
    expect(shape([b("Run", { group: "g" }), b("Debug", { group: "g", disabledReason: "no session" })])).toEqual([["Run"], ["Debug"]]);
  });
});
