import { describe, expect, it } from "vitest";
import type { ExecutionEnvelope, WorkspaceRoot } from "@codemcp/protocol";
import { assertRootBinding, topologyToken } from "../src/workspace/roots.js";

const root = (uri: string, index: number, scheme = "file", authority = ""): WorkspaceRoot => ({ name: `r${index}`, uri, scheme, authority, index });

describe("root topology fence", () => {
  it("computes the token the gateway computes", () => {
    // Shared with `root_ids_are_stable_and_topology_follows_order_only` in codemcp-coordinator.
    expect(topologyToken([root("file:///c%3A/Work/A", 0), root("file:///home/u/Proj", 1)])).toBe("t1:28cf9c9dac895d7e6b65db40697f2fdb");
  });

  const a = root("file:///w/a", 0);
  const b = root("file:///w/b", 1);
  const c = root("file:///w/c", 2);
  const bound = (roots: WorkspaceRoot[]): ExecutionEnvelope =>
    ({ roots: { topology: topologyToken(roots), ids: roots.map((r) => `r1:${r.index}`), names: roots.map((r) => r.name) } }) as ExecutionEnvelope;

  it("accepts only the folder order the call was admitted against", () => {
    const env = bound([a, b, c]);
    expect(() => assertRootBinding(env, [a, b, c])).not.toThrow();
    for (const live of [[a, c, b], [a, b], [a, b, root("file:///w/d", 2)], [a, b, c, root("file:///w/d", 3)]]) {
      expect(() => assertRootBinding(env, live)).toThrow(/folders changed/);
    }
  });

  it("refuses an unbound call once there is more than one folder", () => {
    const env = {} as ExecutionEnvelope;
    expect(() => assertRootBinding(env, [a])).not.toThrow();
    expect(() => assertRootBinding(env, [a, b])).toThrow(/folders changed/);
  });
});
