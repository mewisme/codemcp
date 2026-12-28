import { describe, expect, it } from "vitest";
import { DecisionController, escapeChoice, type Outgoing } from "../src/ui/decision-controller.js";
import { decisionHtml, modelJson } from "../src/ui/decision-page.js";
import type { PlanDetail } from "../src/ui/plans.js";
import { PlanReviews, ReviewGate, diffText, ledgerText, reviewModel, reviewView, type ReviewModel, type ReviewUi } from "../src/ui/plans-review.js";
import { PLAN_A, SHA, detail, fakeStore, parseLedger, LEDGER_JSON, session } from "./support/plans.js";

const IDENTITY = "ws1:abc";

function rig(opts: { identity?: () => string | undefined; body?: string; handle?: string | null; sessions?: ReturnType<typeof session>[]; endFails?: boolean } = {}) {
  const store = fakeStore({ ...(opts.body !== undefined ? { body: opts.body } : {}), ...(opts.handle !== undefined ? { handle: opts.handle } : {}) });
  const order: string[] = [];
  const opened: { model: ReviewModel; post: (raw: unknown) => void; panel: object; signal: AbortSignal; close: () => void }[] = [];
  const said: { level: string; text: string }[] = [];
  let id: string | undefined = IDENTITY;
  const ui: ReviewUi = {
    open(model, onMessage, signal) {
      const panel = {};
      let close = (): void => undefined;
      const closed = new Promise<void>((resolve) => { close = resolve; signal.addEventListener("abort", () => { resolve(); }); });
      opened.push({ model, post: (raw) => onMessage(panel, raw), panel, signal, close });
      return { panel, closed, reveal: () => undefined };
    },
    say: (level, text) => { said.push({ level, text }); },
  };
  const reviews = new PlanReviews({
    host: (method, payload) => (method === "plans.call" ? store.call(String(payload["method"]), payload["args"] as Record<string, unknown>) : Promise.resolve({})),
    gateway: (method, payload) => {
      order.push(`gateway:${method}`);
      if (method === "plansession.list") return Promise.resolve({ sessions: opts.sessions ?? [] });
      if (method === "plansession.end") return opts.endFails ? Promise.reject(new Error("gateway gone")) : Promise.resolve({ ended: payload["handle"] });
      return Promise.resolve({});
    },
    identity: opts.identity ?? (() => id),
    workspaceLabel: () => "demo",
    ui, refresh: () => Promise.resolve(), log: () => undefined,
  });
  return { store, order, reviews, opened, said, setIdentity: (v: string | undefined) => { id = v; } };
}
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
const decide = (choice: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: "decide", choice, ...extra });

describe("the plan review page shows everything and pins what it showed", () => {
  it("shows the whole Markdown (exact source and a preview), the whole ledger, the lint result and the hashes", () => {
    const body = "# Plan\n\n<script>alert(1)</script>\n\n## 1. Goal\nShip it.\n";
    const m = reviewModel(detail({ body, summary: { status: "in_review" } }, { lint: { errors: [], warnings: [{ code: "section_missing", message: "no Risks section" }], ok: true } }), IDENTITY, "demo");
    const v = reviewView(m);
    expect(v.page).toBe("work-plan");
    const text = JSON.stringify(v);
    expect(v.sections.find((s) => s.kind === "markdown")).toMatchObject({ text: body });
    expect(v.sections.find((s) => s.kind === "code" && s.heading.startsWith("Markdown source"))).toMatchObject({ text: body });
    expect(text).toContain(SHA("a"));
    expect(text).toContain(SHA("b"));
    expect(text).toContain("section_missing");
    expect(text).toContain("d1: Use SQLite");
    expect(text).toContain("demo");
    expect(v.actions.positive).toBeDefined();
    expect(v.countdown).toBeUndefined();
  });

  it("offers no Approve for a plan that is not waiting for review, and says so", () => {
    const v = reviewView(reviewModel(detail({ summary: { status: "draft" } }), IDENTITY, "demo"));
    expect(v.actions.positive).toBeUndefined();
    expect(JSON.stringify(v)).toContain("not waiting for review");
  });

  it("compares with the previously approved revision and says when there is none", () => {
    const withPrev = detail({ revision: 2, summary: { status: "in_review", approved: { revision: 1, ledgerVersion: 1, bodyHash: SHA("c"), ledgerHash: SHA("d"), approvedAtUnixMs: 1, approvedBy: "user" } } }, {});
    const approved = detail({ revision: 1, body: "# Plan\nold line\n" }).read;
    const m = reviewModel({ ...withPrev, approved }, IDENTITY, "demo");
    const diff = reviewView(m).sections.find((s) => s.kind === "code" && s.diff);
    expect(diff).toBeDefined();
    expect(diff && "text" in diff ? diff.text : "").toContain("-old line");
    expect(JSON.stringify(reviewView(reviewModel(detail({ summary: { status: "in_review" } }), IDENTITY, "demo")))).toContain("No earlier revision was approved");
  });

  it("shows what changed in the ledger when only the ledger changed since the approval", () => {
    const now = detail({ ledgerVersion: 2, summary: { status: "in_review" } });
    const ledger = { ...now.read.ledger, goal: { ...now.read.ledger.goal, text: "The goal approved before" } };
    const code = (approved: Partial<PlanDetail["read"]>): { heading: string; text: string; diff: boolean }[] => reviewView(reviewModel({ ...now, approved: { ...now.read, ...approved } }, IDENTITY, "demo")).sections
      .flatMap((s) => (s.kind === "code" && s.heading.includes("since the approved") ? [{ heading: s.heading, text: s.text, diff: s.diff }] : []));
    const [text, changes] = code({ ledgerVersion: 1, ledger });
    expect(text).toMatchObject({ text: "The text is the same; only the ledger changed.", diff: false });
    expect(changes).toMatchObject({ heading: "Ledger changes since the approved version 1", diff: true });
    expect(changes?.text).toContain("-Goal: The goal approved before");
    expect(changes?.text).toContain(`+Goal: ${now.read.ledger.goal.text}`);
    const both = code({ revision: 1, ledgerVersion: 1, body: "old line\n", ledger });
    expect(both.map((s) => s.diff)).toEqual([true, true]);
    expect(code({ revision: 1, body: "old line\n" }).map((s) => s.diff)).toEqual([true, false]);
    const same = JSON.stringify(reviewView(reviewModel({ ...now, approved: now.read }, IDENTITY, "demo")));
    expect(same).toContain("Nothing changed since revision");
    expect(same).not.toContain("No earlier revision was approved");
  });

  it("the model is inert JSON: control characters are shown as escapes and nothing can end the script element", () => {
    const html = decisionHtml({ cspSource: "x", css: "c", js: "j", nonce: "n" }, reviewView(reviewModel(detail({ body: "</script><img src=x>\u202e\n" }), IDENTITY, "demo")));
    expect(html.match(/<\/script>/g)).toHaveLength(2); // the model element and the page script, nothing from the body
    expect(modelJson(reviewView(reviewModel(detail({ body: "\u202e" }), IDENTITY, "demo")))).toContain("U+202E");
  });

  it("ledger text carries every field of the ledger", () => {
    const text = ledgerText(parseLedger(LEDGER_JSON));
    for (const part of ["Ship plans", "no self approval", "d1", "private per workspace", "repo files", "[blocking]", "Recommended default: 50", "[I] one workspace", "stale plan", "https://example.com/a", "s2", "Waits for: s1", "cargo test"]) expect(text, part).toContain(part);
  });

  it("a line diff marks added and removed lines with context and handles an unchanged text", () => {
    expect(diffText("a\nb\nc", "a\nb\nc")).toBe("");
    const d = diffText("a\nb\nc\nd\ne\nf\ng\nh\ni\nj", "a\nb\nX\nd\ne\nf\ng\nh\ni\nj\nk");
    expect(d).toContain("-c");
    expect(d).toContain("+X");
    expect(d).toContain("+k");
    expect(d.split("\n").filter((l) => l.startsWith("-"))).toEqual(["-c"]);
  });
});

describe("the review gate", () => {
  const gate = (canApprove = true): { g: ReviewGate; panel: object } => { const g = new ReviewGate(canApprove); const panel = {}; g.bind(panel); return { g, panel }; };

  it("accepts exactly one decision, from the bound page only", () => {
    const { g, panel } = gate();
    expect(g.accept({}, decide("approve"))).toBeUndefined();
    expect(g.accept(panel, decide("approve"))).toEqual({ choice: "approve" });
    expect(g.accept(panel, decide("reject"))).toBeUndefined();
  });

  it("refuses forged shapes, extra fields, other choices and a comment that is not a short string", () => {
    for (const raw of [null, [], "approve", {}, decide("deny"), decide("allowOnce"), decide("approve", { comment: "x" }), decide("close", { scopes: [] }), { ...decide("approve"), extra: 1 }, { choice: "approve" }, decide("reject", { comment: 5 }), decide("reject", { comment: "x".repeat(4001) }), decide("reject", { comment: "x", scopes: [] })]) {
      const { g, panel } = gate();
      expect(g.accept(panel, raw), JSON.stringify(raw)).toBeUndefined();
    }
  });

  it("never accepts Approve for a plan that cannot be approved, but still accepts Reject and Close", () => {
    const { g, panel } = gate(false);
    expect(g.accept(panel, decide("approve"))).toBeUndefined();
    expect(g.accept(panel, decide("reject", { comment: " fix it " }))).toEqual({ choice: "reject", comment: "fix it" });
  });

  it("nothing is accepted after the gate was closed", () => {
    const { g, panel } = gate();
    g.close();
    expect(g.accept(panel, decide("close"))).toBeUndefined();
  });
});

describe("deciding a review", () => {
  it("Approve sends exactly the revision and both hashes the page showed, and nothing else decides", async () => {
    const r = rig();
    await r.reviews.review(PLAN_A);
    expect(r.opened).toHaveLength(1);
    const m = r.opened[0]!.model;
    r.opened[0]!.post(decide("approve"));
    await settle();
    const approve = r.store.calls.filter((c) => c.method === "approve");
    expect(approve).toEqual([{ method: "approve", args: { planId: PLAN_A, bodyRevision: m.revision, bodyHash: m.bodyHash, ledgerVersion: m.ledgerVersion, ledgerHash: m.ledgerHash } }]);
    expect(r.store.status()).toBe("approved");
    expect(r.opened[0]!.signal.aborted).toBe(true);
    expect(r.said.at(-1)?.level).toBe("info");
  });

  it("a plan that changed while the page was open approves nothing: the page is replaced by the current version with a notice", async () => {
    const r = rig();
    await r.reviews.review(PLAN_A);
    r.store.agentWrites("# changed under the reader\n");
    r.store.submit();
    r.opened[0]!.post(decide("approve"));
    await settle();
    expect(r.store.status()).toBe("in_review"); // not approved
    expect(r.opened).toHaveLength(2);
    expect(r.opened[1]!.model.revision).toBe(2);
    expect(JSON.stringify(reviewView(r.opened[1]!.model))).toContain("changed while this page was open");
    expect(r.said.some((s) => s.level === "warn")).toBe(true);
    // The new page decides with ITS numbers, not the old ones.
    r.opened[1]!.post(decide("approve"));
    await settle();
    expect(r.store.status()).toBe("approved");
  });

  it("closing the page, Close, and Escape decide nothing", async () => {
    const r = rig();
    await r.reviews.review(PLAN_A);
    r.opened[0]!.close();
    await settle();
    expect(r.store.calls.some((c) => c.method === "approve" || c.method === "reject")).toBe(false);
    await r.reviews.review(PLAN_A);
    r.opened[1]!.post(decide("close"));
    await settle();
    expect(r.store.calls.some((c) => c.method === "approve" || c.method === "reject")).toBe(false);
    expect(escapeChoice("work-plan")).toBe("close");
  });

  it("a window that moved to another workspace decides nothing", async () => {
    const r = rig();
    await r.reviews.review(PLAN_A);
    r.setIdentity("ws1:other");
    r.opened[0]!.post(decide("approve"));
    await settle();
    expect(r.store.calls.some((c) => c.method === "approve")).toBe(false);
    expect(r.said.at(-1)?.level).toBe("warn");
  });

  it("Reject sends the comment and returns the plan to draft", async () => {
    const r = rig();
    await r.reviews.review(PLAN_A);
    r.opened[0]!.post(decide("reject", { comment: "split step 2" }));
    await settle();
    expect(r.store.calls.find((c) => c.method === "reject")?.args).toEqual({ planId: PLAN_A, comment: "split step 2" });
    expect(r.store.status()).toBe("draft");
  });

  it("opening the same plan again reveals the open page instead of a second one, and nothing opens without a workspace", async () => {
    const r = rig();
    await r.reviews.review(PLAN_A);
    await r.reviews.review(PLAN_A);
    expect(r.opened).toHaveLength(1);
    const none = rig({ identity: () => undefined });
    await none.reviews.review(PLAN_A);
    expect(none.opened).toHaveLength(0);
    expect(none.store.calls).toHaveLength(0);
  });

  it("a plan that is not in review can be read but never approved, even by a forged message", async () => {
    const r = rig();
    r.store.agentWrites("# draft again\n");
    await r.reviews.review(PLAN_A);
    r.opened[0]!.post(decide("approve"));
    await settle();
    expect(r.store.calls.some((c) => c.method === "approve")).toBe(false);
  });
});

describe("Approve and end that session's Plan Mode", () => {
  const H = "h-0123456789abcdef";
  const view = (r: ReturnType<typeof rig>) => reviewView(r.opened[0]!.model);

  it("is offered only when the submitting session is listed and still planning", async () => {
    const yes = rig({ handle: H, sessions: [session({ handle: H })] });
    await yes.reviews.review(PLAN_A);
    expect(view(yes).actions.approveEnd).toBeDefined();
    for (const o of [{ handle: null, sessions: [session({ handle: H })] }, { handle: H, sessions: [] }, { handle: H, sessions: [{ ...session({ handle: H }), state: "enrolled" as never }] }, { handle: H, sessions: [session({ handle: "other-handle-12345" })] }]) {
      const r = rig(o);
      await r.reviews.review(PLAN_A);
      expect(view(r).actions.approveEnd, JSON.stringify(o)).toBeUndefined();
      expect(view(r).actions.positive).toBeDefined();
      r.opened[0]!.post(decide("approveEnd"));
      await settle();
      expect(r.store.calls.some((c) => c.method === "approve")).toBe(false);
    }
  });

  it("approves with the pinned hashes first and ends the session only after that succeeded", async () => {
    const r = rig({ handle: H, sessions: [session({ handle: H })] });
    await r.reviews.review(PLAN_A);
    const m = r.opened[0]!.model;
    r.opened[0]!.post(decide("approveEnd"));
    await settle();
    expect(r.store.calls.find((c) => c.method === "approve")?.args).toEqual({ planId: PLAN_A, bodyRevision: m.revision, bodyHash: m.bodyHash, ledgerVersion: m.ledgerVersion, ledgerHash: m.ledgerHash });
    expect(r.store.status()).toBe("approved");
    expect(r.order.filter((x) => x === "gateway:plansession.end")).toHaveLength(1);
  });

  it("a Conflict approves nothing and ends nothing", async () => {
    const r = rig({ handle: H, sessions: [session({ handle: H })] });
    await r.reviews.review(PLAN_A);
    r.store.agentWrites("# changed\n");
    r.opened[0]!.post(decide("approveEnd"));
    await settle();
    expect(r.store.status()).not.toBe("approved");
    expect(r.order).not.toContain("gateway:plansession.end");
  });

  it("a failure to end the session does not undo the approval and is reported", async () => {
    const r = rig({ handle: H, sessions: [session({ handle: H })], endFails: true });
    await r.reviews.review(PLAN_A);
    r.opened[0]!.post(decide("approveEnd"));
    await settle();
    expect(r.store.status()).toBe("approved");
    expect(r.said.some((s) => s.level === "warn" && s.text.includes("not ended"))).toBe(true);
  });
});

describe("the page controller for work-plan reviews", () => {
  const v = reviewView(reviewModel(detail({ summary: { status: "in_review" } }), IDENTITY, "demo"));
  const make = (view = v): { c: DecisionController; sent: Outgoing[] } => { const sent: Outgoing[] = []; return { c: new DecisionController(view, (m) => sent.push(m)), sent }; };

  it("posts approve, reject (with the typed comment) or close once, and never a gateway choice", () => {
    const a = make();
    expect(a.c.decide("allowOnce")).toBe(false);
    expect(a.c.decide("deny")).toBe(false);
    expect(a.c.decide("approve")).toBe(true);
    expect(a.c.decide("close")).toBe(false);
    expect(a.sent).toEqual([{ type: "decide", choice: "approve" }]);
    const b = make();
    b.c.setComment("  shorten it ");
    expect(b.c.decide("reject")).toBe(true);
    expect(b.sent).toEqual([{ type: "decide", choice: "reject", comment: "shorten it" }]);
    const c = make();
    expect(c.c.escape()).toBe(true);
    expect(c.sent).toEqual([{ type: "decide", choice: "close" }]);
  });

  it("has no Approve when the host offered none, and the comment stops at its limit", () => {
    const { c } = make(reviewView(reviewModel(detail({ summary: { status: "draft" } }), IDENTITY, "demo")));
    expect(c.can("approve")).toBe(false);
    expect(c.can("reject")).toBe(true);
    c.setComment("x".repeat(4001));
    expect(c.snapshot().comment).toBe("");
  });
});
