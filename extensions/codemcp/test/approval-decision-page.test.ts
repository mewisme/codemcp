import { describe, expect, it } from "vitest";
import type { DecisionPage, DecisionView, SectionView } from "../src/ui/decision-model.js";
import { DecisionController, escapeChoice, secondsLeft, type Outgoing } from "../src/ui/decision-controller.js";

const ID = "0123456789abcdef0123456789abcdef";
const SCOPES = ["read", "write", "execute", "control"];

const view = (page: DecisionPage, over: Partial<DecisionView> = {}, sections: SectionView[] = []): DecisionView => ({
  page,
  title: "t",
  sections,
  actions: { positive: { label: "Go" }, deny: { label: "Deny" } },
  countdown: { before: "", after: "", initial: "1 s", expiresAtUnixMs: 1 },
  footer: "",
  labels: { highRisk: "High", askedFor: "Asked" },
  ...over,
});
const pick = (checked: string[] = ["read"]): SectionView => ({ kind: "pick", legend: "l", hint: "h", rows: SCOPES.map((scope) => ({ scope, word: scope, help: "", high: false, requested: false, checked: checked.includes(scope), offered: true })) });
const rig = (v: DecisionView) => { const sent: Outgoing[] = []; return { c: new DecisionController(v, (m) => sent.push(m)), sent }; };

describe("decision page: approval", () => {
  const v = view("approval", { actions: { positive: { label: "Allow once" }, session: { label: "Session", scope: "edits" }, deny: { label: "Deny" } } });

  it("posts exactly the decide shape, once; every later attempt posts nothing", () => {
    const { c, sent } = rig(v);
    expect(c.decide("allowSession")).toBe(true);
    expect(c.decide("deny")).toBe(false);
    expect(c.decide("allowOnce")).toBe(false);
    expect(c.openPreview(ID)).toBe(false);
    expect(c.escape()).toBe(false);
    expect(sent).toEqual([{ type: "decide", choice: "allowSession" }]);
    expect(Object.keys(sent[0]!).sort()).toEqual(["choice", "type"]);
  });

  it("never posts a choice of another page, or an allow it did not offer", () => {
    const { c, sent } = rig(view("approval", { actions: { deny: { label: "Deny" } } }));
    expect(c.decide("approve")).toBe(false);
    expect(c.decide("allowOnce")).toBe(false);
    expect(c.decide("allowSession")).toBe(false);
    expect(sent).toEqual([]);
    expect(c.decide("deny")).toBe(true);
  });

  it("expiry removes Allow but keeps Deny", () => {
    const { c, sent } = rig(v);
    c.expire();
    expect(c.can("allowOnce")).toBe(false);
    expect(c.can("allowSession")).toBe(false);
    expect(c.decide("allowOnce")).toBe(false);
    expect(c.decide("deny")).toBe(true);
    expect(sent).toEqual([{ type: "decide", choice: "deny" }]);
  });

  it("opens a preview only with a 32-hex id, any number of times, and a decision ends previews", () => {
    const { c, sent } = rig(v);
    for (const bad of ["", "ABCDEF0123456789abcdef0123456789", ID.slice(1), `${ID}0`, "../etc/passwd", `${ID}\n`]) expect(c.openPreview(bad)).toBe(false);
    expect(c.openPreview(ID)).toBe(true);
    expect(c.openPreview(ID)).toBe(true);
    expect(c.escape()).toBe(true);
    expect(c.openPreview(ID)).toBe(false);
    expect(sent).toEqual([{ type: "openPreview", previewId: ID }, { type: "openPreview", previewId: ID }, { type: "decide", choice: "deny" }]);
  });

  it("Escape denies", () => {
    const { c, sent } = rig(v);
    expect(c.escape()).toBe(true);
    expect(sent).toEqual([{ type: "decide", choice: "deny" }]);
  });
});

describe("decision page: OAuth consent", () => {
  const v = view("oauth-consent", {}, [pick(["read"])]);

  it("posts the ticked permissions with the choice, in the order the page shows them", () => {
    const { c, sent } = rig(v);
    c.setScope("execute", true);
    c.setScope("write", true);
    expect(c.decide("approve")).toBe(true);
    expect(sent).toEqual([{ type: "decide", choice: "approve", scopes: ["read", "write", "execute"] }]);
  });

  it("needs at least one permission to approve, and Deny posts an empty list", () => {
    const { c, sent } = rig(v);
    c.setScope("read", false);
    expect(c.can("approve")).toBe(false);
    expect(c.decide("approve")).toBe(false);
    expect(c.decide("deny")).toBe(true);
    expect(sent).toEqual([{ type: "decide", choice: "deny", scopes: [] }]);
  });

  it("control selects every permission and locks the others; unticking it restores the manual selection, repeatedly", () => {
    const { c, sent } = rig(v);
    c.setScope("write", true);
    for (let i = 0; i < 3; i++) {
      c.setScope("control", true);
      c.setScope("control", true);
      expect(c.snapshot().picked).toEqual(SCOPES);
      c.setScope("write", false); // locked
      expect(c.snapshot().picked).toEqual(SCOPES);
      c.setScope("control", false);
      expect(c.snapshot().picked).toEqual(["read", "write"]);
    }
    c.decide("approve");
    expect(sent).toEqual([{ type: "decide", choice: "approve", scopes: ["read", "write"] }]);
  });

  it("approves every offered permission while control is ticked, and nothing once an empty selection is restored", () => {
    const on = rig(v);
    on.c.setScope("control", true);
    on.c.decide("approve");
    expect(on.sent).toEqual([{ type: "decide", choice: "approve", scopes: SCOPES }]);
    const off = rig(v);
    off.c.setScope("read", false);
    off.c.setScope("control", true);
    expect(off.c.can("approve")).toBe(true);
    off.c.setScope("control", false);
    expect(off.c.snapshot().picked).toEqual([]);
    expect(off.c.decide("approve")).toBe(false);
    expect(off.sent).toEqual([]);
  });

  it("expiry with control ticked still refuses Approve", () => {
    const { c, sent } = rig(v);
    c.setScope("control", true);
    c.expire();
    expect(c.decide("approve")).toBe(false);
    expect(sent).toEqual([]);
  });

  it("ignores a scope the page never offered and every change after the decision", () => {
    const { c, sent } = rig(v);
    c.setScope("root", true);
    expect(c.snapshot().picked).toEqual(["read"]);
    c.decide("approve");
    c.setScope("write", true);
    expect(c.snapshot().picked).toEqual(["read"]);
    expect(sent).toHaveLength(1);
  });

  it("a permission that is shown but not offered is never granted", () => {
    const rows = [{ scope: "read", word: "r", help: "", high: false, requested: true, checked: true, offered: false }, { scope: "write", word: "w", help: "", high: false, requested: false, checked: true, offered: true }];
    const { c, sent } = rig(view("oauth-consent", {}, [{ kind: "pick", legend: "", hint: "", rows }]));
    c.setScope("read", true);
    c.decide("approve");
    expect(sent).toEqual([{ type: "decide", choice: "approve", scopes: ["write"] }]);
  });

  it("expiry removes Approve, keeps Deny, and Escape denies", () => {
    const a = rig(v);
    a.c.expire();
    expect(a.c.decide("approve")).toBe(false);
    expect(a.c.escape()).toBe(true);
    expect(a.sent).toEqual([{ type: "decide", choice: "deny", scopes: [] }]);
  });
});

describe("decision page: OAuth rebind and Telegram review", () => {
  it.each(["oauth-rebind", "telegram-review"] as const)("%s posts only {type, choice}", (page) => {
    const { c, sent } = rig(view(page));
    expect(c.decide("allowOnce")).toBe(false);
    expect(c.openPreview(ID)).toBe(false);
    expect(c.decide("approve")).toBe(true);
    expect(c.decide("approve")).toBe(false);
    expect(sent).toEqual([{ type: "decide", choice: "approve" }]);
  });

  it("Escape decides nothing in the Telegram review and denies in the rebind", () => {
    expect(escapeChoice("telegram-review")).toBeUndefined();
    expect(escapeChoice("oauth-rebind")).toBe("deny");
    const t = rig(view("telegram-review"));
    expect(t.c.escape()).toBe(false);
    expect(t.sent).toEqual([]);
    expect(t.c.snapshot().sent).toBe(false);
    const r = rig(view("oauth-rebind"));
    expect(r.c.escape()).toBe(true);
    expect(r.sent).toEqual([{ type: "decide", choice: "deny" }]);
  });

  it("Telegram review: expiry removes Approve but Deny still posts", () => {
    const { c, sent } = rig(view("telegram-review"));
    c.expire();
    expect(c.decide("approve")).toBe(false);
    expect(c.decide("deny")).toBe(true);
    expect(sent).toEqual([{ type: "decide", choice: "deny" }]);
  });
});

describe("decision page: state", () => {
  it("tells listeners about changes and snapshots stay stable in between", () => {
    const { c } = rig(view("oauth-consent", {}, [pick()]));
    let n = 0;
    const off = c.subscribe(() => { n++; });
    const a = c.snapshot();
    expect(c.snapshot()).toBe(a);
    c.setScope("write", true);
    c.expire();
    c.expire();
    c.decide("deny");
    expect(n).toBe(3);
    off();
    expect(c.snapshot().sent).toBe(true);
  });

  it("counts whole seconds up and never below zero", () => {
    expect(secondsLeft(10_001, 10_000)).toBe(1);
    expect(secondsLeft(10_000, 10_000)).toBe(0);
    expect(secondsLeft(5_000, 10_000)).toBe(0);
    expect(secondsLeft(70_000, 10_000)).toBe(60);
  });
});
