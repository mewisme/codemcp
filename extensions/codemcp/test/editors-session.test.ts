import { afterEach, describe, expect, it, vi } from "vitest";
import { DRAFT_TTL_MS } from "../src/ui/editors/drafts.js";
import { REVIEW_ARM_MS } from "../src/ui/editors/session.js";
import { decodeEditorMessage, DRAFT_LIMIT } from "../src/ui/editors/protocol.js";
import { t as say } from "../src/i18n.js";
import { draftBlocks } from "../src/ui/editors/drafts-block.js";
import { edit, FakeAdapter, gate, rig, tab } from "./support/editors.js";

afterEach(() => { vi.useRealTimers(); });
const flush = (): Promise<void> => new Promise((r) => { setTimeout(r, 0); });
const HOME = "capabilities" as never;

describe("a form editor's draft", () => {
  it("applies page changes in order only, and counts again after the page reloaded", async () => {
    const r = rig();
    const { session, tab: t } = await r.open();
    await edit(session, 2, "two");
    await edit(session, 1, "late");
    await edit(session, 2, "again");
    expect(t.last().draft).toEqual({ name: "two", note: "" });
    // A hidden tab drops its page; the reloaded one starts at one.
    await session.handle({ type: "editor.ready" });
    await edit(session, 1, "after reload");
    expect(t.last().draft).toEqual({ name: "after reload", note: "" });
  });

  it("blocks submit while the page holds a value the decoder refuses, and keeps it out of the state", async () => {
    const r = rig();
    const { session, tab: t } = await r.open();
    await edit(session, 1, "n");
    await edit(session, 2, "n", "sk-secret");
    await session.submit(false);
    expect(r.adapter.writes).toEqual([]);
    expect(t.last().primary.disabled).toBe(true);
    expect(JSON.stringify(t.states)).not.toContain("sk-secret");
  });

  it("says that a too large change is not kept, and writes nothing until a smaller one comes", async () => {
    const r = rig();
    const { session, tab: t } = await r.open();
    await edit(session, 1, "kept");
    const rev = session.state().rev;
    await session.handle(decodeEditorMessage({ type: "editor.draft", seq: 2, rev, draft: { name: "x".repeat(DRAFT_LIMIT), note: "" } }) as never);
    expect(t.last()).toMatchObject({ banner: { tone: "error", title: say("editor.shell.draft_too_large") }, primary: { disabled: true } });
    await session.submit(false);
    expect(r.adapter.writes).toEqual([]);
    await edit(session, 3, "short");
    expect(t.last().banner).toBeUndefined();
    await session.submit(false);
    expect(r.adapter.writes).toEqual([{ name: "short", note: "" }]);
  });

  it("is kept for half an hour after its tab closed, then dropped", async () => {
    const r = rig();
    const { id, session } = await r.open();
    await edit(session, 1, "mine");
    r.service.detach(id, session);
    r.clock.now += DRAFT_TTL_MS - 1;
    const [summary] = r.service.draftsFor(HOME, undefined);
    expect(summary).toMatchObject({ id, open: false });
    expect(draftBlocks([summary!], [summary!], r.clock.now)).not.toEqual([]);
    const again = tab();
    const back = r.service.attach(id, "bearer", again)!;
    await back.handle({ type: "editor.ready" });
    expect(again.last()).toMatchObject({ pending: true, draft: { name: "mine", note: "" } });
    r.service.detach(id, back);
    r.clock.now += DRAFT_TTL_MS;
    expect(r.service.attach(id, "bearer", tab())).toBeUndefined();
    expect(r.service.draftsFor(HOME, undefined)).toEqual([]);
  });

  it("drops an unchanged tab when it closes, and a discarded one", async () => {
    const r = rig();
    const clean = await r.open();
    r.service.detach(clean.id, clean.session);
    expect(r.service.drafts.list()).toEqual([]);
    const dirty = await r.open();
    await edit(dirty.session, 1, "mine");
    await r.service.discard(dirty.id);
    expect(dirty.tab.closed).toBe(1);
    expect(r.service.drafts.list()).toEqual([]);
    expect(r.adapter.writes).toEqual([]);
  });

  it("asks what to keep before closing an edited tab", async () => {
    const r = rig();
    const answers = ["keep", "discard"];
    const t = tab({ choose: async () => answers.shift() as never });
    const { session } = await r.open({ id: "one" }, t);
    await edit(session, 1, "mine");
    await session.requestClose();
    expect([t.closed, r.service.drafts.list().length]).toEqual([1, 1]);
    await session.requestClose();
    expect([t.closed, r.service.drafts.list().length]).toEqual([2, 0]);
  });

  it("offers to resume a create draft, or starts a new one", async () => {
    const r = rig();
    const first = await r.open({});
    await edit(first.session, 1, "mine");
    r.service.detach(first.id, first.session);
    r.answers.push((items: { value?: unknown }[]) => items[0]!.value);
    await r.service.open("bearer", {});
    expect(r.shown.at(-1)).toBe(first.id);
    // The chooser's button continues a draft; it applies nothing.
    expect(r.choose.mock.calls.at(-1)![3]).toBe("Continue");
    r.answers.push("new");
    await r.service.open("bearer", {});
    expect(r.shown.at(-1)).not.toBe(first.id);
    const shown = r.shown.length;
    r.answers.push(undefined);
    await r.service.open("bearer", {});
    expect(r.shown.length).toBe(shown);
  });

  it("reuses the one document of an existing target", async () => {
    const r = rig();
    const a = await r.open({ id: "one" });
    await r.service.open("bearer", { id: "one", field: "name" });
    expect(r.shown.at(-1)).toBe(a.id);
    expect(a.tab.last().focus).toBe("name");
    expect(r.choose).not.toHaveBeenCalled();
  });
});

describe("review, conflict and submit", () => {
  const reviewing = (r: ReturnType<typeof rig>): void => {
    r.adapter.outcome = async (ctx) => (ctx.confirmed ? r.adapter.write(ctx.draft) : { type: "review", review: { title: "R", rows: [], confirmLabel: "Go" } });
  };

  it("writes only for the token of exactly the draft that was reviewed", async () => {
    const r = rig();
    reviewing(r);
    const { session, tab: t } = await r.open();
    await edit(session, 1, "a");
    await session.submit(false);
    const token = t.last().review!.token;
    await edit(session, 2, "b");
    await session.handle({ type: "editor.confirm", token });
    expect(r.adapter.writes).toEqual([]);
    await session.submit(false);
    r.clock.now += REVIEW_ARM_MS;
    await session.handle({ type: "editor.confirm", token });
    expect(r.adapter.writes).toEqual([]);
    await session.handle({ type: "editor.confirm", token: t.last().review!.token });
    expect(r.adapter.writes).toEqual([{ name: "b", note: "" }]);
    expect(t.closed).toBe(1);
  });

  it("drops the review when the saved values change under it", async () => {
    for (const edited of [false, true]) {
      const r = rig();
      reviewing(r);
      const { session, tab: t } = await r.open();
      if (edited) await edit(session, 1, "mine");
      await session.submit(false);
      const token = t.last().review!.token;
      r.clock.now += REVIEW_ARM_MS;
      r.adapter.external({ name: "theirs", note: "" });
      await flush();
      expect(t.last().status).toBe("editing");
      await session.handle({ type: "editor.confirm", token });
      expect(r.adapter.writes).toEqual([]);
    }
  });

  it("stops at a changed target until the person reloads or keeps their draft", async () => {
    for (const how of ["reload", "rebase"] as const) {
      const r = rig();
      const { session, tab: t } = await r.open({ id: "one" }, tab({ confirm: async () => true }));
      await edit(session, 1, "mine");
      r.adapter.saved = { name: "theirs", note: "" };
      r.adapter.revision++;
      await session.submit(false);
      expect(t.last()).toMatchObject({ status: "conflict", conflict: { rows: [{ label: "name", current: "theirs", proposed: "mine" }] } });
      expect(r.adapter.writes).toEqual([]);
      r.clock.now += REVIEW_ARM_MS;
      await session.handle({ type: "editor.resolve", how });
      expect(t.last()).toMatchObject({ status: "editing", draft: { name: how === "reload" ? "theirs" : "mine" }, pending: how === "rebase" });
      await session.submit(false);
      expect(r.adapter.writes.map((w) => w.name)).toEqual([how === "reload" ? "theirs" : "mine"]);
    }
  });

  it("ignores an answer that comes right after the review or comparison appeared", async () => {
    const r = rig();
    reviewing(r);
    const { session, tab: t } = await r.open();
    await edit(session, 1, "a");
    await session.submit(false);
    const confirm = { type: "editor.confirm", token: t.last().review!.token } as const;
    r.clock.now += REVIEW_ARM_MS - 1;
    await session.handle(confirm);
    expect([r.adapter.writes.length, t.last().status]).toEqual([0, "review"]);
    r.adapter.saved = { name: "theirs", note: "" };
    r.adapter.revision++;
    r.clock.now += 1;
    await session.handle(confirm);
    expect(t.last().status).toBe("conflict");
    await session.handle({ type: "editor.resolve", how: "rebase" });
    expect(t.last().status).toBe("conflict");
    r.clock.now += REVIEW_ARM_MS;
    await session.handle({ type: "editor.resolve", how: "rebase" });
    expect(t.last().status).toBe("editing");
  });

  it("takes no answer to a comparison that was replaced just before it", async () => {
    const r = rig();
    const { session, tab: t } = await r.open();
    await edit(session, 1, "mine");
    r.adapter.saved = { name: "theirs", note: "" };
    r.adapter.revision++;
    await session.submit(false);
    r.clock.now += REVIEW_ARM_MS;
    r.adapter.external({ name: "newer", note: "" });
    await flush();
    await session.handle({ type: "editor.resolve", how: "rebase" });
    expect(t.last()).toMatchObject({ status: "conflict", conflict: { rows: [{ current: "newer" }] } });
    r.clock.now += REVIEW_ARM_MS;
    // Read again without a change: the same comparison stays answerable.
    r.adapter.changed();
    await flush();
    await session.handle({ type: "editor.resolve", how: "rebase" });
    expect(t.last().status).toBe("editing");
  });

  it("ignores Save and Discard right after Back or a rebase left the question", async () => {
    for (const leave of ["back", "rebase"] as const) {
      const r = rig();
      reviewing(r);
      const { session, tab: t } = await r.open({ id: "one" }, tab({ confirm: async () => true }));
      await edit(session, 1, "mine");
      if (leave === "rebase") {
        r.adapter.saved = { name: "theirs", note: "" };
        r.adapter.revision++;
      }
      await session.submit(false);
      r.clock.now += REVIEW_ARM_MS;
      await session.handle(leave === "back" ? { type: "editor.back" } : { type: "editor.resolve", how: "rebase" });
      r.clock.now += REVIEW_ARM_MS - 1;
      await session.handle({ type: "editor.submit" });
      await session.handle({ type: "editor.discard" });
      expect([t.last().status, t.last().draft, t.closed], leave).toEqual(["editing", { name: "mine", note: "" }, 0]);
      r.clock.now += 1;
      await session.handle({ type: "editor.discard" });
      expect(t.closed, leave).toBe(1);
    }
  });

  it("puts its own draft back on a page whose change it could not take", async () => {
    const r = rig();
    const { session, tab: t } = await r.open();
    await edit(session, 1, "mine");
    const hold = gate();
    r.adapter.outcome = async () => { await hold.wait; return { type: "cancelled" }; };
    const running = session.submit(false);
    const typedInto = t.last().rev;
    await edit(session, 2, "typed during the save");
    expect(t.last().rev).toBeGreaterThan(typedInto);
    expect(t.last().draft).toEqual({ name: "mine", note: "" });
    hold.open();
    await running;
    const current = t.last().rev;
    await session.handle({ type: "editor.draft", seq: 3, rev: typedInto, draft: { name: "from before", note: "" } });
    expect(t.last().rev).toBeGreaterThan(current);
    expect(t.last().draft).toEqual({ name: "mine", note: "" });
  });

  it("redraws the draft lists when a draft starts or stops differing from the saved values", async () => {
    const r = rig();
    const { session } = await r.open();
    const seen = (): number => r.changed.mock.calls.length;
    let before = seen();
    await edit(session, 1, "mine");
    expect(seen()).toBe(before + 1);
    before = seen();
    await edit(session, 2, "still mine");
    expect(seen()).toBe(before);
    await edit(session, 3, "saved");
    expect(seen()).toBe(before + 1);
  });

  it("opens one child form for a repeated press, and another once the first is in use", async () => {
    const r = rig();
    const from = { origin: "parent" };
    await r.service.open("bearer", {}, from);
    await r.service.open("bearer", {}, from);
    expect(new Set(r.shown).size).toBe(1);
    const child = r.service.attach(r.shown[0]!, "bearer", tab())!;
    await child.handle({ type: "editor.ready" });
    await edit(child, 1, "mine");
    await r.service.open("bearer", {}, from);
    expect(new Set(r.shown).size).toBe(2);
  });

  it("runs an action once while the same press is still being answered", async () => {
    const adapter = new FakeAdapter();
    const hold = gate();
    const action = vi.fn(async () => { await hold.wait; return {}; });
    Object.assign(adapter, { action });
    const { session } = await rig(adapter).open();
    const press = (): Promise<void> => session.handle({ type: "editor.action", id: "add" });
    const first = press();
    await press();
    hold.open();
    await first;
    expect(action).toHaveBeenCalledTimes(1);
    await press();
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("writes once however often it is asked, and never twice for one lock key", async () => {
    const adapter = new FakeAdapter();
    Object.assign(adapter, { resourceKey: () => "file" });
    const r = rig(adapter);
    const a = await r.open({ id: "one" });
    const b = await r.open({ id: "two" });
    const hold = gate();
    adapter.outcome = async (ctx) => { await hold.wait; return adapter.write(ctx.draft); };
    const running = a.session.submit(false);
    await a.session.submit(false);
    await b.session.submit(false);
    expect(b.tab.last().banner?.tone).toBe("warn");
    await edit(a.session, 9, "while writing");
    hold.open();
    await running;
    expect(adapter.writes).toEqual([{ name: "saved", note: "" }]);
  });

  it("keeps the write's session when its tab is closed and reopened during it", async () => {
    const r = rig();
    const { id, session } = await r.open();
    await edit(session, 1, "mine");
    const hold = gate();
    r.adapter.outcome = async (ctx) => { await hold.wait; return r.adapter.write(ctx.draft); };
    const running = session.submit(false);
    r.service.detach(id, session);
    const again = tab();
    const back = r.service.attach(id, "bearer", again)!;
    await back.handle({ type: "editor.ready" });
    expect(again.last().status).toBe("busy");
    hold.open();
    await running;
    expect([r.adapter.writes.length, again.closed, r.service.drafts.list().length]).toEqual([1, 1, 0]);
  });

  it("drops a refused field's error and the summary as that field is corrected, keeping the others", async () => {
    const r = rig();
    const { session, tab: t } = await r.open();
    r.adapter.outcome = async () => ({ type: "errors", errors: { name: "taken", note: "too long" }, banner: { tone: "error", title: "Fix the fields" } });
    await session.submit(false);
    expect(t.last()).toMatchObject({ jump: 1, errors: { name: "taken", note: "too long" } });
    await session.handle({ type: "editor.draft", seq: 1, rev: t.last().rev, draft: { name: "b", note: "" } });
    expect(t.last()).toMatchObject({ banner: { title: "Fix the fields" } });
    expect(t.last().errors).toEqual({ note: "too long" });
    await session.handle({ type: "editor.draft", seq: 2, rev: t.last().rev, draft: { name: "b", note: "short" } });
    expect(t.last().errors).toEqual({});
    expect(t.last().banner).toBeUndefined();
  });

  it("keeps the draft with its expiry when the tab closed during a write that failed", async () => {
    const r = rig();
    const { id, session, tab: t } = await r.open();
    const hold = gate();
    r.adapter.outcome = async () => { await hold.wait; return { type: "errors", errors: { name: "no" } }; };
    // Not edited: a plain close would forget it, but the write still needs it.
    const running = session.submit(false);
    r.service.detach(id, session);
    const posted = t.states.length;
    expect(r.service.drafts.get(id)).toBeDefined();
    hold.open();
    await running;
    expect(t.states.length).toBe(posted);
    expect(r.service.drafts.list()).toEqual([]);
  });

  it("does not take the watch of its own write as a change of the target", async () => {
    const r = rig();
    const { session, tab: t } = await r.open();
    await edit(session, 1, "mine");
    r.adapter.outcome = async (ctx) => {
      r.adapter.missing = "moved";
      r.adapter.changed();
      await flush();
      r.adapter.missing = undefined;
      r.adapter.write(ctx.draft);
      return { type: "errors", banner: { tone: "warn", title: "partly" } };
    };
    await session.submit(false);
    expect(t.last()).toMatchObject({ status: "editing", banner: { title: "partly" }, pending: false });
  });

  it("ignores an older read that answers after a newer one", async () => {
    const r = rig();
    const { tab: t } = await r.open();
    const slow = gate();
    r.adapter.loadGate = slow.wait;
    r.adapter.external({ name: "older", note: "" });
    r.adapter.loadGate = undefined;
    r.adapter.external({ name: "newer", note: "" });
    await flush();
    slow.open();
    await flush();
    expect(t.last().draft).toEqual({ name: "newer", note: "" });
  });

  it("moves to the created object after a partial write and keeps the rest of the draft", async () => {
    const r = rig();
    const { id, session, tab: t } = await r.open({});
    r.adapter.outcome = async (ctx) => { r.adapter.write(ctx.draft); return { type: "continue", target: { id: "made" }, draft: { name: ctx.draft.name, note: "rest" } }; };
    await session.submit(false);
    expect(t.last()).toMatchObject({ status: "editing", pending: true, draft: { note: "rest" } });
    await r.service.open("bearer", { id: "made" });
    expect(r.shown.at(-1)).toBe(id);
  });

  it("offers only Close once the target is gone", async () => {
    const r = rig();
    const { session, tab: t } = await r.open();
    await edit(session, 1, "mine");
    r.adapter.missing = "It was removed.";
    await session.submit(false);
    expect(t.last()).toMatchObject({ status: "gone", banner: { title: "It was removed." }, primary: { disabled: true } });
    await edit(session, 2, "more");
    await session.submit(false);
    expect(r.adapter.writes).toEqual([]);
    await session.requestClose();
    expect(t.closed).toBe(1);
  });

  it("accepts nothing after its draft was dropped, even while the target still reads", async () => {
    const r = rig();
    const { session, tab: t } = await r.open({ id: "one", root: "file:///gone" });
    await edit(session, 1, "mine");
    r.service.drop((target) => target.root === "file:///gone");
    expect(t.last()).toMatchObject({ status: "gone", pending: false });
    r.adapter.changed();
    await flush();
    await session.submit(false);
    expect([t.last().status, r.adapter.writes.length]).toEqual(["gone", 0]);
  });

  it("hands a created object to the asking draft even when its tab is closed", async () => {
    const profile = new FakeAdapter("profile");
    const gateway = new FakeAdapter("gateway");
    Object.assign(profile, { receive: (d: { name: string }, _from: string, created: string) => ({ ...d, note: created }) });
    const r = rig(profile);
    r.service.register(gateway);
    const asker = await r.open({ id: "p" });
    await edit(asker.session, 1, "mine");
    await r.service.open("gateway", {}, { origin: asker.id });
    const child = r.shown.at(-1)!;
    const made = tab();
    const session = r.service.attach(child, "gateway", made)!;
    await session.handle({ type: "editor.ready" });
    r.service.detach(asker.id, asker.session);
    gateway.outcome = async () => ({ type: "done", created: "g1" });
    await session.submit(false);
    expect(r.shown.at(-1)).toBe(asker.id);
    const again = tab();
    await r.service.attach(asker.id, "profile", again)!.handle({ type: "editor.ready" });
    expect(again.last().draft).toEqual({ name: "mine", note: "g1" });
  });

  it("does not let a slow action overwrite what was typed meanwhile", async () => {
    const r = rig();
    const hold = gate();
    Object.assign(r.adapter, { action: async () => { await hold.wait; return { draft: { name: "picked", note: "" } }; } });
    const { session, tab: t } = await r.open();
    const acting = session.handle({ type: "editor.action", id: "pick" });
    await edit(session, 1, "typed");
    hold.open();
    await acting;
    expect(t.last().draft).toEqual({ name: "typed", note: "" });
  });
});

describe("a target that is gone", () => {
  it("drops the draft, so nothing from it reaches a later object of the same id", async () => {
    const r = rig();
    const { id, session, tab: t } = await r.open();
    await edit(session, 1, "mine");
    r.adapter.missing = "Deleted";
    await session.refresh();
    expect(t.last()).toMatchObject({ status: "gone", pending: false });
    expect(r.service.draftsFor(HOME, undefined)).toEqual([]);
    r.adapter.missing = undefined;
    await session.refresh();
    await session.submit(false);
    expect(t.last().status).toBe("gone");
    expect(r.adapter.writes).toEqual([]);
    await r.service.open("bearer", { id: "one" });
    expect(r.shown.at(-1)).not.toBe(id);
  });

  it("drops a closed draft as soon as its object is deleted", async () => {
    const r = rig();
    const { id, session } = await r.open();
    await edit(session, 1, "mine");
    r.service.detach(id, session);
    r.adapter.missing = "Deleted";
    r.adapter.changed();
    await flush();
    expect(r.service.drafts.list()).toEqual([]);
  });

  it("keeps a closed draft when the read merely failed", async () => {
    const r = rig();
    const { id, session } = await r.open();
    await edit(session, 1, "mine");
    r.service.detach(id, session);
    r.adapter.load = async () => { throw new Error("offline"); };
    r.adapter.changed();
    await flush();
    expect(r.service.drafts.list().map((d) => d.id)).toEqual([id]);
  });
});

describe("a first read that fails", () => {
  it("says so, and Retry continues the same draft", async () => {
    const r = rig();
    const load = r.adapter.load.bind(r.adapter);
    r.adapter.load = async () => { throw new Error("offline"); };
    const { id, session, tab: t } = await r.open();
    expect(t.last()).toMatchObject({ status: "failed", banner: { tone: "error", text: "offline" }, primary: { disabled: true } });
    r.adapter.load = load;
    await session.handle({ type: "editor.retry" });
    expect(t.last()).toMatchObject({ status: "editing", draft: { name: "saved", note: "" } });
    expect(t.last().banner).toBeUndefined();
    expect(r.service.drafts.list().map((d) => d.id)).toEqual([id]);
  });

  it("keeps the edits of a resumed draft", async () => {
    const r = rig();
    const { id, session } = await r.open();
    await edit(session, 1, "mine");
    r.service.detach(id, session);
    const load = r.adapter.load.bind(r.adapter);
    r.adapter.load = async () => { throw new Error("offline"); };
    const again = tab();
    const back = r.service.attach(id, "bearer", again)!;
    await back.handle({ type: "editor.ready" });
    expect(again.last().status).toBe("failed");
    r.adapter.load = load;
    await back.handle({ type: "editor.retry" });
    expect(again.last()).toMatchObject({ status: "editing", pending: true, draft: { name: "mine", note: "" } });
  });
});

describe("losing a draft on purpose", () => {
  it("asks before the Discard button drops edits, and keeps them on Cancel", async () => {
    const r = rig();
    const answers = [false, true];
    const t = tab({ confirm: async () => answers.shift()! });
    const { session } = await r.open({ id: "one" }, t);
    await edit(session, 1, "mine");
    await session.handle({ type: "editor.discard" });
    expect([t.closed, r.service.drafts.list().length]).toEqual([0, 1]);
    await session.handle({ type: "editor.discard" });
    expect([t.closed, r.service.drafts.list().length]).toEqual([1, 0]);
  });

  it("asks before a draft is discarded from a list", async () => {
    const r = rig();
    const { id, session } = await r.open();
    await edit(session, 1, "mine");
    r.service.detach(id, session);
    r.confirm.mockResolvedValueOnce(false);
    await r.service.discard(id);
    expect(r.service.drafts.list()).toHaveLength(1);
    await r.service.discard(id);
    expect(r.service.drafts.list()).toEqual([]);
  });

  it("asks before Load current replaces the edits", async () => {
    const r = rig();
    const answers = [false, true];
    const t = tab({ confirm: async () => answers.shift()! });
    const { session } = await r.open({ id: "one" }, t);
    await edit(session, 1, "mine");
    r.adapter.external({ name: "theirs", note: "" });
    await session.submit(false);
    expect(t.last().status).toBe("conflict");
    r.clock.now += REVIEW_ARM_MS;
    await session.handle({ type: "editor.resolve", how: "reload" });
    expect(t.last()).toMatchObject({ status: "conflict", draft: { name: "mine", note: "" } });
    await session.handle({ type: "editor.resolve", how: "reload" });
    expect(t.last()).toMatchObject({ status: "editing", draft: { name: "theirs", note: "" } });
  });
});

describe("writes of one resource", () => {
  it("do not run at the same time across kinds that name it", async () => {
    const held = gate();
    const adapters = (["model", "profile"] as const).map((kind) => Object.assign(new FakeAdapter(kind), { resourceKey: () => "endpoint:e1" }));
    const r = rig(adapters[0]);
    r.service.register(adapters[1]!);
    adapters[0]!.outcome = async (ctx) => { await held.wait; return adapters[0]!.write(ctx.draft); };
    const first = await r.open();
    await r.service.open("profile", { id: "one" });
    const t = tab();
    const second = r.service.attach(r.shown.at(-1)!, "profile", t)!;
    await second.handle({ type: "editor.ready" });
    await edit(first.session, 1, "a");
    await edit(second, 1, "b");
    const running = first.session.submit(false);
    await second.submit(false);
    expect(adapters[1]!.writes).toEqual([]);
    expect(t.last()).toMatchObject({ pending: true, draft: { name: "b", note: "" }, banner: { tone: "warn" } });
    held.open();
    await running;
  });
});
