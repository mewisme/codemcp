import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Approvals, parseRequest, type ApprovalDeps, type ApprovalRequest, type Decision } from "../src/ui/approvals.js";

const REQ = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({ approvalId: "apr-1", fingerprint: "f".repeat(64), expiresAtUnixMs: 10_000, tool: "run_command", category: "execute", principal: "access:alice@example.com", transport: "cloudflare-named", workspaceIdentity: "ws1:a", generation: 4, operationId: "op-1", summary: ["Command: ls"], sessionScope: "Allow this exact command for the session", subject: null, preview: null, ...over });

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
});

describe("approval size", () => {
  // The gateway's own test holds its limits to the same file, so neither side can refuse what the other one sends.
  const limits = JSON.parse(readFileSync(new URL("../../../crates/gateway/tests/fixtures/approval-limits.json", import.meta.url), "utf8")) as { lines: number; lineUnits: number };
  it("takes the largest prompt the gateway makes and nothing larger", () => {
    const full = "x".repeat(limits.lineUnits);
    const lines = Array.from({ length: limits.lines }, (_, i) => (i === 0 ? full : `line ${i}`));
    expect(parseRequest(REQ({ summary: lines })).summary).toEqual(lines);
    expect(() => parseRequest(REQ({ summary: [`${full}x`] }))).toThrow(/malformed/);
    expect(() => parseRequest(REQ({ summary: [...lines, "one more"] }))).toThrow(/malformed/);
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
    await expect(a.handle(REQ())).rejects.toMatchObject({ code: "DeadlineExceeded", message: expect.stringContaining("expired") });
    expect(st.shown).toHaveLength(0);
  });

  it("refuses requests for another generation, another workspace, or when this window holds nothing", async () => {
    for (const lease of [{ generation: 5, workspaceIdentity: "ws1:a" }, { generation: 4, workspaceIdentity: "ws1:b" }, undefined]) {
      const { a, st } = harness();
      st.lease = lease;
      await expect(a.handle(REQ())).rejects.toMatchObject({ code: "WorkspaceChanged" });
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
    await expect(late.a.handle(REQ())).rejects.toMatchObject({ code: "DeadlineExceeded", message: expect.stringContaining("expired") });
    const moved = harness();
    moved.st.decide = async () => { moved.st.lease = { generation: 5, workspaceIdentity: "ws1:a" }; return "allowOnce"; };
    await expect(moved.a.handle(REQ())).rejects.toMatchObject({ code: "WorkspaceChanged" });
  });

  it("says why a prompt that was taken down was not decided, whatever came of its surface", async () => {
    const cases = [
      // What the editor does when another window is activated: the lease goes, then every prompt is taken down.
      { lease: "gone", now: 1000, take: "all", error: { code: "WorkspaceChanged" }, result: "refused" },
      { lease: "held", now: 10_000, take: "none", error: { code: "DeadlineExceeded" }, result: "expired" },
      { lease: "held", now: 1000, take: "all", error: { code: "ApprovalDenied", message: expect.stringContaining("lost its workspace host") as string }, result: "refused" },
      { lease: "held", now: 1000, take: "one", error: { code: "Cancelled" }, result: "refused" },
    ];
    for (const surface of ["closes", "fails"]) {
      for (const c of cases) {
        const { a, st } = harness({
          prompt: async () => {
            // The surface is open now.
            if (c.lease === "gone") st.lease = undefined;
            st.now = c.now;
            if (c.take === "all") a.cancelAll();
            if (c.take === "one") a.withdraw("apr-1");
            if (surface === "fails") throw new Error("the details could not be read");
            return "deny";
          },
        });
        await expect(a.handle(REQ()), `${surface} ${c.result}`).rejects.toMatchObject(c.error);
        expect(a.history[0]?.result).toBe(c.result);
      }
    }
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
    await expect(p2).rejects.toMatchObject({ code: "DeadlineExceeded" });
    expect(st.shown.map((r) => r.approvalId)).toEqual(["apr-1"]);
  });

  it("rejects malformed requests", () => {
    for (const bad of [null, "x", {}, { ...REQ(), summary: "no" }, { ...REQ(), generation: -1 }, { ...REQ(), tool: "" }, { ...REQ(), summary: Array(30).fill("l") }, { ...REQ(), expiresAtUnixMs: "soon" }]) {
      expect(() => parseRequest(bad)).toThrow(expect.objectContaining({ code: "InvalidRequest" }));
    }
  });


  describe("the gateway's exact subject", () => {
    const sha = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
    const wireWith = (preview: unknown) => ({ approvalId: "apr-1", fingerprint: "f".repeat(64), expiresAtUnixMs: 10_000, tool: "run_command", category: "execute", principal: "p", transport: "t", workspaceIdentity: "ws1:a", generation: 1, operationId: "op", summary: ["Command: ls"], sessionScope: null, subject: null, preview });
    const good = (text: string, over: Record<string, unknown> = {}) => ({ kind: "command", complete: true, bytes: Buffer.byteLength(text, "utf8"), sha256: sha(text), text, cwd: "pkg", root: 1, ...over });

    it("is absent for tools with nothing executable and parsed when it matches its hash and size", () => {
      expect(parseRequest(wireWith(undefined)).preview).toBeNull();
      expect(parseRequest(wireWith(null)).preview).toBeNull();
      const p = parseRequest(wireWith(good("echo héllo"))).preview;
      expect(p).toMatchObject({ kind: "command", complete: true, text: "echo héllo", cwd: "pkg", root: 1 });
    });

    it("refuses a subject whose text does not match its hash or size, or that carries text while claiming to be incomplete", () => {
      const bad = [
        good("echo a", { sha256: sha("echo b") }), good("echo a", { bytes: 3 }), good("echo a", { text: undefined }),
        { kind: "command", complete: false, bytes: 9, sha256: sha("x"), text: "x" }, good("a", { kind: "other" }), good("a", { sha256: "zz" }), "text", [],
        good("a", { kind: "code", language: "py", runtime: "bun" }), good("a", { kind: "code" }),
      ];
      for (const b of bad) expect(() => parseRequest(wireWith(b)), JSON.stringify(b)).toThrow(expect.objectContaining({ code: "InvalidRequest" }));
    });

    it("accepts an announced-incomplete subject without text and a code cell whose runtime follows its language", () => {
      expect(parseRequest(wireWith({ kind: "file", complete: false, bytes: 999999, sha256: sha("x"), path: "a.txt" })).preview).toMatchObject({ complete: false });
      for (const [language, runtime] of [["py", "python"], ["js", "bun"], ["ts", "bun"]]) expect(parseRequest(wireWith(good("1", { kind: "code", language, runtime }))).preview).toMatchObject({ language, runtime });
    });
  });
});

describe("Approvals.withdraw", () => {
  it("takes down the prompt on screen and a queued one, answers neither, and knows nothing of other ids", async () => {
    const seen: { id: string; signal: AbortSignal }[] = [];
    const { a } = harness({ prompt: (r, signal) => { seen.push({ id: r.approvalId, signal }); return new Promise<Decision>((_, reject) => signal.addEventListener("abort", () => reject(new Error("closed")), { once: true })); } });
    const first = a.handle(REQ({ approvalId: "apr-a" }));
    const queued = a.handle(REQ({ approvalId: "apr-b" }));
    first.catch(() => undefined);
    queued.catch(() => undefined);
    for (let i = 0; i < 50 && seen.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
    expect(seen.map((s) => s.id)).toEqual(["apr-a"]);
    expect(a.withdraw("apr-nope")).toBe(false);
    expect(a.withdraw("apr-b")).toBe(true);
    expect(a.withdraw("apr-a")).toBe(true);
    await expect(first).rejects.toThrow();
    await expect(queued).rejects.toThrow(/cancelled/);
    expect(seen.map((s) => s.id), "the withdrawn queued request was never shown").toEqual(["apr-a"]);
    expect(seen[0]!.signal.aborted).toBe(true);
    expect(a.pending).toBe(0);
    expect(a.withdraw("apr-a")).toBe(false);
  });
});
