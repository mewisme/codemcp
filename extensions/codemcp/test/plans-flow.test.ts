import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { archivePlan, commentPlan, copyImplementPrompt, deletePlan, endSession, lockDecision, rejectPlan, resolveComment, type PlansFlowDeps } from "../src/ui/plans-flow.js";
import { workspaceIdentityHash } from "../src/workspace/plans.js";
import { parseMarkdown, parseInline } from "../src/ui/markdown-lite.js";
import { PLAN_A, PLAN_B, SHA, readJson, session, summary } from "./support/plans.js";

function rig(over: { approved?: boolean; conflict?: boolean; refusal?: string; noPlans?: boolean; answers?: { confirm?: boolean; input?: string | undefined } } = {}) {
  const calls: { target: string; method: string; args: Record<string, unknown> }[] = [];
  const said: string[] = [];
  const answers = { confirm: true, input: "text" as string | undefined, ...over.answers };
  const approved = over.approved ? { revision: 2, ledgerVersion: 1, bodyHash: SHA("a"), ledgerHash: SHA("b"), approvedAtUnixMs: 1, approvedBy: "user" } : null;
  const asked: string[] = [];
  const d: PlansFlowDeps = {
    host: (_m, p) => {
      const method = String(p["method"]);
      calls.push({ target: "host", method, args: p["args"] as Record<string, unknown> });
      if (over.conflict && method !== "read" && method !== "list") return Promise.reject(new ProtocolError("Conflict", over.refusal ?? "stale: head is revision 3"));
      if (method === "read") return Promise.resolve(readJson({ ledgerVersion: 7, summary: { approved } }));
      if (method === "list") return Promise.resolve({ plans: over.noPlans ? [] : [summary({ planId: PLAN_A, status: "in_review" }), summary({ planId: PLAN_B, title: "Archived one", archived: true })] });
      if (method === "implement_prompt") return Promise.resolve({ prompt: "PROMPT" });
      return Promise.resolve({});
    },
    gateway: (method, payload) => {
      calls.push({ target: "gateway", method, args: payload });
      if (method === "plansession.list") return Promise.resolve({ sessions: [session()] });
      return Promise.resolve({});
    },
    identity: () => "ws1:abc",
    refresh: () => Promise.resolve(),
    ui: {
      confirm: (m, detail) => { asked.push(`${m}|${detail}`); return Promise.resolve(answers.confirm); },
      input: () => Promise.resolve(answers.input),
      pickPlan: (plans) => Promise.resolve(plans[0]?.planId),
      copy: (text) => { said.push(`copied:${text}`); return Promise.resolve(); },
      info: (m) => { said.push(`info:${m}`); },
      warn: (m) => { said.push(`warn:${m}`); },
    },
  };
  return { d, calls, said, asked };
}
const stored = (c: { method: string }[], ...methods: string[]): string[] => c.map((x) => x.method).filter((m) => !["read", "list"].includes(m) || methods.includes(m));

describe("plan commands act as the user and check what they were pointed at", () => {
  it("locking asks first, shows what is being locked, and sends the ledger version it just read", async () => {
    const r = rig();
    await lockDecision(r.d, `${PLAN_A}:d1`);
    expect(r.asked[0]).toContain("Use SQLite");
    expect(r.calls.find((c) => c.method === "lock_decision")?.args).toEqual({ planId: PLAN_A, expectedLedgerVersion: 7, decisionId: "d1" });
    const no = rig({ answers: { confirm: false } });
    await lockDecision(no.d, `${PLAN_A}:d1`);
    expect(stored(no.calls)).toEqual([]);
  });

  it("a decision that is already yours, is gone, or is badly named is never sent", async () => {
    const r = rig();
    await lockDecision(r.d, `${PLAN_A}:d2`);
    expect(r.calls.some((c) => c.method === "lock_decision")).toBe(false);
    await expect(lockDecision(r.d, `${PLAN_A}:zzz`)).rejects.toThrow();
    await expect(lockDecision(r.d, "../x:d1")).rejects.toThrow();
    await expect(lockDecision(r.d, undefined)).rejects.toThrow();
  });

  it("a plan that changed meanwhile is told in words and nothing else happens", async () => {
    const r = rig({ conflict: true });
    await lockDecision(r.d, `${PLAN_A}:d1`);
    expect(r.said.at(-1)).toMatch(/^warn:The plan changed meanwhile/);
  });

  it("an archived plan and a used-up limit are not reported as a change by someone else", async () => {
    for (const refusal of ["the plan is archived; restore it first", "ledger version limit reached; archive or start a new plan", "the plan database is full; delete or purge plans first"]) {
      const r = rig({ conflict: true, refusal });
      await expect(lockDecision(r.d, `${PLAN_A}:d1`)).rejects.toThrow(refusal);
      expect(r.said).toEqual([]);
    }
  });

  it("comment and resolve go through the store as the user; an empty comment sends nothing", async () => {
    const r = rig({ answers: { input: "  shorten step 2 " } });
    await commentPlan(r.d, PLAN_A);
    expect(r.calls.find((c) => c.method === "comment")?.args).toEqual({ planId: PLAN_A, text: "shorten step 2" });
    await resolveComment(r.d, `${PLAN_A}:c1`);
    expect(r.calls.find((c) => c.method === "resolve_comment")?.args).toEqual({ planId: PLAN_A, commentId: "c1" });
    const empty = rig({ answers: { input: "   " } });
    await commentPlan(empty.d, PLAN_A);
    expect(empty.calls.some((c) => c.method === "comment")).toBe(false);
    const cancelled = rig({ answers: { input: undefined } });
    await commentPlan(cancelled.d, PLAN_A);
    expect(cancelled.calls.some((c) => c.method === "comment")).toBe(false);
  });

  it("sending back carries the optional comment and Escape cancels it", async () => {
    const r = rig({ answers: { input: "fix the risks" } });
    await rejectPlan(r.d, PLAN_A);
    expect(r.calls.find((c) => c.method === "reject")?.args).toEqual({ planId: PLAN_A, comment: "fix the risks" });
    const blank = rig({ answers: { input: "" } });
    await rejectPlan(blank.d, PLAN_A);
    expect(blank.calls.find((c) => c.method === "reject")?.args).toEqual({ planId: PLAN_A });
    const cancelled = rig({ answers: { input: undefined } });
    await rejectPlan(cancelled.d, PLAN_A);
    expect(cancelled.calls.some((c) => c.method === "reject")).toBe(false);
  });

  it("archive and restore need no question; delete asks first and is permanent only after yes", async () => {
    const r = rig();
    await archivePlan(r.d, PLAN_A, false);
    await archivePlan(r.d, PLAN_A, true);
    expect(stored(r.calls)).toEqual(["archive", "restore"]);
    const del = rig();
    await deletePlan(del.d, PLAN_A);
    expect(del.asked[0]).toContain("This cannot be undone");
    expect(stored(del.calls)).toEqual(["purge"]);
    const no = rig({ answers: { confirm: false } });
    await deletePlan(no.d, PLAN_A);
    expect(stored(no.calls)).toEqual([]);
  });

  it("from the Command Palette a plan is picked among those that fit; none that fits says so", async () => {
    const r = rig();
    await rejectPlan(r.d, undefined);
    expect(r.calls.find((c) => c.method === "reject")?.args["planId"]).toBe(PLAN_A);
    const archivedOnly = rig();
    await archivePlan(archivedOnly.d, undefined, true);
    expect(archivedOnly.calls.find((c) => c.method === "restore")?.args["planId"]).toBe(PLAN_B);
    const none = rig({ noPlans: true });
    await rejectPlan(none.d, undefined);
    expect(none.said).toEqual(["info:No plan fits that."]);
    expect(stored(none.calls)).toEqual([]);
  });

  it("the implement prompt comes only for an approved plan and is made for this workspace", async () => {
    const no = rig();
    await copyImplementPrompt(no.d, PLAN_A);
    expect(no.calls.some((c) => c.method === "implement_prompt")).toBe(false);
    expect(no.said.at(-1)).toMatch(/^info:Approve the plan first/);
    const yes = rig({ approved: true });
    await copyImplementPrompt(yes.d, PLAN_A);
    expect(yes.calls.find((c) => c.method === "implement_prompt")?.args).toEqual({ planId: PLAN_A, identity: workspaceIdentityHash("ws1:abc") });
    expect(yes.said).toContain("copied:PROMPT");
  });

  it("nothing runs without an active workspace", async () => {
    const r = rig();
    await expect(archivePlan({ ...r.d, identity: () => undefined }, PLAN_A, false)).rejects.toThrow(/No workspace is active/);
  });
});

describe("plan mode sessions", () => {
  it("End asks first and names the handle the gateway lists now; an unknown handle is refused", async () => {
    const r = rig();
    await endSession(r.d, session().handle);
    expect(r.calls.find((c) => c.method === "plansession.end")?.args).toEqual({ handle: session().handle });
    await expect(endSession(r.d, "not-listed-1234")).rejects.toThrow(/no longer in Plan Mode/);
    await expect(endSession(r.d, "bad handle")).rejects.toThrow();
    const no = rig({ answers: { confirm: false } });
    await endSession(no.d, session().handle);
    expect(no.calls.some((c) => c.method === "plansession.end")).toBe(false);
  });
});

describe("the Markdown preview never makes markup", () => {
  it("shows raw HTML as text and a link as its text and address, never as something to open", () => {
    const { blocks } = parseMarkdown("# <b>Hi</b>\n\n[click](javascript:alert(1)) ![pic](x.png) <script>alert(1)</script>\n");
    const json = JSON.stringify(blocks);
    expect(blocks[0]).toMatchObject({ kind: "heading", level: 1 });
    expect(json).toContain("<b>Hi</b>");
    expect(json).toContain("click (javascript:alert(1))");
    expect(json).toContain("pic");
    expect(json).toContain("<script>alert(1)</script>");
    expect(blocks.every((b) => ["heading", "paragraph", "code", "list", "quote", "rule"].includes(b.kind))).toBe(true);
  });

  it("reads lists, fences, quotes and emphasis, and leaves unclosed markers as text", () => {
    const { blocks } = parseMarkdown("- one\n- **two**\n  continued\n\n1. a\n2. b\n\n```ts\nlet x = 1;\n```\n\n> quoted\n\n---\n\nplain *em* `code` **open");
    expect(blocks.map((b) => b.kind)).toEqual(["list", "list", "code", "quote", "rule", "paragraph"]);
    expect(blocks[0]).toMatchObject({ ordered: false });
    expect(blocks[1]).toMatchObject({ ordered: true });
    expect(blocks[2]).toMatchObject({ lang: "ts", text: "let x = 1;" });
    expect(parseInline("**open")).toEqual([{ kind: "text", text: "**open" }]);
    expect(parseInline("a `b` c")).toEqual([{ kind: "text", text: "a " }, { kind: "code", text: "b" }, { kind: "text", text: " c" }]);
  });

  it("keeps underscores inside names and takes a fence with more than a language", () => {
    expect(parseInline("see my_file_name.ts and a__b__c")).toEqual([{ kind: "text", text: "see my_file_name.ts and a__b__c" }]);
    expect(parseInline("_a my_name b_ c")).toEqual([{ kind: "em", children: [{ kind: "text", text: "a my_name b" }] }, { kind: "text", text: " c" }]);
    expect(parseMarkdown("```ts title=x\nconst a = 1;\n```\n# After C#\n## Closed ##").blocks).toEqual([
      { kind: "code", lang: "ts", text: "const a = 1;" },
      { kind: "heading", level: 1, inline: [{ kind: "text", text: "After C#" }] },
      { kind: "heading", level: 2, inline: [{ kind: "text", text: "Closed" }] },
    ]);
    expect(parseMarkdown("```inline``` text").blocks).toMatchObject([{ kind: "paragraph" }]);
  });

  it("reads hostile long lines in a time that grows with their length only", () => {
    const n = 200_000;
    const lines = [`# a${" ".repeat(n)}b`, `# a${"#".repeat(n)}b`, "[".repeat(n), `${"[".repeat(n)}](x`, "![".repeat(n / 2), "*a ".repeat(n / 3), "**a ".repeat(n / 4), " _a_b".repeat(n / 5), "_".repeat(n), `- ${" ".repeat(n)}a\u2028`];
    const start = performance.now();
    for (const line of lines) parseMarkdown(line);
    expect(performance.now() - start).toBeLessThan(3000);
  });
  it("cuts a very long source for the preview and says so", () => {
    const r = parseMarkdown(Array.from({ length: 3500 }, (_, i) => `line ${i}\n`).join("\n"));
    expect(r.cut).toBe(true);
    expect(parseMarkdown("short").cut).toBe(false);
  });
});
