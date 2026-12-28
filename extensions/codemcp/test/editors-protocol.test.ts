import { describe, expect, it } from "vitest";
import { decodeEditorMessage, DRAFT_LIMIT } from "../src/ui/editors/protocol.js";

describe("the form editor's page messages", () => {
  it("accepts exactly the declared shapes", () => {
    for (const m of [
      { type: "editor.ready" }, { type: "editor.submit" }, { type: "editor.back" }, { type: "editor.discard" }, { type: "editor.close" },
      { type: "editor.draft", seq: 1, rev: 1, draft: { a: "" } }, { type: "editor.confirm", token: 2 }, { type: "editor.resolve", how: "rebase" },
      { type: "editor.action", id: "source.open" }, { type: "editor.action", id: "pick", arg: "x" },
    ]) expect(decodeEditorMessage(m)).toEqual(m);
  });

  it("hands on that a draft was too large, without its text, and takes that mark from no page", () => {
    const large = { type: "editor.draft", seq: 3, rev: 2, draft: { a: "x".repeat(DRAFT_LIMIT) } };
    expect(decodeEditorMessage(large)).toEqual({ type: "editor.draft", seq: 3, rev: 2, draft: null, tooLarge: true });
    expect(decodeEditorMessage({ ...large, draft: { a: "" }, tooLarge: true })).toBeUndefined();
  });

  it("refuses extra keys, wrong types and unknown types", () => {
    for (const m of [
      null, "editor.ready", {}, { type: 1 }, { type: "editor.save" },
      { type: "editor.ready", extra: 1 }, { type: "editor.submit", draft: {} },
      { type: "editor.draft", seq: -1, draft: {} }, { type: "editor.draft", seq: 1.5, draft: {} }, { type: "editor.draft", seq: "1", draft: {} },
      { type: "editor.draft", seq: 1, draft: null }, { type: "editor.draft", seq: 1, draft: "x" }, { type: "editor.draft", seq: 1, draft: {}, more: 1 },
      { type: "editor.confirm" }, { type: "editor.confirm", token: "1" }, { type: "editor.resolve", how: "merge" },
      { type: "editor.action", id: "Bad Id" }, { type: "editor.action", id: "a", arg: 1 }, { type: "editor.action", id: "a", arg: "x".repeat(2049) },
      { type: "dialog.confirm", id: "d1", accepted: "yes" },
    ]) expect(decodeEditorMessage(m), JSON.stringify(m)?.slice(0, 80)).toBeUndefined();
  });
});
