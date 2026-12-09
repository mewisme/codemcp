import { describe, expect, it } from "vitest";
import { Approvals, describe as describeReq, parseRequest, type ApprovalDeps, type ApprovalRequest, type Decision } from "../src/ui/approvals.js";

const REQ = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({ approvalId: "apr-1", fingerprint: "f".repeat(64), expiresAtUnixMs: 10_000, tool: "run_command", category: "execute", principal: "access:alice@example.com", transport: "cloudflare-named", workspaceIdentity: "ws1:a", generation: 4, operationId: "op-1", summary: ["Command: ls"], sessionScope: "Allow this exact command for the session", subject: null, ...over });

function harness(over: Partial<ApprovalDeps> = {}) {
  const st = { now: 1000, trusted: true, lease: { generation: 4, workspaceIdentity: "ws1:a" } as { generation: number; workspaceIdentity: string } | undefined, shown: [] as ApprovalRequest[], decide: (async () => "allowOnce") as (r: ApprovalRequest) => Promise<Decision>, logs: [] as string[] };
  const deps: ApprovalDeps = { now: () => st.now, trusted: async () => st.trusted, lease: () => st.lease, prompt: async (r) => { st.shown.push(r); return st.decide(r); }, log: (l) => st.logs.push(l), ...over };
  return { st, a: new Approvals(deps) };
}

describe("approval subject", () => {
  const wire = (subject: unknown) => ({ approvalId: "apr-1", fingerprint: "f".repeat(64), expiresAtUnixMs: 10_000, tool: "edit_apply", category: "write", principal: "p", transport: "t", workspaceIdentity: "ws1:a", generation: 1, operationId: "op", summary: ["Apply edit proposal prop-1"], sessionScope: null, subject });
  it("accepts only a proposal or plan with a plain id and ignores anything else", () => {
    expect(parseRequest(wire({ kind: "proposal", id: "prop-1" })).subject).toEqual({ kind: "proposal", id: "prop-1" });
    expect(parseRequest(wire({ kind: "plan", id: "plan-1" })).subject).toEqual({ kind: "plan", id: "plan-1" });
    for (const bad of [null, "x", { kind: "file", id: "a" }, { kind: "plan", id: "../x" }, { kind: "plan", id: "a".repeat(200) }, { kind: "plan" }]) expect(parseRequest(wire(bad)).subject, JSON.stringify(bad)).toBeNull();
  });
  it("puts what the host says about the subject into the prompt, bounded", () => {
    const where = { workspace: "w", remote: "local" };
    const d = describeReq(REQ({ subject: { kind: "proposal", id: "prop-1" } }), where, "STALE: a.ts changed\n" + "x".repeat(9000));
    expect(d.detail).toContain("STALE: a.ts changed");
    expect(d.detail.length).toBeLessThan(7000);
    expect(describeReq(REQ(), where).detail).not.toContain("STALE");
  });
});

describe("Approvals", () => {
  it("answers exactly the request that was asked (id and fingerprint echoed)", async () => {
    const { a, st } = harness();
    st.decide = async () => "allowSession";
    expect(await a.handle(REQ())).toEqual({ approvalId: "apr-1", fingerprint: "f".repeat(64), decision: "allowSession" });
    expect(st.shown).toHaveLength(1);
  });

  it("keeps a visible queue while waiting and a bounded history of every outcome (metadata only)", async () => {
    const { a, st } = harness();
    let release: () => void = () => undefined;
    st.decide = () => new Promise<Decision>((res) => { release = () => res("allowOnce"); });
    const p = a.handle(REQ());
    await new Promise((r) => setTimeout(r, 5));
    expect(a.pendingList()).toEqual([{ tool: "run_command", principal: "access:alice@example.com", sinceUnixMs: 1000 }]);
    release();
    await p;
    expect(a.pendingList()).toEqual([]);
    st.now = 10_000;
    await expect(a.handle(REQ({ approvalId: "apr-2" }))).rejects.toThrow();
    st.now = 1000;
    st.lease = undefined;
    await expect(a.handle(REQ({ approvalId: "apr-3" }))).rejects.toThrow();
    st.lease = { generation: 4, workspaceIdentity: "ws1:a" };
    st.decide = async () => "deny";
    await a.handle(REQ({ approvalId: "apr-4" }));
    expect(a.history.map((h) => h.result)).toEqual(["deny", "refused", "expired", "allowOnce"]);
    expect(JSON.stringify(a.history)).not.toContain("Command: ls");
    for (let i = 0; i < 60; i++) await a.handle(REQ({ approvalId: `apr-x${i}` }));
    expect(a.history).toHaveLength(50);
  });

  it("refuses expired requests without ever prompting", async () => {
    const { a, st } = harness();
    st.now = 10_000;
    await expect(a.handle(REQ())).rejects.toMatchObject({ code: "ApprovalDenied", message: expect.stringContaining("expired") });
    expect(st.shown).toHaveLength(0);
  });

  it("refuses requests for another generation, another workspace, or when this window holds nothing", async () => {
    for (const lease of [{ generation: 5, workspaceIdentity: "ws1:a" }, { generation: 4, workspaceIdentity: "ws1:b" }, undefined]) {
      const { a, st } = harness();
      st.lease = lease;
      await expect(a.handle(REQ())).rejects.toMatchObject({ code: "ApprovalDenied" });
      expect(st.shown).toHaveLength(0);
    }
  });

  it("an untrusted workspace is reported as such and never prompted", async () => {
    const { a, st } = harness();
    st.trusted = false;
    await expect(a.handle(REQ())).rejects.toMatchObject({ code: "UntrustedWorkspace" });
    expect(st.shown).toHaveLength(0);
  });

  it("discards an answer given after expiry or after the handoff happened under the open dialog", async () => {
    const late = harness();
    late.st.decide = async () => { late.st.now = 20_000; return "allowOnce"; };
    await expect(late.a.handle(REQ())).rejects.toMatchObject({ code: "ApprovalDenied", message: expect.stringContaining("expired") });
    const moved = harness();
    moved.st.decide = async () => { moved.st.lease = { generation: 5, workspaceIdentity: "ws1:a" }; return "allowOnce"; };
    await expect(moved.a.handle(REQ())).rejects.toMatchObject({ code: "ApprovalDenied" });
  });

  it("queues prompts one at a time in arrival order and counts what is pending", async () => {
    const { a, st } = harness();
    const open: (() => void)[] = [];
    let active = 0;
    let maxActive = 0;
    st.decide = (r) => new Promise<Decision>((res) => { active++; maxActive = Math.max(maxActive, active); open.push(() => { active--; res(r.approvalId === "apr-2" ? "deny" : "allowOnce"); }); });
    const changes: number[] = [];
    a.onDidChange(() => changes.push(a.pending));
    const p1 = a.handle(REQ({ approvalId: "apr-1" }));
    const p2 = a.handle(REQ({ approvalId: "apr-2" }));
    const p3 = a.handle(REQ({ approvalId: "apr-3" }));
    expect(a.pending).toBe(3);
    await new Promise((r) => setTimeout(r, 10));
    expect(st.shown.map((r) => r.approvalId)).toEqual(["apr-1"]);
    open.shift()!();
    await p1;
    await new Promise((r) => setTimeout(r, 10));
    expect(st.shown.map((r) => r.approvalId)).toEqual(["apr-1", "apr-2"]);
    open.shift()!();
    expect((await p2)["decision"]).toBe("deny");
    await new Promise((r) => setTimeout(r, 10));
    open.shift()!();
    await p3;
    expect(maxActive).toBe(1);
    expect(a.pending).toBe(0);
    expect(changes.at(-1)).toBe(0);
  });

  it("a request that expired while queued is refused when its turn comes", async () => {
    const { a, st } = harness();
    let release!: () => void;
    st.decide = (r) => (r.approvalId === "apr-1" ? new Promise<Decision>((res) => (release = () => res("allowOnce"))) : Promise.resolve("allowOnce"));
    const p1 = a.handle(REQ({ approvalId: "apr-1", expiresAtUnixMs: 50_000 }));
    const p2 = a.handle(REQ({ approvalId: "apr-2", expiresAtUnixMs: 2000 }));
    await new Promise((r) => setTimeout(r, 10));
    st.now = 3000;
    release();
    await p1;
    await expect(p2).rejects.toMatchObject({ code: "ApprovalDenied" });
    expect(st.shown.map((r) => r.approvalId)).toEqual(["apr-1"]);
  });

  it("rejects malformed requests", () => {
    for (const bad of [null, "x", {}, { ...REQ(), summary: "no" }, { ...REQ(), generation: -1 }, { ...REQ(), tool: "" }, { ...REQ(), summary: Array(30).fill("l") }, { ...REQ(), expiresAtUnixMs: "soon" }]) {
      expect(() => parseRequest(bad)).toThrow(expect.objectContaining({ code: "InvalidRequest" }));
    }
  });

  it("the prompt shows who asks, where, what and a request id", () => {
    const d = describeReq(REQ({ summary: ["Command: rm -rf build", "Directory: (workspace root)"] }), { workspace: "my-app", remote: "WSL: Debian" });
    expect(d.title).toContain("run a command");
    for (const needle of ["run_command (execute)", "access:alice@example.com via cloudflare-named", "my-app — WSL: Debian", "Command: rm -rf build", "Request ID: ffffffffffff"]) expect(d.detail).toContain(needle);
  });
});
