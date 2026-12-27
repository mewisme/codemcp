import { describe, expect, it, vi } from "vitest";
import { applicable, detailBlocks, dialogReply, initialChoice, OpenerFocus, type Focusable } from "../src/ui/dialog-controller.js";
import { decodeDialogAnswer, type DialogAnswer, type DialogHostMessage, type DialogLine } from "../src/ui/dialog-types.js";
import { PageDialogs, type DialogSurface } from "../src/ui/page-dialogs.js";

function rig(kind: "confirm" | "choose" | "input" | "reveal") {
  const sent: DialogAnswer[] = [];
  const dismissed: string[] = [];
  return { sent, dismissed, reply: dialogReply("d1", kind, (m) => { sent.push(m); }, (id) => { dismissed.push(id); }) };
}

describe("dialog detail text", () => {
  it("keeps the indentation of a diff and still splits the sentences around it", () => {
    const diff = '  {\n-   "url": "a. b"\n+   "url": "c"\n  }';
    expect(detailBlocks(`Writes the file. It starts nothing.\n\n${diff}`)).toEqual([
      { kind: "lines", lines: ["Writes the file.", "It starts nothing."] },
      { kind: "diff", lines: diff.split("\n") },
    ]);
  });
});

describe("page dialog replies", () => {
  it("answers a confirmation once, whatever follows the first answer", () => {
    const h = rig("confirm");
    h.reply.accept();
    h.reply.close("escape");
    h.reply.close("cancel");
    h.reply.accept();
    expect(h.sent).toEqual([{ type: "dialog.confirm", id: "d1", accepted: true }]);
    expect(h.dismissed).toEqual(["d1"]);
  });

  it("treats Escape and Cancel as a refusal and ignores a click outside", () => {
    for (const cause of ["escape", "cancel"] as const) {
      const h = rig("confirm");
      h.reply.close("outside");
      expect(h.sent).toEqual([]);
      h.reply.close(cause);
      h.reply.accept();
      expect(h.sent).toEqual([{ type: "dialog.confirm", id: "d1", accepted: false }]);
    }
    for (const kind of ["choose", "input", "reveal"] as const) {
      const h = rig(kind);
      h.reply.close("outside");
      expect(h.sent).toEqual([]);
      expect(h.dismissed).toEqual([]);
    }
  });

  it("applies a choice only on request, once, and only for a choice", () => {
    const h = rig("choose");
    h.reply.accept();
    expect(h.sent).toEqual([]);
    h.reply.apply(2);
    h.reply.apply(3);
    h.reply.close("escape");
    expect(h.sent).toEqual([{ type: "dialog.pick", id: "d1", index: 2 }]);
    for (const m of h.sent) expect(decodeDialogAnswer(m)).toEqual(m);
  });
});

describe("choice selection", () => {
  const items: DialogLine[] = [{ label: "info", separator: true }, { label: "a" }, { label: "b", selected: true }];

  it("opens on the current line only, and can apply it only while it is shown", () => {
    expect(initialChoice(items)).toBe(2);
    expect(initialChoice([{ label: "a" }, { label: "b" }])).toBeUndefined();
    expect(applicable(2, [{ index: 1 }, { index: 2 }])).toBe(2);
    expect(applicable(2, [{ index: 1 }])).toBeUndefined();
    expect(applicable(undefined, [{ index: 1 }])).toBeUndefined();
  });

  it("is sent the current line by the host, and nothing reaches the host until Apply", async () => {
    const posted: DialogHostMessage[] = [];
    const dialogs = new PageDialogs({ post: (m) => { posted.push(m); }, visible: () => true, native: {} as DialogSurface, copy: async () => undefined });
    let picked: string | undefined = "pending";
    const done = dialogs.surface.choose("Mode", "", [{ label: "a", value: "a", selected: true }, { label: "b", value: "b" }]).then((v) => { picked = v; });
    await new Promise((r) => { setImmediate(r); });
    const open = posted[0];
    if (open?.type !== "dialog.open" || open.kind !== "choose") throw new Error("no choice opened");
    expect(initialChoice(open.items)).toBe(0);
    expect(picked).toBe("pending");
    dialogReply(open.id, "choose", (m) => { dialogs.answer(m); }, () => undefined).apply(1);
    await done;
    expect(picked).toBe("b");
  });
});

describe("focus hand-back", () => {
  const element = (over: Partial<{ tag: string; inDialog: boolean; connected: boolean }> = {}) => {
    const el = { focused: 0, tagName: over.tag ?? "BUTTON", isConnected: over.connected ?? true, focus: () => { el.focused++; }, closest: () => (over.inDialog ? {} : null) };
    return el satisfies Focusable & { focused: number };
  };

  it("returns to the opener across a chain of dialogs", () => {
    const opener = new OpenerFocus();
    const button = element();
    opener.remember(button);
    opener.remember(element({ inDialog: true }));
    opener.remember(element({ tag: "BODY" }));
    opener.remember(null);
    expect(opener.restore()).toBe(true);
    expect(button.focused).toBe(1);
  });

  it("leaves the focus alone when the opener is gone", () => {
    const opener = new OpenerFocus();
    const gone = element({ connected: false });
    opener.remember(gone);
    expect(opener.restore()).toBe(false);
    expect(gone.focused).toBe(0);
  });
});

describe("OpenerFocus with a row menu", () => {
  it("gives the focus back to the menu's trigger, not to the menu item that is gone with the menu", () => {
    let focused = "";
    const el = (name: string, menu: unknown = null): Focusable => ({ isConnected: true, tagName: "BUTTON", focus: () => { focused = name; }, closest: (s) => (s.includes("menu") && !s.includes("dialog") ? menu : null) });
    const trigger = el("trigger");
    vi.stubGlobal("document", { getElementById: (id: string) => (id === "t1" ? trigger : null) });
    const opener = new OpenerFocus();
    opener.remember(el("item", { getAttribute: () => "t1" }));
    expect(opener.restore()).toBe(true);
    expect(focused).toBe("trigger");
    vi.unstubAllGlobals();
  });
});
