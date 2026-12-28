import { describe, expect, it } from "vitest";
import { decodeDialogAnswer, type DialogHostMessage } from "../src/ui/dialog-types.js";
import { currentSurface, PageDialogs, runWithSurface, type DialogSurface } from "../src/ui/page-dialogs.js";
import { isDangerButton } from "../src/ui/danger-buttons.js";
import { t } from "../src/i18n.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";

const nativeCalls: string[] = [];
const native: DialogSurface = {
  confirm: async (title) => { nativeCalls.push(`confirm:${title}`); return true; },
  input: async (o) => { nativeCalls.push(`input:${o.title}`); return "native"; },
  choose: async <T>(title: string, _note: string, items: { value?: T }[]) => { nativeCalls.push(`choose:${title}`); return items[1]?.value; },
  reveal: async (title) => { nativeCalls.push(`reveal:${title}`); },
};

function rig(visible = true) {
  const posted: DialogHostMessage[] = [];
  const copied: string[] = [];
  const state = { visible };
  const dialogs = new PageDialogs({ post: (m) => { posted.push(m); }, visible: () => state.visible, native, copy: async (text) => { copied.push(text); } });
  const opened = (): DialogHostMessage[] => posted.filter((m) => m.type === "dialog.open");
  return { dialogs, posted, state, opened, copied };
}
// Lets the queued microtasks run (no wall-clock wait).
const tick = (): Promise<void> => new Promise((r) => { setImmediate(r); });

describe("page dialogs", () => {
  it("resolves a confirmation true only for an explicit yes, and only once", async () => {
    const { dialogs, opened } = rig();
    const yes = dialogs.surface.confirm("Restart?", "It stops requests.", "Restart");
    await tick();
    const id = opened()[0]!.id;
    dialogs.answer({ type: "dialog.confirm", id, accepted: true });
    dialogs.answer({ type: "dialog.confirm", id, accepted: false });
    await expect(yes).resolves.toBe(true);

    const no = dialogs.surface.confirm("Again?", "", "Go");
    await tick();
    dialogs.answer({ type: "dialog.confirm", id: opened()[1]!.id, accepted: false });
    await expect(no).resolves.toBe(false);
  });

  it("marks the confirmation of a destructive action as danger", async () => {
    const { dialogs, opened } = rig();
    void dialogs.surface.confirm("Remove the token?", "", t("common.remove_token"));
    void dialogs.surface.confirm("Copy?", "", "Copy connection");
    await tick();
    expect(opened()[0]).toMatchObject({ kind: "confirm", danger: true });
    expect(isDangerButton("Copy connection")).toBe(false);
    expect(isDangerButton(t("ui.oauth_flow.revoke_client"))).toBe(true);
    expect(isDangerButton(t("ui.oauth_flow.delete_client"))).toBe(true);
    expect(isDangerButton(t("ui.oauth_flow.delete_record"))).toBe(true);
    dialogs.closeAll();
  });

  it("asks one dialog at a time", async () => {
    const { dialogs, opened } = rig();
    const a = dialogs.surface.confirm("A", "", "Yes");
    const b = dialogs.surface.confirm("B", "", "Yes");
    await tick();
    expect(opened()).toHaveLength(1);
    dialogs.answer({ type: "dialog.confirm", id: opened()[0]!.id, accepted: true });
    await a;
    await tick();
    expect(opened()).toHaveLength(2);
    dialogs.answer({ type: "dialog.confirm", id: opened()[1]!.id, accepted: true });
    await expect(b).resolves.toBe(true);
  });

  it("keeps an input open while the host refuses the value", async () => {
    const { dialogs, opened, posted } = rig();
    const typed = dialogs.surface.input({ title: "Token", prompt: "", validate: (v) => (v.length < 3 ? "too short" : undefined) });
    await tick();
    const id = opened()[0]!.id;
    dialogs.answer({ type: "dialog.input", id, value: "ab" });
    expect(posted.at(-1)).toEqual({ type: "dialog.invalid", id, text: "too short" });
    dialogs.answer({ type: "dialog.input", id, value: "abc" });
    await expect(typed).resolves.toBe("abc");
    expect(posted.at(-1)).toEqual({ type: "dialog.close", id });
  });

  it("answers an input's Cancel with undefined and ignores an answer of the other kind", async () => {
    const { dialogs, opened } = rig();
    const typed = dialogs.surface.input({ title: "T", prompt: "" });
    await tick();
    const id = opened()[0]!.id;
    dialogs.answer({ type: "dialog.confirm", id, accepted: true });
    dialogs.answer({ type: "dialog.input", id, value: null });
    await expect(typed).resolves.toBeUndefined();
  });

  it("refuses everything open or waiting when the page goes away", async () => {
    const { dialogs } = rig();
    const yes = dialogs.surface.confirm("A", "", "Yes");
    const queued = dialogs.surface.confirm("B", "", "Yes");
    const typed = dialogs.surface.input({ title: "C", prompt: "" });
    await tick();
    dialogs.closeAll();
    await expect(yes).resolves.toBe(false);
    await expect(queued).resolves.toBe(false);
    await expect(typed).resolves.toBeUndefined();
  });

  it("answers a choice with the picked line's value and never an information line", async () => {
    const { dialogs, opened } = rig();
    const items = [{ label: "Info" }, { label: "A", value: "a" }, { label: "B", value: "b" }];
    const picked = dialogs.surface.choose("Pick", "note", items);
    await tick();
    const id = opened()[0]!.id;
    expect(opened()[0]).toMatchObject({ kind: "choose", items: [{ label: "Info", separator: true }, { label: "A" }, { label: "B" }] });
    dialogs.answer({ type: "dialog.pick", id, index: 99 });
    dialogs.answer({ type: "dialog.pick", id, index: 2 });
    await expect(picked).resolves.toBe("b");

    const cancelled = dialogs.surface.choose("Pick", "", items);
    await tick();
    dialogs.answer({ type: "dialog.pick", id: opened()[1]!.id, index: null });
    await expect(cancelled).resolves.toBeUndefined();
  });

  it("copies a revealed value by index through the host and ends only on Close", async () => {
    const { dialogs, opened, copied } = rig();
    const shown = dialogs.surface.reveal("Created", "once", [{ label: "ID", text: "id-1" }, { label: "Secret", text: "s3" }]);
    await tick();
    const id = opened()[0]!.id;
    dialogs.answer({ type: "dialog.copy", id, index: 1 });
    dialogs.answer({ type: "dialog.copy", id, index: 5 });
    await tick();
    expect(copied).toEqual(["s3"]);
    dialogs.answer({ type: "dialog.pick", id, index: null });
    await expect(shown).resolves.toBeUndefined();
  });

  it("tells the page how a copy ended, without the value, and nothing once the dialog is closed", async () => {
    const posted: DialogHostMessage[] = [];
    let refuse = true;
    const dialogs = new PageDialogs({ post: (m) => { posted.push(m); }, visible: () => true, native, copy: async () => { if (refuse) throw new Error("no clipboard"); } });
    const shown = dialogs.surface.reveal("Created", "once", [{ label: "Secret", text: "s3" }]);
    await tick();
    const { id } = posted[0]!;
    dialogs.answer({ type: "dialog.copy", id, index: 0 });
    await tick();
    expect(posted.at(-1)).toEqual({ type: "dialog.copied", id, index: 0, ok: false });
    refuse = false;
    dialogs.answer({ type: "dialog.copy", id, index: 0 });
    await tick();
    expect(posted.at(-1)).toEqual({ type: "dialog.copied", id, index: 0, ok: true });
    dialogs.answer({ type: "dialog.copy", id, index: 0 });
    dialogs.answer({ type: "dialog.pick", id, index: null });
    await shown;
    await tick();
    expect(posted.at(-1)).toEqual({ type: "dialog.close", id });
  });

  it("uses the editor's own dialogs when the page is not visible", async () => {
    nativeCalls.length = 0;
    const { dialogs, opened } = rig(false);
    await expect(dialogs.surface.confirm("Q", "", "Yes")).resolves.toBe(true);
    await expect(dialogs.surface.input({ title: "I", prompt: "" })).resolves.toBe("native");
    expect(nativeCalls).toEqual(["confirm:Q", "input:I"]);
    expect(opened()).toEqual([]);
  });
});

describe("dialog surface scope", () => {
  const surface: DialogSurface = { confirm: async () => false, input: async () => undefined, choose: async () => undefined, reveal: async () => undefined };

  it("reaches the code the command awaits, and nothing outside or after it", async () => {
    expect(currentSurface()).toBeUndefined();
    let late: (() => DialogSurface | undefined) | undefined;
    const seen = await runWithSurface(surface, async () => {
      await tick();
      late = () => currentSurface();
      return currentSurface();
    });
    expect(seen).toBe(surface);
    expect(currentSurface()).toBeUndefined();
    expect(late?.()).toBeUndefined();
  });
});

describe("dialog answers from the page", () => {
  it("takes a long multiline reply but not a long one-line answer", async () => {
    const { dialogs, opened } = rig();
    const long = "line\n".repeat(2000);
    const line = dialogs.surface.input({ title: "Name", prompt: "" });
    await tick();
    const first = opened()[0]!;
    expect(first).toMatchObject({ kind: "input", multiline: false });
    dialogs.answer({ type: "dialog.input", id: first.id, value: long });
    dialogs.answer({ type: "dialog.input", id: first.id, value: "short" });
    await expect(line).resolves.toBe("short");
    const reply = dialogs.surface.input({ title: "Reply", prompt: "", multiline: true, submit: "Send reply" });
    await tick();
    const second = opened()[1]!;
    expect(second).toMatchObject({ kind: "input", multiline: true, submit: "Send reply" });
    dialogs.answer({ type: "dialog.input", id: second.id, value: long });
    await expect(reply).resolves.toBe(long);
  });

  it("decodes only the exact shapes", () => {
    expect(decodeWebviewMessage({ type: "dialog.confirm", id: "d1", accepted: true })).toEqual({ type: "dialog.confirm", id: "d1", accepted: true });
    expect(decodeWebviewMessage({ type: "dialog.input", id: "d12", value: "x" })).toEqual({ type: "dialog.input", id: "d12", value: "x" });
    expect(decodeWebviewMessage({ type: "dialog.input", id: "d12", value: null })).toEqual({ type: "dialog.input", id: "d12", value: null });
    for (const bad of [
      { type: "dialog.confirm", id: "d1" },
      { type: "dialog.confirm", id: "x1", accepted: true },
      { type: "dialog.confirm", id: "d1", accepted: "yes" },
      { type: "dialog.confirm", id: "d1", accepted: true, extra: 1 },
      { type: "dialog.input", id: "d1", value: 5 },
      { type: "dialog.input", id: "d1", value: "x".repeat(64 * 1024 + 1) },
    ]) expect(decodeWebviewMessage(bad)).toBeUndefined();
    expect(decodeWebviewMessage({ type: "dialog.pick", id: "d1", index: null })).toEqual({ type: "dialog.pick", id: "d1", index: null });
    expect(decodeWebviewMessage({ type: "dialog.copy", id: "d1", index: 2 })).toEqual({ type: "dialog.copy", id: "d1", index: 2 });
    for (const bad of [{ type: "dialog.pick", id: "d1", index: -1 }, { type: "dialog.pick", id: "d1", index: 1.5 }, { type: "dialog.copy", id: "d1", index: null }, { type: "dialog.copy", id: "d1", index: 2, text: "x" }]) expect(decodeWebviewMessage(bad)).toBeUndefined();
    expect(decodeDialogAnswer({ type: "dialog.other", id: "d1" })).toBeUndefined();
  });
});
