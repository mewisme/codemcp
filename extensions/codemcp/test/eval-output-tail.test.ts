import { describe, expect, it } from "vitest";
import { TAIL_CHARS } from "../src/workspace/exec-log.js";
import { OutputCollector } from "../src/workspace/eval/output.js";

describe("the tail of a cell that still runs", () => {
  it("shows the last of stdout and stderr with secrets masked, also one that arrives in two pieces", () => {
    const secret = "s3cr3t-value-of-the-owner";
    const c = new OutputCollector([secret], undefined);
    c.stdout(`${"x".repeat(3 * TAIL_CHARS)}\nkey ${secret.slice(0, 9)}`);
    c.stdout(`${secret.slice(9)} and ghp_${"a".repeat(36)}\n`);
    c.stderr("warning\n");
    const tail = c.tail();
    expect(tail).toContain("key *** and ***");
    expect(tail).toContain("warning");
    expect(tail).not.toContain(secret.slice(0, 9));
    expect(tail.length).toBeLessThanOrEqual(TAIL_CHARS);
  });
});
