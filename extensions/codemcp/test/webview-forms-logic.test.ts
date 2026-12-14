import { describe, expect, it } from "vitest";
import { FormsStore } from "../src/webview/control-center/forms/logic";
import type { FormResult, ResolvedField, ResolvedForm } from "../src/ui/forms/types";

const rev = (n: number): string => n.toString(16).padStart(16, "0");
const field = (id: string, patch: Partial<ResolvedField> = {}): ResolvedField => ({ id, kind: "text", label: id, rev: rev(1), impact: "live", value: "", ...patch });
const form = (fields: ResolvedField[], patch: Partial<ResolvedForm> = {}): ResolvedForm => ({ formId: "settings.test", schemaVersion: 2, title: "T", revision: "r1", fields, canSave: true, ...patch });
const result = (patch: Partial<FormResult>): FormResult => ({ type: "form.result", formId: "settings.test", ok: true, message: "Saved", applied: [], failed: {}, conflicts: [], fieldErrors: {}, ...patch });

function setup(fields: ResolvedField[]): { s: FormsStore; f: ResolvedForm } {
  const s = new FormsStore();
  const f = form(fields);
  s.ingest(f);
  return { s, f };
}

describe("form submit message", () => {
  it("sends only changed fields, each with the revision its draft started from", () => {
    const { s, f } = setup([field("a", { value: "x", rev: rev(1) }), field("b", { value: 3, kind: "number", rev: rev(2) }), field("c", { value: "same", rev: rev(3) })]);
    s.setValue(f.formId, f.fields[0]!, "y", "y");
    s.setValue(f.formId, f.fields[1]!, 4, "4");
    s.setValue(f.formId, f.fields[2]!, "other", "other");
    s.setValue(f.formId, f.fields[2]!, "same", "same");
    const out = s.prepareSubmit(f.formId, "all");
    expect(out).toEqual({
      kind: "submit",
      message: { type: "form.submit", formId: "settings.test", schemaVersion: 2, revision: "r1", mode: "all", changes: { a: { base: rev(1), value: "y" }, b: { base: rev(2), value: 4 } }, secrets: {} },
    });
  });

  it("sends nothing when nothing changed, and nothing while a save is pending", () => {
    const { s, f } = setup([field("a", { value: "x" })]);
    expect(s.prepareSubmit(f.formId, "all")).toEqual({ kind: "idle" });
    s.setValue(f.formId, f.fields[0]!, "y", "y");
    expect(s.prepareSubmit(f.formId, "all").kind).toBe("submit");
    expect(s.prepareSubmit(f.formId, "all")).toEqual({ kind: "idle" });
  });

  it("does not send when the form cannot be saved", () => {
    const s = new FormsStore();
    const f = form([field("a", { value: "x" })], { canSave: false });
    s.ingest(f);
    s.setValue(f.formId, f.fields[0]!, "y", "y");
    expect(s.prepareSubmit(f.formId, "all")).toEqual({ kind: "idle" });
  });

  it("blocks a save while a half-typed value is marked bad", () => {
    const { s, f } = setup([field("n", { kind: "number", value: 1 })]);
    s.setBad(f.formId, f.fields[0]!, "", "Enter a number.");
    expect(s.prepareSubmit(f.formId, "all")).toEqual({ kind: "blocked" });
    expect(s.draftOf(f.formId).formError).toBeDefined();
  });

  it("skips read-only fields", () => {
    const { s, f } = setup([field("a", { value: "x", readonlyReason: "managed" })]);
    s.setValue(f.formId, f.fields[0]!, "y", "y");
    expect(s.prepareSubmit(f.formId, "all")).toEqual({ kind: "idle" });
  });

  it("uses the conflict mode it is asked for", () => {
    const { s, f } = setup([field("a", { value: "x" })]);
    s.setValue(f.formId, f.fields[0]!, "y", "y");
    const out = s.prepareSubmit(f.formId, "nonConflicting");
    expect(out.kind === "submit" && out.message.mode).toBe("nonConflicting");
  });
});

describe("secrets", () => {
  const secret = field("tok", { kind: "secret", rev: rev(9), secret: { configured: true } });
  it("replace and delete operations carry the base revision", () => {
    const { s, f } = setup([secret, field("k", { kind: "secret", rev: rev(8), secret: { configured: true } })]);
    s.setSecret(f.formId, f.fields[0]!, "hunter2");
    s.toggleRemoveSecret(f.formId, f.fields[1]!);
    const out = s.prepareSubmit(f.formId, "all");
    expect(out.kind === "submit" && out.message.secrets).toEqual({ tok: { op: "replace", value: "hunter2", base: rev(9) }, k: { op: "delete", base: rev(8) } });
    expect(out.kind === "submit" && out.message.changes).toEqual({});
  });

  it("typing a value cancels a pending removal and clearing it leaves nothing to send", () => {
    const { s, f } = setup([secret]);
    s.toggleRemoveSecret(f.formId, f.fields[0]!);
    s.setSecret(f.formId, f.fields[0]!, "a");
    expect(s.draftOf(f.formId).removeSecret.size).toBe(0);
    s.setSecret(f.formId, f.fields[0]!, "");
    expect(s.prepareSubmit(f.formId, "all")).toEqual({ kind: "idle" });
  });

  it("a typed secret never reaches the saved snapshot, and purge drops it", () => {
    const { s, f } = setup([secret, field("a", { value: "x" })]);
    s.setSecret(f.formId, f.fields[0]!, "hunter2");
    s.setValue(f.formId, f.fields[1]!, "y", "y");
    expect(JSON.stringify(s.snapshot())).not.toContain("hunter2");
    expect(s.hasUnsavedEdits()).toBe(true);
    s.purgeSecrets();
    expect(s.secretOf(f.formId, "tok")).toBe("");
    expect(s.dirtyField(f.formId, f.fields[0]!)).toBe(false);
    expect(s.snapshot()[f.formId]?.values).toEqual({ a: "y" });
  });

  it("a secret is dropped once the host applied it", () => {
    const { s, f } = setup([secret]);
    s.setSecret(f.formId, f.fields[0]!, "hunter2");
    s.prepareSubmit(f.formId, "all");
    s.applyResult(result({ applied: ["tok"] }));
    expect(s.secretOf(f.formId, "tok")).toBe("");
    expect(s.draftOf(f.formId).pending).toBe(false);
  });
});

describe("visibility", () => {
  it("hides a dependent field and leaves its edits out of the save", () => {
    const { s, f } = setup([field("mode", { kind: "boolean", value: true }), field("dep", { value: "x", showWhen: { field: "mode", equals: true } })]);
    s.setValue(f.formId, f.fields[1]!, "y", "y");
    expect(s.visible(f, f.fields[1]!)).toBe(true);
    s.setValue(f.formId, f.fields[0]!, false);
    expect(s.visible(f, f.fields[1]!)).toBe(false);
    const out = s.prepareSubmit(f.formId, "all");
    expect(out.kind === "submit" && Object.keys(out.message.changes)).toEqual(["mode"]);
  });
});

describe("host refreshes and results", () => {
  it("clean fields follow the host, dirty fields stay and a changed one becomes a conflict", () => {
    const { s, f } = setup([field("a", { value: "x", rev: rev(1) }), field("b", { value: "p", rev: rev(2) })]);
    s.setValue(f.formId, f.fields[0]!, "mine", "mine");
    const next = form([field("a", { value: "theirs", rev: rev(5) }), field("b", { value: "q", rev: rev(6) })], { revision: "r2" });
    const d = s.ingest(next);
    expect(d.values).toEqual({ a: "mine" });
    expect([...d.conflicts]).toEqual(["a"]);
    expect(d.base["b"]).toBe(rev(6));
    s.keepMine(f.formId, next.fields[0]!);
    const out = s.prepareSubmit(f.formId, "all");
    expect(out.kind === "submit" && out.message.changes["a"]).toEqual({ base: rev(5), value: "mine" });
  });

  it("an edit that the host now already has stops being an edit", () => {
    const { s, f } = setup([field("a", { value: "x", rev: rev(1) })]);
    s.setValue(f.formId, f.fields[0]!, "z", "z");
    const d = s.ingest(form([field("a", { value: "z", rev: rev(2) })], { revision: "r2" }));
    expect(d.values).toEqual({});
    expect(d.conflicts.size).toBe(0);
  });

  it("keeps typed text while the revision is unchanged", () => {
    const { s, f } = setup([field("a", { value: "x" })]);
    s.setValue(f.formId, f.fields[0]!, "x", "x ");
    s.ingest(form([field("a", { value: "x" })]));
    expect(s.draftOf(f.formId).raw["a"]).toBe("x ");
  });

  it("applies a result: applied fields clear, failures and conflicts stay", () => {
    const { s, f } = setup([field("a", { value: "x" }), field("b", { value: "y" })]);
    s.setValue(f.formId, f.fields[0]!, "1", "1");
    s.setValue(f.formId, f.fields[1]!, "2", "2");
    s.prepareSubmit(f.formId, "all");
    const notice = s.applyResult(result({ ok: false, message: "Partly", applied: ["a"], failed: { b: "refused", form: "whole form" }, conflicts: ["b"] }));
    const d = s.draftOf(f.formId);
    expect(notice).toEqual({ level: "error", text: "Partly" });
    expect(d.values).toEqual({ b: "2" });
    expect(d.errors).toEqual({ b: "refused" });
    expect(d.formError).toBe("whole form");
    expect([...d.conflicts]).toEqual(["b"]);
    expect(d.pending).toBe(false);
  });

  it("cancel drops every edit", () => {
    const { s, f } = setup([field("a", { value: "x" })]);
    s.setValue(f.formId, f.fields[0]!, "y", "y");
    expect(s.cancel(f.formId)).toBe(true);
    expect(s.hasUnsavedEdits()).toBe(false);
  });
});

describe("saved drafts", () => {
  it("restores only well-shaped values", () => {
    const s = new FormsStore();
    s.restore({ "settings.test": { values: { a: "ok", b: { bad: 1 }, c: ["x"] }, base: { a: rev(1), b: rev(2), c: "nope" } } });
    const d = s.draftOf("settings.test");
    expect(d.values).toEqual({ a: "ok" });
    expect(d.base).toEqual({ a: rev(1) });
  });

  it("round-trips the snapshot", () => {
    const { s, f } = setup([field("a", { value: "x", rev: rev(1) })]);
    s.setValue(f.formId, f.fields[0]!, "y", "y");
    const t = new FormsStore();
    t.restore(JSON.parse(JSON.stringify(s.snapshot())));
    expect(t.draftOf(f.formId).values).toEqual({ a: "y" });
  });
});
