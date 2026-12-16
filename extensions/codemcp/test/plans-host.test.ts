// Work-plan tools and resources over a fake PlanHandle: what the host adds around the store (actor injection, error
// mapping, exact-byte paging, exact resource bytes, the UI bridge actor). The store's own rules are tested in Rust.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { callPlan, workspaceIdentityHash, type PlanHandle } from "../src/workspace/plans.js";
import { loadNative } from "../src/workspace/native.js";

interface Call { method: string; args: Record<string, unknown>; principal: string }

/** In-memory stand-in: records every call and answers from `reply`, or throws the native `{code,message}` error. */
function fakeHandle(reply: (c: Call) => unknown): PlanHandle & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    call(method, argsJson, principal) {
      const c = { method, args: JSON.parse(argsJson) as Record<string, unknown>, principal };
      calls.push(c);
      const r = reply(c);
      if (r instanceof Error) throw r;
      return JSON.stringify(r);
    },
    close() {},
  };
}
const nativeError = (code: string, message: string): Error => new Error(JSON.stringify({ code, message }));

const ctxOf = (h: PlanHandle | undefined): ToolCtx => ({ plans: () => h }) as unknown as ToolCtx;
const env = (tool: string, caller = "alice"): ExecutionEnvelope => ({ requestId: "r", operationId: "o", callerId: caller, windowInstanceId: "w", workspaceIdentity: "ws1:AAA", activationGeneration: 1, tool, category: CATALOG[tool]?.category ?? "read", args: {}, deadlineUnixMs: Date.now() + 60_000 });
const run = (tool: string, args: Record<string, unknown>, h: PlanHandle | undefined, caller = "alice") => CATALOG[tool]!.run(args, ctxOf(h), env(tool, caller));
const textOf = (r: Awaited<ReturnType<typeof run>>): string => String(r.content[0]!["text"]);

const summary = { planId: "plan-0123456789ab", title: "Ship it", status: "draft", archived: false, revision: 1, ledgerVersion: 1 };
const sha = (s: string): string => `sha256:${createHash("sha256").update(s, "utf8").digest("hex")}`;

describe("plan tool catalogue", () => {
  it("lists the tools of the contract with their categories", () => {
    const want: Record<string, string> = {
      plan_list: "read", plan_read: "read", plan_history: "read", plan_status: "read", plan_lint: "read", plan_implement_prompt: "read",
      plan_create: "write", plan_update: "write", plan_patch: "write", plan_ledger_update: "write", plan_comment: "write", plan_withdraw: "write", plan_progress: "write", plan_complete: "write", plan_archive: "write", plan_restore: "write", plan_delete: "write",
      plan_submit: "control",
    };
    for (const [name, category] of Object.entries(want)) expect(CATALOG[name], name).toMatchObject({ category, pathClass: "pure" });
    expect(CATALOG["plan_mode_enter"]).toBeUndefined();
  });

  it("always acts as the assistant, whatever the model sends, and passes the caller as principal", async () => {
    const h = fakeHandle(() => ({ plan: summary, revision: 2 }));
    await run("plan_update", { planId: summary.planId, expectedRevision: 1, body: "x", _actor: "user", principal: "root", extra: 1 }, h, "carol");
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toEqual({ method: "update", args: { planId: summary.planId, expectedRevision: 1, body: "x", _actor: "assistant" }, principal: "carol" });
    // User-only methods are not reachable by name through any tool.
    for (const t of Object.keys(CATALOG).filter((n) => n.startsWith("plan_"))) expect(t).not.toMatch(/approve|reject|purge|lock|user_edit/);
  });

  it("passes the gateway-injected sessionHandle to the store on plan_submit only", async () => {
    const h = fakeHandle(() => ({ planId: summary.planId, revision: 1, nextStep: "" }));
    await run("plan_submit", { planId: summary.planId, expectedRevision: 1, expectedLedgerVersion: 1, sessionHandle: "0123456789abcdef", junk: 1 }, h);
    expect(h.calls[0]).toEqual({ method: "submit", args: { planId: summary.planId, expectedRevision: 1, expectedLedgerVersion: 1, sessionHandle: "0123456789abcdef", _actor: "assistant" }, principal: "alice" });
    const h2 = fakeHandle(() => ({ plan: summary, revision: 2 }));
    await run("plan_update", { planId: summary.planId, expectedRevision: 1, body: "x", sessionHandle: "0123456789abcdef" }, h2);
    expect(h2.calls[0]!.args).not.toHaveProperty("sessionHandle");
  });

  it("answers with one short summary line and the store's structured result", async () => {
    const h = fakeHandle(() => ({ plan: summary, revision: 1 }));
    const r = await run("plan_create", { title: "Ship it", body: "# Plan" }, h);
    expect(textOf(r)).toBe(`Created ${summary.planId} "Ship it" [draft, r1/l1].`);
    expect(r.structuredContent).toMatchObject({ revision: 1 });
    const s = await run("plan_status", { planId: summary.planId }, fakeHandle(() => ({ line: "Locked: 1 | Open: 0 (blocking: 0) | Next: submit for review" })));
    expect(textOf(s)).toBe("Locked: 1 | Open: 0 (blocking: 0) | Next: submit for review");
  });

  it("resolves a comment through plan_comment and pins the workspace label into the implement prompt", async () => {
    const h = fakeHandle(() => ({ ok: true, prompt: "do it" }));
    await run("plan_comment", { planId: "p", resolveCommentId: "c1", text: "ignored" }, h);
    expect(h.calls[0]).toMatchObject({ method: "resolve_comment", args: { planId: "p", commentId: "c1", _actor: "assistant" } });
    expect(h.calls[0]!.args).not.toHaveProperty("text");
    await run("plan_implement_prompt", { planId: "p", identity: "forged" }, h);
    expect(h.calls[1]).toMatchObject({ method: "implement_prompt", args: { planId: "p", identity: workspaceIdentityHash("ws1:AAA") } });
    expect(workspaceIdentityHash("ws1:AAA")).toMatch(/^[0-9a-f]{12}$/);
  });

  it("maps native errors to protocol errors and hides anything else", async () => {
    await expect(run("plan_read", { planId: "plan-x" }, fakeHandle(() => nativeError("InvalidRequest", "unknown plan")))).rejects.toMatchObject({ code: "InvalidRequest", message: "unknown plan" });
    await expect(run("plan_update", { planId: "p" }, fakeHandle(() => nativeError("Conflict", "stale: head is revision 3")))).rejects.toMatchObject({ code: "Conflict", message: "stale: head is revision 3" });
    await expect(run("plan_list", {}, fakeHandle(() => new Error("/secret/path.sqlite: disk I/O error")))).rejects.toMatchObject({ code: "Internal", message: "plan operation failed" });
    await expect(run("plan_list", {}, undefined)).rejects.toMatchObject({ code: "UnsupportedCapability" });
  });

  it("pages plan_read bodies by exact bytes without cutting a character and reports the content hash", async () => {
    const body = "é€𝄞 line\n".repeat(50);
    const h = fakeHandle(() => ({ plan: summary, revision: 1, body, bodyHash: sha(body), bodyBytes: Buffer.byteLength(body), ledgerVersion: 1, ledger: {}, ledgerHash: "sha256:l" }));
    let offset = 0;
    let joined = "";
    for (let i = 0; i < 200; i++) {
      const r = await run("plan_read", { planId: summary.planId, maxBytes: 37, offset }, h);
      const s = r.structuredContent;
      expect(s["contentSha256"]).toBe(sha(body));
      expect(s["workspaceIdentityHash"]).toBe(workspaceIdentityHash("ws1:AAA"));
      expect(s["offset"]).toBe(offset);
      joined += s["body"] as string;
      if (s["nextOffset"] === null) break;
      expect(s["complete"]).toBe(false);
      offset = s["nextOffset"] as number;
    }
    expect(joined).toBe(body);
    expect(Buffer.from(joined).equals(Buffer.from(body))).toBe(true);
    const whole = await run("plan_read", { planId: summary.planId }, h);
    expect(whole.structuredContent).toMatchObject({ complete: true, nextOffset: null, body });
    expect(textOf(whole)).toBe(body);
    await expect(run("plan_read", { planId: summary.planId, offset: -1 }, h)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(run("plan_read", { planId: summary.planId, offset: 1e6 }, h)).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("plan resources", () => {
  const body = "# Plan\r\n\n  trailing spaces  \n\tTab é€𝄞\n";
  const h = fakeHandle((c) => {
    if (c.method === "list") return { plans: [summary] };
    if (c.args["planId"] !== summary.planId) return nativeError("InvalidRequest", "unknown plan");
    if (c.method === "comments") return { comments: [] };
    if (c.method === "read") return { plan: summary, revision: c.args["revision"] === 2 ? 2 : 1, body, bodyHash: sha(body), ledgerVersion: 3, ledgerHash: "sha256:l", ledger: { goal: { text: "g", successCriteria: [] } } };
    return {};
  });
  const read = (uri: string, extra: Record<string, unknown> = {}) => run("resource_read", { uri, ...extra }, h);

  it("returns the exact stored bytes with no header for latest, approved and revision", async () => {
    for (const [uri, rev] of [[`codemcp://plans/${summary.planId}`, "latest"], [`codemcp://plans/${summary.planId}/approved`, "approved"], [`codemcp://plans/${summary.planId}/revisions/2`, 2]] as const) {
      h.calls.length = 0;
      const r = await read(uri);
      expect(textOf(r), uri).toBe(body);
      expect(r.structuredContent).toMatchObject({ mimeType: "text/markdown", checksum: sha(body), complete: true });
      expect(h.calls[0]).toMatchObject({ method: "read", args: { planId: summary.planId, revision: rev, _actor: "assistant" }, principal: "alice" });
    }
  });

  it("serves the list, comments and ledger as JSON", async () => {
    expect(JSON.parse(textOf(await read("codemcp://plans")))).toEqual({ plans: [summary] });
    expect(JSON.parse(textOf(await read(`codemcp://plans/${summary.planId}/comments`)))).toEqual({ comments: [] });
    expect(JSON.parse(textOf(await read(`codemcp://plans/${summary.planId}/ledger`)))).toMatchObject({ planId: summary.planId, ledgerVersion: 3, ledger: { goal: { text: "g" } } });
  });

  it("pages a body and refuses a page of a changed one", async () => {
    const first = await read(`codemcp://plans/${summary.planId}`, { maxBytes: 12 });
    const next = first.structuredContent["nextOffset"] as number;
    expect(next).toBeGreaterThan(0);
    await expect(read(`codemcp://plans/${summary.planId}`, { offset: next, expectedChecksum: "sha256:other" })).rejects.toMatchObject({ code: "Conflict" });
  });

  it("answers an unknown id and a foreign id the same way, and refuses a malformed revision", async () => {
    const failure = async (uri: string): Promise<ProtocolError> => {
      try {
        await read(uri);
      } catch (e) {
        if (e instanceof ProtocolError) return e;
      }
      throw new Error("expected a protocol error");
    };
    const a = await failure("codemcp://plans/plan-ffffffffffff");
    const b = await failure("codemcp://plans/plan-ffffffffffff/revisions/1");
    expect(a).toMatchObject({ code: "InvalidRequest", message: "unknown plan" });
    expect(b).toMatchObject({ code: a.code, message: a.message });
    await expect(read(`codemcp://plans/${summary.planId}/revisions/0`)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(read(`codemcp://plans/${summary.planId}/revisions/latest`)).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});

describe("callPlan", () => {
  it("overwrites a smuggled _actor and parses the reply", () => {
    const h = fakeHandle(() => ({ ok: 1 }));
    expect(callPlan(h, "list", { _actor: "user" }, "ui", "assistant")).toEqual({ ok: 1 });
    expect(h.calls[0]!.args["_actor"]).toBe("assistant");
    callPlan(h, "approve", { _actor: "assistant" }, "editor-user", "user");
    expect(h.calls[1]!.args["_actor"]).toBe("user");
  });
});

describe("real native PlanStore", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const req = createRequire(import.meta.url);
  const dir = mkdtempSync(join(tmpdir(), "cm-plans-"));
  const api = (() => {
    try {
      return loadNative(resolve(here, ".."), join(dir, "stage"), { componentVersion: (req(join(resolve(here, ".."), "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => req(f) as unknown, platform: process.platform, arch: process.arch }).api;
    } catch {
      return undefined;
    }
  })();
  const Store = api?.PlanStore;

  it.skipIf(Store === undefined)("keeps the actor boundary and exact bytes end to end", async () => {
    const store = new Store!(join(dir, "p.sqlite"), "ws1:AAA");
    try {
      const c = ctxOf(store);
      const body = "# Plan é€𝄞\r\n  keep  \n";
      const created = await CATALOG["plan_create"]!.run({ title: "T", body }, c, env("plan_create"));
      const id = (created.structuredContent["plan"] as { planId: string }).planId;
      const r = await CATALOG["resource_read"]!.run({ uri: `codemcp://plans/${id}/revisions/1` }, c, env("resource_read"));
      expect(textOf(r)).toBe(body);
      expect(() => callPlan(store, "approve", { planId: id }, "alice", "assistant")).toThrow(ProtocolError);
      await expect(CATALOG["resource_read"]!.run({ uri: "codemcp://plans/plan-000000000000" }, c, env("resource_read"))).rejects.toMatchObject({ code: "InvalidRequest" });
    } finally {
      store.close();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows keeps the loaded .node file locked; the temp directory is left for the OS to clean.
      }
    }
  });
});
