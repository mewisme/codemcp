import { describe, expect, it } from "vitest";
import { applyPlan, planEdits } from "../src/workspace/textedit.js";

const run = (text: string, edits: Parameters<typeof planEdits>[1]) => applyPlan(text, planEdits(text, edits));

describe("planEdits", () => {
  it("replaces a unique match and keeps everything else byte-for-byte", () => {
    expect(run("a\r\nfoo bar\r\nb", [{ oldText: "foo", newText: "baz" }])).toBe("a\r\nbaz bar\r\nb");
  });

  it("refuses a missing match and an ambiguous match as conflicts, never guessing", () => {
    expect(() => planEdits("x y z", [{ oldText: "q", newText: "1" }])).toThrow(expect.objectContaining({ code: "Conflict" }));
    expect(() => planEdits("x x", [{ oldText: "x", newText: "1" }])).toThrow(expect.objectContaining({ code: "Conflict", message: expect.stringContaining("2 places") }));
  });

  it("refuses a match that overlaps another one", () => {
    expect(() => planEdits("}\n}\n}\n", [{ oldText: "}\n}\n", newText: "x" }])).toThrow(expect.objectContaining({ code: "Conflict", message: expect.stringContaining("2 places") }));
    expect(run("}\n}\n}\n", [{ oldText: "}\n}\n", newText: "x", replaceAll: true }])).toBe("x}\n");
  });

  it("replaceAll replaces every occurrence without rescanning replaced text", () => {
    expect(run("aaa", [{ oldText: "a", newText: "aa", replaceAll: true }])).toBe("aaaaaa");
  });

  it("matches against the original text, so edits cannot depend on each other's order", () => {
    expect(run("one two", [{ oldText: "two", newText: "2" }, { oldText: "one", newText: "1" }])).toBe("1 2");
    // the second edit's oldText only exists after the first would have been applied: not found
    expect(() => planEdits("one", [{ oldText: "one", newText: "two" }, { oldText: "two", newText: "three" }])).toThrow(expect.objectContaining({ code: "Conflict" }));
  });

  it("rejects overlapping edits and empty oldText", () => {
    expect(() => planEdits("abcdef", [{ oldText: "abcd", newText: "" }, { oldText: "cdef", newText: "" }])).toThrow(expect.objectContaining({ code: "InvalidRequest" }));
    expect(() => planEdits("abc", [{ oldText: "", newText: "x" }])).toThrow(expect.objectContaining({ code: "InvalidRequest" }));
  });

  it("uses UTF-16 offsets that line up with VS Code positions (astral characters)", () => {
    const text = "😀 x 😀 y";
    const plan = planEdits(text, [{ oldText: "y", newText: "z" }]);
    expect(plan[0]).toMatchObject({ start: text.indexOf("y"), end: text.indexOf("y") + 1 });
    expect(applyPlan(text, plan)).toBe("😀 x 😀 z");
  });
});
