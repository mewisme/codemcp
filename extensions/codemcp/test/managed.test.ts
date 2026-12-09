import { describe, expect, it } from "vitest";
import {
  AGENT_ID, MANAGED_STATES, STATE_INFO, approvalInfo, cancelOutcome, canCancel, firstProblem, isTerminal, parseManagedAgent, parseManagedAgentPage, parseManagedCancel, parseManagedCheck, parseManagedStatus,
} from "../src/ui/managed.js";
import { AGENT, CONFIG, OFF, READY_ITEMS, RESULT, STATUS, agent } from "./support/managed.js";

describe("parsing the managed status", () => {
  it("reads a good status and keeps the readiness items", () => {
    const s = parseManagedStatus(STATUS)!;
    expect(s).toMatchObject({ enabled: true, ready: true, lastCheckedMs: 9_940_000, agents: { running: 1, queued: 0, total: 3 }, config: { adapter: "integrated", maxAgents: 2, connectorName: "CodeMCP", connectorAppId: "", userDataDir: "" } });
    expect(s.readiness.map((r) => r.id)).toEqual(["enabled", "storage", "browser", "signedIn", "connector"]);
  });
  it.each([
    ["not an object", 7], ["null", null], ["an array", []],
    ["enabled as a string", { ...STATUS, enabled: "yes" }],
    ["unknown adapter", { ...STATUS, config: { ...CONFIG, adapter: "firefox" } }],
    ["maxAgents beyond the ceiling", { ...STATUS, config: { ...CONFIG, maxAgents: 9 } }],
    ["maxAgents zero", { ...STATUS, config: { ...CONFIG, maxAgents: 0 } }],
    ["a readiness id nobody defined", { ...STATUS, readiness: [{ id: "root", ok: true, detail: "" }] }],
    ["a repeated readiness id", { ...STATUS, readiness: [READY_ITEMS[0], READY_ITEMS[0]] }],
    ["ok as a number", { ...STATUS, readiness: [{ id: "browser", ok: 1, detail: "" }] }],
    ["negative counts", { ...STATUS, agents: { running: -1, queued: 0, total: 0 } }],
    ["fractional counts", { ...STATUS, agents: { running: 0.5, queued: 0, total: 0 } }],
    ["a missing agents block", { ...STATUS, agents: undefined }],
    ["an oversized detail", { ...STATUS, readiness: [{ id: "browser", ok: false, detail: "x".repeat(1001) }] }],
    ["a non-finite check time", { ...STATUS, lastCheckedMs: "soon" }],
  ])("rejects %s", (_n, raw) => {
    expect(parseManagedStatus(raw)).toBeUndefined();
  });
  it("accepts a null check time (never checked) and the storage notes", () => {
    expect(parseManagedStatus(OFF)).toMatchObject({ enabled: false, lastCheckedMs: null });
    expect(parseManagedStatus({ ...STATUS, storageError: "disk full", storageReset: "moved aside" })).toMatchObject({ storageError: "disk full", storageReset: "moved aside" });
    expect(parseManagedStatus({ ...STATUS, storageError: 5 })).toBeUndefined();
  });
  it("reads the check answer strictly", () => {
    expect(parseManagedCheck({ ready: false, readiness: [{ id: "signedIn", ok: false, detail: "login screen" }], diagnostics: { anything: 1 }, lastCheckedMs: 5 })).toMatchObject({ ready: false, lastCheckedMs: 5 });
    expect(parseManagedCheck({ ready: "no", readiness: [] })).toBeUndefined();
  });
});

describe("parsing managed agents", () => {
  it("reads the owner view, including the untrusted reply and the canonical result as separate fields", () => {
    const a = parseManagedAgent(agent({ state: "completed", result: RESULT }))!;
    expect(a).toMatchObject({ id: "magent-0001", state: "completed", scopes: ["read", "execute"], progress: { hasCheckpoint: true, reasoning: ["Reading package.json", "Listing scripts"] }, claimedVia: { via: "openai-tunnel" }, journal: { facts: 2 } });
    expect(a.result).toMatchObject({ status: "completed", provenance: "child-attested", resultMarkdown: "# Report\n- one\n- two" });
    expect(a.lastVisibleReply?.text).toContain("<b>");
    expect(a.result?.resultMarkdown).not.toContain("<b>");
  });
  it("tolerates a minimal row (no reply, no journal, no events)", () => {
    const a = parseManagedAgent({ ...AGENT, lastVisibleReply: undefined, journal: undefined, events: undefined, claimedVia: null, progress: undefined, scopes: undefined })!;
    expect(a).toMatchObject({ lastVisibleReply: null, claimedVia: null, events: [], scopes: [], journal: { facts: 0, recent: [] }, progress: { hasCheckpoint: false, reasoning: [] } });
  });
  it.each([
    ["an id that is not a managed id", { id: "agent-1" }],
    ["an id with a path in it", { id: "magent-../x" }],
    ["an oversized id", { id: `magent-${"a".repeat(80)}` }],
    ["an unknown state (never guessed into a known one)", { state: "needs_user_action" }],
    ["a state in the wrong case", { state: "Working" }],
    ["a scope that is not a word", { scopes: ["read", "<script>"] }],
    ["too many reasoning lines", { progress: { hasCheckpoint: true, reasoning: Array.from({ length: 21 }, () => "x") } }],
    ["a result with a hostile status", { result: { ...RESULT, status: "completed<img>" } }],
    ["a result with a non-numeric turn", { result: { ...RESULT, turn: "1" } }],
    ["a visible reply that is not an object", { lastVisibleReply: "hi" }],
    ["a negative attempt", { attempt: -1 }],
    ["a parent id with spaces", { parentId: "magent 1" }],
  ])("drops a row with %s", (_n, over) => {
    expect(parseManagedAgent(agent(over))).toBeUndefined();
  });
  it("reads every state the gateway has and nothing else", () => {
    for (const s of MANAGED_STATES) expect(parseManagedAgent(agent({ state: s }))?.state).toBe(s);
    expect(MANAGED_STATES).toHaveLength(14);
    expect(Object.keys(STATE_INFO).sort()).toEqual([...MANAGED_STATES].sort());
  });
  it("counts and drops unreadable rows in a page instead of showing them half-read", () => {
    const page = parseManagedAgentPage({ agents: [AGENT, { id: "x" }, agent({ id: "magent-0002", state: "bogus" })], total: 9, offset: 0 })!;
    expect(page.agents.map((a) => a.id)).toEqual(["magent-0001"]);
    expect(page).toMatchObject({ total: 9, dropped: 2 });
    expect(parseManagedAgentPage({ agents: "no", total: 1 })).toBeUndefined();
    expect(parseManagedAgentPage({ agents: [], total: -1 })).toBeUndefined();
    expect(parseManagedAgentPage({ agents: Array.from({ length: 501 }, () => AGENT), total: 501 })).toBeUndefined();
  });
  it("reads the cancel answer strictly", () => {
    expect(parseManagedCancel({ agentId: "magent-0001", state: "fencing", confirmed: false })).toEqual({ agentId: "magent-0001", state: "fencing", confirmed: false });
    expect(parseManagedCancel({ agentId: "magent-0001", state: "stopped", confirmed: true })).toBeUndefined();
    expect(parseManagedCancel({ agentId: "agent-9", state: "cancelled", confirmed: true })).toBeUndefined();
    expect(parseManagedCancel({ agentId: "magent-0001", state: "cancelled", confirmed: "yes" })).toBeUndefined();
  });
  it("shapes the id exactly as the Control Center carries it", () => {
    expect(AGENT_ID.test("magent-0001")).toBe(true);
    expect(AGENT_ID.test("magent-")).toBe(false);
    expect(AGENT_ID.test("magent-a b")).toBe(false);
  });
});

describe("the words", () => {
  it("names the first failing readiness item, in the order the checklist shows them", () => {
    const s = (items: unknown[], over: Record<string, unknown> = {}) => parseManagedStatus({ ...STATUS, readiness: items, ...over })!;
    expect(firstProblem(s(READY_ITEMS))).toBeUndefined();
    expect(firstProblem(s(READY_ITEMS.map((r) => (r.id === "signedIn" ? { ...r, ok: false } : r))))).toBe("you are not signed in to ChatGPT");
    expect(firstProblem(s(READY_ITEMS.map((r) => (r.id === "connector" ? { ...r, ok: false } : r))))).toBe("connector “CodeMCP” is not verified");
    expect(firstProblem(s(READY_ITEMS.map((r) => (r.id === "browser" || r.id === "connector" ? { ...r, ok: false } : r))))).toBe("the Integrated Browser is not available");
    expect(firstProblem(s(READY_ITEMS.map((r) => (r.id === "browser" ? { ...r, ok: false } : r)), { config: { ...CONFIG, adapter: "installed" } }))).toBe("the Chrome profile browser is not available");
    expect(firstProblem(s(READY_ITEMS.filter((r) => r.id !== "storage")))).toBe("managed agent storage has a problem"); // an item the gateway did not report is not a pass
  });
  it("never uses the word needs-you for a managed agent, and gives every state a meaning", () => {
    for (const s of MANAGED_STATES) {
      expect(STATE_INFO[s].label.toLowerCase()).not.toContain("needs");
      expect(STATE_INFO[s].meaning.length).toBeGreaterThan(10);
    }
    expect(STATE_INFO.fencing.label).toMatch(/Recovering/);
    expect(STATE_INFO.backoff.label).toMatch(/Recovering/);
  });
  it("offers cancel for exactly the states that are not over", () => {
    expect(MANAGED_STATES.filter(canCancel)).toEqual(["queued", "starting", "working", "completion_pending", "idle", "fencing", "backoff"]);
    expect(MANAGED_STATES.filter(isTerminal)).toEqual(["completed", "partial", "blocked", "cancelled", "failed", "interrupted", "unknown"]);
  });
  it("says stopped only for a confirmed cancelled state", () => {
    expect(cancelOutcome({ agentId: "magent-1", state: "cancelled", confirmed: true })).toMatchObject({ confirmed: true });
    for (const state of MANAGED_STATES.filter((s) => s !== "cancelled")) {
      const out = cancelOutcome({ agentId: "magent-1", state, confirmed: false });
      expect(out.confirmed, state).toBe(false);
      expect(out.text.toLowerCase(), state).not.toMatch(/\bcancelled:|stopped/);
    }
    // a gateway that says cancelled but not confirmed is not believed
    expect(cancelOutcome({ agentId: "magent-1", state: "cancelled", confirmed: false }).confirmed).toBe(false);
    expect(cancelOutcome({ agentId: "magent-1", state: "fencing", confirmed: false }).text).toMatch(/not confirmed/);
    expect(cancelOutcome({ agentId: "magent-1", state: "unknown", confirmed: false }).text).toMatch(/unknown/);
  });
  it("describes an asking child by what the gateway knows of it", () => {
    expect(approvalInfo(parseManagedAgent(agent({ summary: "line one\n\nline two" })))).toEqual({ summary: "line one line two", claimedVia: "OpenAI tunnel", scopes: ["read", "execute"] });
    expect(approvalInfo(undefined)).toBeUndefined();
  });
});
