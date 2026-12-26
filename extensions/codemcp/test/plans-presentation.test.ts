import { describe, expect, it } from "vitest";
import { ACTIONS, ACTION_IDS, ROUTES, type Button } from "../src/ui/presentation/actions.js";
import type { Block, Row } from "../src/ui/presentation/blocks.js";
import { freshView, pageOf, topicsFor } from "../src/ui/presentation/pages.js";
import { shellOf } from "../src/ui/presentation/shell.js";
import { isPlanTab } from "../src/ui/presentation/plans-page.js";
import { CADENCE, PresentationStore, TOPICS, type StoreDeps } from "../src/ui/presentation/store.js";
import { applyUi, knownTarget } from "../src/ui/presentation/targets.js";
import { decodeWebviewMessage } from "../src/ui/presentation/protocol.js";
import { blockedBy, maskHandle, parsePlanList, parseSessions } from "../src/ui/plans.js";
import { NOW, snap, state } from "./support/ui-state.js";
import { PLAN_A, PLAN_B, SHA, detail, session, summary } from "./support/plans.js";

const buttonsIn = (blocks: Block[]): Button[] => blocks.flatMap((b): Button[] => {
  switch (b.t) {
    case "banner": return b.actions ?? [];
    case "buttons": return b.items;
    case "list": return [...b.items.flatMap((i) => [...(i.actions ?? []), ...(i.select ? [i.select] : [])]), ...(b.empty?.actions ?? [])];
    case "disclosure": return buttonsIn(b.blocks);
    case "split": return [...buttonsIn(b.head ?? []), ...buttonsIn(b.primary), ...buttonsIn(b.detail)];
    case "rows": return b.items.flatMap((r) => [...(r.button ? [r.button] : []), ...(r.go ? [r.go] : [])]);
    case "heading": return b.link ? [b.link] : [];
    case "grid": return b.rows.flatMap((r) => [...(r.actions ?? []), ...(r.select ? [r.select] : [])]);
    default: return [];
  }
});
const flat = (blocks: Block[]): Block[] => blocks.flatMap((b) => (b.t === "disclosure" ? [b, ...flat(b.blocks)] : b.t === "split" ? [b, ...flat(b.head ?? []), ...flat(b.primary), ...flat(b.detail)] : [b]));
const rowsOf = (blocks: Block[], label: string): Row[] => flat(blocks).flatMap((b) => (b.t === "rows" && b.label === label ? b.items : []));
const sessions = (blocks: Block[]) => flat(blocks).flatMap((b) => (b.t === "list" && b.label === "Plan Mode sessions" ? b.items : []));
const listed = (blocks: Block[]): Row[] => flat(blocks).flatMap((b) => (b.t === "rows" ? b.items.filter((r) => r.id.startsWith("plan.")) : []));

const plans = [
  summary({ planId: PLAN_A, title: "Add plan mode", status: "in_review", revision: 3 }),
  summary({ planId: PLAN_B, title: "Old idea", status: "approved", revision: 2, approved: { revision: 2, ledgerVersion: 1, bodyHash: SHA("a"), ledgerHash: SHA("b"), approvedAtUnixMs: NOW - 1000, approvedBy: "user" }, hasNewerDraft: true, progress: { done: 1, total: 4 } }),
];

describe("the Plans route", () => {
  it("is a route of the Control Center under Work, asks for the plans (and the sessions) and badges plans waiting for review", () => {
    expect(ROUTES).toContain("plans");
    expect(topicsFor("plans")).toEqual(["plans", "planSessions"]);
    expect(topicsFor("plans", { telegramTab: "overview", selectedPlan: PLAN_A })).toEqual(["plans", "planDetail", "planSessions"]);
    expect(topicsFor("overview")).toContain("plans");
    const nav = shellOf(state({ plans }), "plans").nav.flatMap((g) => g.items);
    expect(nav.map((n) => n.route)).toContain("plans");
    expect(nav.find((n) => n.route === "plans")).toMatchObject({ label: "Plans", active: true, badge: 1 });
    expect(shellOf(state({ plans: [] }), "overview").nav.flatMap((g) => g.items).find((n) => n.route === "plans")!.badge).toBeUndefined();
  });

  it("groups the plans by state, keeps revision, approval, progress and age, and puts the waiting one forward", () => {
    const p = pageOf("plans", state({ plans }), freshView());
    expect(flat(p.blocks).flatMap((b) => (b.t === "heading" && b.level === 2 ? [b.text] : [])).slice(0, 2)).toEqual(["Awaiting review · 1", "Active · 1"]);
    const rows = listed(p.blocks);
    expect(rows.map((r) => r.id)).toEqual([`plan.${PLAN_A}`, `plan.${PLAN_B}`]);
    expect(rows[0]!.text).toBe("Revision 3 · Updated 1m ago");
    expect(rows[1]!.text).toContain("Approved (newer draft exists) · Revision 2 · Approved 2 · 1 of 4 done");
    expect(rows[0]!.go).toMatchObject({ action: "ui.plans.select", target: PLAN_A });
    expect(buttonsIn(p.blocks).filter((x) => x.action === "plans.review")).toEqual([expect.objectContaining({ target: PLAN_A, primary: true })]);
    expect(p.head?.buttons).toEqual([expect.objectContaining({ action: "plans.edit", target: PLAN_A })]);
  });

  it("without the plan store it says so honestly and offers diagnostics", () => {
    const p = pageOf("plans", state({ plans: undefined, plansError: "work plans need the native module" }), freshView());
    expect(JSON.stringify(p)).toContain("Plans unavailable");
    expect(JSON.stringify(p)).toContain("native module");
    expect(buttonsIn(p.blocks)).toEqual([expect.objectContaining({ route: "diagnostics" })]);
  });

  it("the sessions list masks the handle and offers End, and Enroll only for a session waiting to be enrolled", () => {
    const planning = session();
    const waiting = session({ handle: "w-fedcba9876543210", state: "awaiting-enrollment", main: false, transport: "oauth", idleExpiresAtUnixMs: NOW - 1 });
    const items = sessions(pageOf("plans", state({ plans, planSessions: [planning, waiting] }), freshView()).blocks);
    expect(items).toHaveLength(2);
    expect(items[0]!.title).toBe(maskHandle(planning.handle));
    expect(items[0]!.title).not.toContain(planning.handle.slice(4, -4));
    expect(items[0]!.subtitle).toBe(`chatgpt (openai-tunnel) · ${"ws1:0123456789abcdef0123456789abcdef".slice(-12)}`);
    expect(items[0]!.status?.label).toBe("Planning");
    expect(items[0]!.actions!.map((a) => a.action)).toEqual(["plans.session.end"]);
    expect(items[1]!.status).toMatchObject({ label: "Needs enrolling", tone: "warn" });
    expect(items[1]!.meta?.[0]).toContain("Expired");
    expect(items[1]!.actions!.map((a) => [a.action, a.target])).toEqual([["plans.session.enroll", waiting.handle], ["plans.session.end", waiting.handle]]);
    const none = pageOf("plans", state({ plans, planSessions: [] }), freshView());
    expect(JSON.stringify(none)).toContain("No session is in Plan Mode");
    expect(JSON.stringify(pageOf("plans", state({ plans, planSessionsError: "old gateway" }), freshView()))).toContain("old gateway");
  });
});

describe("one plan", () => {
  const open = (tab: "draft" | "ledger" | "history" | "implement", st = state({ plans, planDetail: detail({ summary: { status: "in_review" } }) })) => pageOf("plans", st, { ...freshView(), selectedPlan: PLAN_A, planTab: tab });

  it("an open plan offers Review, the implement prompt, Edit, Reject, Archive and a danger Delete, with its tabs in the details", () => {
    const p = open("draft");
    const all = [...buttonsIn(p.blocks).filter((x) => x.action !== "ui.plans.select"), ...p.head!.buttons!];
    expect(all.map((x) => x.action).sort()).toEqual(["plans.archive", "plans.copyImplementPrompt", "plans.delete", "plans.edit", "plans.reject", "plans.review"]);
    const split = p.blocks.find((b) => b.t === "split");
    expect(split).toMatchObject({ detailKey: PLAN_A, head: [expect.objectContaining({ t: "filters", tabs: true })] });
    expect(all.find((x) => x.action === "plans.delete")).toMatchObject({ danger: true, target: PLAN_A });
    expect(all.filter((x) => x.primary).map((x) => x.action)).toEqual(["plans.review"]);
    const approved = pageOf("plans", state({ plans, planDetail: detail({ summary: { planId: PLAN_B, status: "approved" } }) }), { ...freshView(), selectedPlan: PLAN_B });
    expect(buttonsIn(approved.blocks).map((x) => x.action)).not.toContain("plans.review");
  });

  it("an unknown or vanished selection falls back to the list, and a detail that is not loaded yet says so", () => {
    expect(listed(pageOf("plans", state({ plans }), { ...freshView(), selectedPlan: "plan-ffffffffffff" }).blocks)).toHaveLength(2);
    expect(JSON.stringify(open("ledger", state({ plans })).blocks)).toContain("Loading");
    expect(JSON.stringify(open("ledger", state({ plans, planDetailError: "host gone" })).blocks)).toContain("host gone");
  });

  it("Draft shows the Markdown source read-only, never as markup, and says when the page shows only part of it", () => {
    const evil = "<img src=x onerror=alert(1)>\u202e\n# T";
    const blocks = open("draft", state({ plans, planDetail: detail({ body: evil }) })).blocks;
    const pre = flat(blocks).find((b) => b.t === "pre");
    expect(pre && pre.t === "pre" ? pre.text : "").toContain("U+202E");
    const long = open("draft", state({ plans, planDetail: detail({ body: "x".repeat(70_000) }) })).blocks;
    expect(JSON.stringify(long)).toContain("Only the first 60000 characters");
  });

  it("Ledger & Review marks locked and open decisions, blocking items, lint, steps and comments with their own actions", () => {
    const p = open("ledger");
    const json = JSON.stringify(p.blocks);
    expect(json).toContain("Locked: 2 | Open: 2 (blocking: 1)");
    expect(json).toContain("Locked by you");
    expect(json).toContain("Reported by the agent");
    expect(json).toContain("Blocking");
    expect(json).toContain("step_no_verification");
    const b = buttonsIn(p.blocks);
    expect(b.filter((x) => x.action === "plans.lockDecision").map((x) => x.target)).toEqual([`${PLAN_A}:d1`]);
    expect(b.filter((x) => x.action === "plans.resolveComment").map((x) => x.target)).toEqual([`${PLAN_A}:c1`]);
    expect(b.some((x) => x.action === "plans.comment" && x.target === PLAN_A)).toBe(true);
    const steps = rowsOf(p.blocks, "Steps");
    expect(steps.map((r) => [r.lead, r.title, r.text?.split(" · ")[0]])).toEqual([["s1", "Store", "Waits for: Nothing"], ["s2", "UI", "Waits for: s1"]]);
    expect(steps[1]!.status).toMatchObject({ label: "None listed", tone: "warn" });
  });

  it("a step waiting for an unfinished step is shown as blocked once the plan is approved, and done steps unblock it", () => {
    const d = detail({ summary: { status: "approved", approved: { revision: 1, ledgerVersion: 1, bodyHash: SHA("a"), ledgerHash: SHA("b"), approvedAtUnixMs: 1, approvedBy: "user" } } }, { progress: { progressVersion: 1, steps: [{ id: "s1", state: "started" }], completion: null } });
    expect(blockedBy(d.read.ledger.steps[1]!, d.progress)).toEqual(["s1"]);
    expect(blockedBy(d.read.ledger.steps[1]!, { progressVersion: 2, steps: [{ id: "s1", state: "done" }], completion: null })).toEqual([]);
    const rows = rowsOf(open("ledger", state({ plans, planDetail: d })).blocks, "Steps");
    expect(rows[1]!.status?.label).toBe("Blocked by s1");
    expect(rows[0]!.status?.label).toBe("started");
  });

  it("History lists revisions, ledger versions and events", () => {
    const p = open("history");
    expect(rowsOf(p.blocks, "Revisions")).toHaveLength(1);
    expect(rowsOf(p.blocks, "Ledger versions")).toHaveLength(1);
    expect(flat(p.blocks).some((b) => b.t === "timeline" && b.items.length === 1)).toBe(true);
  });

  it("Implement is disabled with its reason until a revision is approved, then pins the approved revision", () => {
    const before = buttonsIn(open("implement").blocks).find((x) => x.action === "plans.copyImplementPrompt")!;
    expect(before.disabledReason).toBeTruthy();
    const approved = detail({ summary: { status: "approved", approved: { revision: 1, ledgerVersion: 1, bodyHash: SHA("a"), ledgerHash: SHA("b"), approvedAtUnixMs: NOW - 5000, approvedBy: "user" } } });
    const p = open("implement", state({ plans, planDetail: approved }));
    const btn = buttonsIn(p.blocks).find((x) => x.action === "plans.copyImplementPrompt")!;
    expect(btn).toMatchObject({ primary: true, target: PLAN_A });
    expect(btn.disabledReason).toBeUndefined();
    expect(JSON.stringify(p.blocks)).toContain(`codemcp://plans/${PLAN_A}/revisions/1`);
  });

  it("every plan button is a known action with the target its command needs, and no label has an ellipsis", () => {
    const withAll = state({ plans, planSessions: [session(), session({ handle: "w-1234567890abcdef", state: "awaiting-enrollment" })], planDetail: detail({ summary: { status: "in_review" } }) });
    for (const tab of ["draft", "ledger", "history", "implement"] as const) {
      for (const b of buttonsIn(open(tab, withAll).blocks)) {
        expect(ACTION_IDS, b.label).toContain(b.action);
        const spec = ACTIONS[b.action!];
        if (spec.kind === "command" && "target" in spec) expect(b.target, b.label).toBeTruthy();
        expect(b.label, b.label).not.toContain("…");
      }
    }
  });
});

describe("what a plan button may reach", () => {
  const st = state({ plans, planSessions: [session()], planDetail: detail({ summary: { status: "in_review" } }) });

  it("targets must exist now: a plan, a decision of the open plan, an unresolved comment, a listed session", () => {
    expect(knownTarget("plan", "codemcp.plans.review", PLAN_A, st)).toBe(true);
    expect(knownTarget("plan", "codemcp.plans.review", "plan-ffffffffffff", st)).toBe(false);
    expect(knownTarget("plan", "codemcp.plans.review", "../x", st)).toBe(false);
    expect(knownTarget("planDecision", "codemcp.plans.lockDecision", `${PLAN_A}:d1`, st)).toBe(true);
    expect(knownTarget("planDecision", "codemcp.plans.lockDecision", `${PLAN_A}:nope`, st)).toBe(false);
    expect(knownTarget("planDecision", "codemcp.plans.lockDecision", `${PLAN_B}:d1`, st)).toBe(false);
    expect(knownTarget("planComment", "codemcp.plans.resolveComment", `${PLAN_A}:c1`, st)).toBe(true);
    expect(knownTarget("planComment", "codemcp.plans.resolveComment", `${PLAN_A}:c9`, st)).toBe(false);
    expect(knownTarget("planSession", "codemcp.plans.session.end", session().handle, st)).toBe(true);
    expect(knownTarget("planSession", "codemcp.plans.session.end", "unlisted-handle", st)).toBe(false);
    expect(knownTarget("plan", "codemcp.plans.review", PLAN_A, state())).toBe(false);
  });

  it("selecting opens a listed plan with its first tab, selecting it again closes it, and tabs take only known names", () => {
    const sel = applyUi("select-plan", PLAN_A, st, { ...freshView(), planTab: "history" })!;
    expect(sel).toMatchObject({ selectedPlan: PLAN_A, planTab: "draft" });
    expect(applyUi("select-plan", PLAN_A, st, sel)!.selectedPlan).toBeUndefined();
    expect(applyUi("select-plan", "plan-ffffffffffff", st, freshView())).toBeUndefined();
    expect(applyUi("plans-tab", "ledger", st, sel)!.planTab).toBe("ledger");
    expect(applyUi("plans-tab", "approve", st, sel)).toBeUndefined();
    expect(isPlanTab("implement")).toBe(true);
  });

  it("there is no approval action: the only ways a page reaches a decision are Review and Send back", () => {
    expect(Object.keys(ACTIONS).filter((k) => k.startsWith("plans.") && /approve/i.test(k))).toEqual([]);
    for (const [id, spec] of Object.entries(ACTIONS)) if (id.startsWith("plans.")) expect(spec).toMatchObject({ kind: "command", command: expect.stringMatching(/^codemcp\.plans\./) });
    expect(decodeWebviewMessage({ type: "action", action: "plans.approve" })).toBeUndefined();
    expect(decodeWebviewMessage({ type: "action", action: "plans.review" })).toBeUndefined(); // needs a target
    expect(decodeWebviewMessage({ type: "action", action: "plans.review", target: PLAN_A })).toEqual({ type: "action", action: "plans.review", target: PLAN_A });
  });
});

describe("the plan topics", () => {
  function fixture(host: StoreDeps["host"], gateway: StoreDeps["gateway"] = () => Promise.resolve({ sessions: [] })) {
    const store = new PresentationStore({
      snapshot: () => snap(), gateway, host, identity: () => "ws1:abc", approvals: () => ({ pending: [], history: [] }),
      features: () => ({ remoteName: undefined, appName: "Code", uiKind: "desktop", trusted: true }), now: () => NOW, setTimeout: () => 0, clearTimeout: () => undefined, log: () => undefined,
    });
    store.noteSnapshot();
    return store;
  }

  it("reads the list, the selected plan in one go (including the approved revision) and the sessions; the host is asked as the editor user", async () => {
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    const store = fixture((m, p) => {
      expect(m).toBe("plans.call");
      expect(p["identity"]).toBe("ws1:abc");
      const method = String(p["method"]);
      calls.push({ method, args: p["args"] as Record<string, unknown> });
      if (method === "list") return Promise.resolve({ plans: [summary({ planId: PLAN_B, status: "approved", approved: { revision: 1, ledgerVersion: 1, bodyHash: SHA("a"), ledgerHash: SHA("b"), approvedAtUnixMs: 1, approvedBy: "user" } })] });
      if (method === "read") return Promise.resolve({ ...(JSON.parse(JSON.stringify({ plan: summary({ planId: PLAN_B, status: "approved", approved: { revision: 1, ledgerVersion: 1, bodyHash: SHA("a"), ledgerHash: SHA("b"), approvedAtUnixMs: 1, approvedBy: "user" } }), revision: 1, body: "# x", bodyHash: SHA("a"), ledgerHash: SHA("b"), ledgerVersion: 1, ledger: {} })) as Record<string, unknown>) });
      if (method === "progress_get") return Promise.resolve({ progressVersion: 0, steps: [], completion: null });
      if (method === "comments") return Promise.resolve({ comments: [] });
      return Promise.resolve({ revisions: [], ledgerVersions: [], events: [], errors: [], warnings: [], ok: true, line: "" });
    }, (m) => Promise.resolve(m === "plansession.list" ? { sessions: [session()] } : {}));
    store.setPlanSelected(PLAN_B);
    await store.fetch(["plans", "planDetail", "planSessions"]);
    const st = store.state();
    expect(st.plans).toHaveLength(1);
    expect(st.planSessions).toHaveLength(1);
    expect(st.planDetail?.approved?.revision).toBe(1);
    expect(st.planDetail?.progress).toBeDefined();
    expect(calls.filter((c) => c.method === "read").map((c) => c.args)).toEqual([{ planId: PLAN_B }, { planId: PLAN_B, revision: "approved" }]);
  });

  it("a failing plan store is reported as unavailable with a sanitized reason, and an unselected plan fetches nothing", async () => {
    const calls: string[] = [];
    const store = fixture((_m, p) => { calls.push(String(p["method"])); return Promise.reject(new Error("work plans need the native module")); });
    await store.fetch(["plans", "planDetail"]);
    expect(store.state().plansError).toContain("native module");
    expect(store.state().planDetail).toBeUndefined();
    expect(calls).toEqual(["list"]);
  });

  it("is polled like the other topics, and the lists parse only what has the expected shape", () => {
    expect(TOPICS).toEqual(expect.arrayContaining(["plans", "planDetail", "planSessions"]));
    for (const t of ["plans", "planDetail", "planSessions"] as const) expect(CADENCE[t]).toBeGreaterThan(0);
    expect(parsePlanList({ plans: [{ planId: "nope", title: "x", status: "draft" }, summary()] })).toHaveLength(1);
    expect(parsePlanList({})).toBeUndefined();
    expect(parseSessions({ sessions: [{ handle: "ok-handle-123", state: "weird" }, { handle: "bad handle", state: "planning" }, session()] })).toHaveLength(1);
  });
});
