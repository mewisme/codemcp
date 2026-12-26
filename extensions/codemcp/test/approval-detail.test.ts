import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelOf, offered, pageCtx, said, shellOf } from "./support/decision.js";
import { createHash } from "node:crypto";
import { ProtocolError } from "@codemcp/protocol";
import {
  DecisionGate, MAX_SUBJECT_BYTES, createApprovalPrompt, detailHtml, detailModel, detailView, validateSubject,
  type ApprovalUi, type DetailModel, type PromptDeps,
} from "../src/ui/approval-detail.js";
import { SnapshotRegistry, type PreviewTarget } from "../src/ui/approval-preview.js";
import { Approvals, parseRequest, type ApprovalRequest, type Decision, type PreviewSource } from "../src/ui/approvals.js";

const NOW = 1_000_000;
const REQ = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  approvalId: "apr-1", fingerprint: "f".repeat(64), expiresAtUnixMs: NOW + 60_000, tool: "run_command", category: "execute", principal: "access:alice@example.com",
  transport: "cloudflare-named", workspaceIdentity: "ws1:a", generation: 4, operationId: "op-1", summary: ["Command: ls"], sessionScope: "Allow this exact command for the session", subject: null, preview: null, ...over,
});
const sha = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const SRC = (text: string, over: Partial<PreviewSource> = {}): PreviewSource => ({ kind: "command", complete: true, bytes: Buffer.byteLength(text, "utf8"), sha256: sha(text), text, cwd: "pkg", root: 0, ...over });
const CMD = (text = "ls -la", over: Partial<ApprovalRequest> = {}): ApprovalRequest => REQ({ preview: SRC(text), ...over });
const EDIT = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => REQ({ tool: "edit_apply", category: "write", summary: ["Apply edit proposal prop-1"], sessionScope: null, subject: { kind: "proposal", id: "prop-1" }, ...over });
const GOOD = { kind: "proposal", id: "prop-1", text: "--- a.ts\n+++ a.ts\n-old\n+new", stale: false };

interface FakePanel { token: object; model: DetailModel; closed: boolean; opened: PreviewTarget[]; post(raw: unknown, from?: object): void; close(): void }

function fake(over: Partial<PromptDeps> = {}) {
  const st = {
    panels: [] as FakePanel[], notes: [] as string[], logs: [] as string[], fetches: 0, previewAsks: [] as unknown[],
    fetch: (async () => GOOD) as () => Promise<unknown>, host: (async () => ({ shell: { family: "posix", name: "sh" } })) as (p: unknown) => Promise<unknown>,
    current: true, test: undefined as Decision | undefined, failOpen: false,
  };
  const previews = new SnapshotRegistry();
  const ui: ApprovalUi = {
    openDetail: (model, onMessage, signal) => {
      if (st.failOpen) throw new Error("webview unavailable");
      let end!: () => void;
      const closed = new Promise<void>((r) => { end = r; });
      const panel: FakePanel = { token: {}, model, closed: false, opened: [], post: (raw, from) => onMessage(from ?? panel.token, raw), close: () => { panel.closed = true; end(); } };
      signal.addEventListener("abort", panel.close, { once: true });
      st.panels.push(panel);
      return { panel: panel.token, closed, openPreview: async (t) => { panel.opened.push(t); } };
    },
    notify: (t) => st.notes.push(t),
  };
  const deps: PromptDeps = {
    now: () => Date.now(), ui, previews, fetchSubject: async () => { st.fetches++; return st.fetch(); }, inspectPreview: async (p) => { st.previewAsks.push(p); return st.host(p); },
    current: () => st.current, where: () => ({ workspace: "proj", remote: "local" }), testDecision: () => st.test, log: (l) => st.logs.push(l), ...over,
  };
  return { st, previews, prompt: createApprovalPrompt(deps) };
}
const signal = (): AbortSignal => new AbortController().signal;
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const decide = (choice: string): unknown => ({ type: "decide", choice });
const openPanel = async (req: ApprovalRequest, over: Partial<PromptDeps> = {}) => {
  const a = fake(over);
  const p = a.prompt(req, signal());
  await flush();
  const panel = a.st.panels[0];
  if (!panel) throw new Error("no panel");
  return { a, p, panel };
};

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe("every request opens the page directly", () => {
  it.each([
    ["a short command", CMD()],
    ["a request with no executable subject", REQ({ tool: "browser_click", category: "network", summary: ["Click"], preview: null })],
    ["long arguments", CMD("x".repeat(500), { summary: ["Command:", "x".repeat(500)] })],
    ["a stored proposal", EDIT()],
    ["a managed child", CMD("ls", { principal: "child:magent-0001", managed: { agentId: "magent-0001", attempt: 1 } })],
  ])("%s: one page, no notification", async (_n, req) => {
    const { a, p, panel } = await openPanel(req);
    expect(a.st.panels).toHaveLength(1);
    expect(a.st.notes).toEqual([]);
    panel.post(decide("deny"));
    expect(await p).toBe("deny");
  });

  it("the non-production test hook answers without any surface", async () => {
    const a = fake();
    a.st.test = "allowOnce";
    expect(await a.prompt(EDIT(), signal())).toBe("allowOnce");
    expect(a.st.panels.length + a.st.fetches).toBe(0);
  });

  it("a stale generation or an already expired request shows nothing", async () => {
    const a = fake();
    a.st.current = false;
    expect(await a.prompt(CMD(), signal())).toBe("deny");
    expect(await a.prompt(EDIT(), signal())).toBe("deny");
    a.st.current = true;
    expect(await a.prompt(CMD("ls", { expiresAtUnixMs: NOW }), signal())).toBe("deny");
    expect(a.st.panels).toHaveLength(0);
    expect(a.st.fetches).toBe(0);
    expect(a.st.notes).toHaveLength(0);
  });

  it("a page that cannot be opened denies (never allows) and says so", async () => {
    const a = fake();
    a.st.failOpen = true;
    expect(await a.prompt(CMD(), signal())).toBe("deny");
    expect(a.st.notes).toHaveLength(1);
    expect(a.st.notes[0]).toContain("could not be opened");
    expect(a.previews.size).toBe(0);
  });

  it("expiry while the page is open closes it and denies", async () => {
    const a = fake();
    const p = a.prompt(CMD("ls", { expiresAtUnixMs: NOW + 5_000 }), signal());
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await p).toBe("deny");
    expect(a.st.panels[0]?.closed).toBe(true);
  });
});

describe("fail closed when the subject cannot be shown completely", () => {
  const denied = async (a: ReturnType<typeof fake>, req = EDIT()): Promise<void> => {
    expect(await a.prompt(req, signal())).toBe("deny");
    expect(a.st.panels).toHaveLength(0);
    expect(a.st.notes).toHaveLength(1);
    expect(a.st.notes[0]).toContain(req.tool);
  };

  it("fetch failure denies and tells the user", async () => {
    const a = fake();
    a.st.fetch = async () => { throw new Error("host unreachable"); };
    await denied(a);
  });

  it("what the host said about a failure never reaches the log or the notice with a path, and the command text is in neither", async () => {
    const a = fake();
    a.st.fetch = async () => { throw new Error("ENOENT: open 'C:\\Users\\someone\\secret-project\\token.txt' (hunter2-in-a-command)"); };
    await denied(a, EDIT({ summary: ["Apply edit proposal prop-1", "Command: curl -H 'Authorization: hunter2-in-a-command'"] }));
    const all = JSON.stringify([a.st.logs, a.st.notes]);
    expect(all).not.toContain("someone");
    expect(all).not.toContain("secret-project");
    expect(all).toContain("<path>");
    expect(all).not.toContain("Authorization");
  });

  it("a request for a subject tool that names no subject denies", async () => {
    const a = fake();
    await denied(a, EDIT({ subject: null }));
    expect(a.st.fetches).toBe(0);
  });

  it("an oversized subject denies and says why", async () => {
    const a = fake();
    a.st.fetch = async () => ({ ...GOOD, text: "x".repeat(MAX_SUBJECT_BYTES + 1) });
    await denied(a);
    expect(a.st.notes[0]).toMatch(/KiB/);
  });

  it("exactly the cap is shown", async () => {
    const a = fake();
    a.st.fetch = async () => ({ ...GOOD, text: "x".repeat(MAX_SUBJECT_BYTES) });
    const p = a.prompt(EDIT(), signal());
    await flush();
    a.st.panels[0]?.post(decide("allowOnce"));
    expect(await p).toBe("allowOnce");
  });

  it.each([
    ["shortened by the host", { ...GOOD, text: "a\n… (diff shortened; read the whole diff with resource_read)" }],
    ["flagged truncated", { ...GOOD, truncated: true }],
    ["another proposal", { ...GOOD, id: "prop-2" }],
    ["another kind", { ...GOOD, kind: "plan" }],
    ["empty", { ...GOOD, text: "" }],
    ["no stale flag", { kind: "proposal", id: "prop-1", text: "d" }],
    ["not an object", "text"],
    ["null", null],
  ])("a subject that is %s denies", async (_n, reply) => {
    const a = fake();
    a.st.fetch = async () => reply;
    await denied(a);
  });

  it("the call is denied if the request lapsed while the subject was being fetched", async () => {
    const a = fake();
    a.st.fetch = async () => { a.st.current = false; return GOOD; };
    expect(await a.prompt(EDIT(), signal())).toBe("deny");
    expect(a.st.panels).toHaveLength(0);
  });

  it.each(["run_command", "process_start", "test_run", "experiment_prepare", "write_file", "edit_file", "edit_lines", "execute"])("%s without its exact subject is refused, not summarised", async (tool) => {
    const a = fake();
    await denied(a, REQ({ tool, summary: ["Command: ls"], preview: null }));
  });

  it("a subject too big to be sent whole is refused with its size", async () => {
    const a = fake();
    await denied(a, REQ({ tool: "write_file", category: "write", preview: { kind: "file", complete: false, bytes: 700 * 1024, sha256: sha("x"), path: "big.txt" } }));
    expect(a.st.notes[0]).toMatch(/700 KiB/);
  });

  it("an out-of-date subject is shown but cannot be allowed", async () => {
    const a = fake();
    a.st.fetch = async () => ({ ...GOOD, stale: true });
    const p = a.prompt(EDIT({ sessionScope: "s" }), signal());
    await flush();
    const panel = a.st.panels[0]!;
    expect(panel.model.blocked).toBeDefined();
    expect(offered(modelOf(detailHtml(pageCtx(), panel.model)))).toEqual(["deny"]);
    panel.post(decide("allowOnce"));
    panel.post(decide("allowSession"));
    expect(panel.closed).toBe(false);
    panel.post(decide("deny"));
    expect(await p).toBe("deny");
  });

  it("an Allow is refused when the subject changed while the page was open", async () => {
    const a = fake();
    const p = a.prompt(EDIT(), signal());
    await flush();
    a.st.fetch = async () => ({ ...GOOD, text: GOOD.text + "\n+more" });
    a.st.panels[0]?.post(decide("allowOnce"));
    expect(await p).toBe("deny");
    expect(a.st.notes[0]).toContain("changed");
  });

  it("an Allow is refused when the subject went stale after it was shown", async () => {
    const a = fake();
    const p = a.prompt(EDIT(), signal());
    await flush();
    a.st.fetch = async () => ({ ...GOOD, stale: true });
    a.st.panels[0]?.post(decide("allowOnce"));
    expect(await p).toBe("deny");
  });
});

describe("the page", () => {
  it("shows the whole subject and the request facts, and allows once on an explicit click", async () => {
    const { p, panel } = await openPanel(EDIT());
    expect(panel.model.subject?.text).toBe(GOOD.text);
    expect(panel.model.facts.map((f) => f.value).join("\n")).toContain("alice@example.com");
    panel.post(decide("allowOnce"));
    expect(await p).toBe("allowOnce");
    expect(panel.closed).toBe(true);
  });

  it("the session grant is accepted only when offered", async () => {
    const off = await openPanel(CMD("ls", { sessionScope: null }));
    off.panel.post(decide("allowSession"));
    off.panel.post({ type: "decide", choice: "allowSession", extra: 1 });
    expect(off.panel.closed).toBe(false);
    off.panel.post(decide("deny"));
    expect(await off.p).toBe("deny");

    const on = await openPanel(CMD());
    on.panel.post(decide("allowSession"));
    expect(await on.p).toBe("allowSession");
  });

  it("ignores forged messages and keeps waiting", async () => {
    const { p, panel } = await openPanel(CMD());
    const forged: unknown[] = [
      undefined, null, "decide", 7, [], ["decide", "allowOnce"], {}, { type: "decide" }, { choice: "allowOnce" }, { type: "approve", choice: "allowOnce" },
      { type: "decide", choice: "ALLOWONCE" }, { type: "decide", choice: 1 }, { type: "decide", choice: "allowOnce", approvalId: "other" },
      { type: "decide", choice: "approve" }, { type: "decide", choice: "allowOnce", scopes: ["read"] }, { type: "decide", choice: { toString: () => "allowOnce" } },
      { type: "openPreview", choice: "allowOnce" },
    ];
    for (const m of forged) panel.post(m);
    panel.post(decide("allowOnce"), {}); // another panel
    expect(panel.closed).toBe(false);
    panel.post(decide("deny"));
    expect(await p).toBe("deny");
  });

  it("is one-shot: a second message after the answer changes nothing", async () => {
    const { p, panel } = await openPanel(CMD());
    panel.post(decide("deny"));
    panel.post(decide("allowOnce"));
    expect(await p).toBe("deny");
  });

  it("a message after expiry is ignored and the answer is Deny", async () => {
    const { p, panel } = await openPanel(CMD("ls", { expiresAtUnixMs: NOW + 1_000 }));
    await vi.advanceTimersByTimeAsync(1_000);
    panel.post(decide("allowOnce"));
    expect(await p).toBe("deny");
    expect(panel.closed).toBe(true);
  });

  it("a click after the lease moved on is answered Deny and closes the page", async () => {
    const { a, p, panel } = await openPanel(CMD());
    a.st.current = false;
    panel.post(decide("allowOnce"));
    expect(await p).toBe("deny");
    expect(panel.closed).toBe(true);
  });

  it("closing the tab (or Escape, which the page turns into deny) denies", async () => {
    const { p, panel } = await openPanel(CMD());
    panel.close();
    expect(await p).toBe("deny");
  });

  it("the queue's cancel closes the page and denies", async () => {
    const a = fake();
    const ac = new AbortController();
    const p = a.prompt(CMD(), ac.signal);
    await flush();
    ac.abort();
    expect(await p).toBe("deny");
    expect(a.st.panels[0]?.closed).toBe(true);
  });
});

describe("the exact subject and its previews", () => {
  it("shows the exact command with the shell and directory, never a clipped summary", async () => {
    const long = `echo ${"a".repeat(3000)}`;
    const { panel } = await openPanel(CMD(long, { summary: ["Command: echo aaa…"] }));
    expect(panel.model.exact?.text).toBe(long);
    expect(panel.model.facts.find((f) => f.label === "Shell")?.value).toBe("sh");
    expect(panel.model.facts.find((f) => f.label === "Directory")?.value).toBe("pkg");
    expect(panel.model.previews.map((p) => p.action)).toEqual(["open"]);
  });

  it("asks the workspace host which shell runs it, not the platform", async () => {
    const a = fake();
    a.st.host = async () => ({ shell: { family: "cmd", name: "cmd.exe" } });
    void a.prompt(CMD("dir"), signal());
    await flush();
    expect(a.st.previewAsks).toEqual([{ kind: "shell" }]);
    expect(a.st.panels[0]?.model.facts.find((f) => f.label === "Shell")?.value).toBe("cmd.exe");
  });

  it("opens a preview the page was given, beside it, without deciding", async () => {
    const { a, p, panel } = await openPanel(CMD("ls"));
    const id = panel.model.previews[0]!.previewId;
    panel.post({ type: "openPreview", previewId: id });
    await flush();
    expect(panel.opened).toHaveLength(1);
    expect(panel.opened[0]).toMatchObject({ action: "open", previewId: id });
    expect(panel.closed).toBe(false);
    const target = panel.opened[0];
    const snapshot = target?.action === "open" ? target.snapshot : "";
    expect(a.previews.text(snapshot)).toBe("ls");
    panel.post(decide("allowOnce"));
    expect(await p).toBe("allowOnce");
    expect(a.previews.text(snapshot)).toBeUndefined(); // revoked once the request settled
  });

  it("ignores previews it was not given, from another page, with extra fields or after settling", async () => {
    const { a, p, panel } = await openPanel(CMD("ls"));
    const id = panel.model.previews[0]!.previewId;
    for (const m of [{ type: "openPreview", previewId: "0".repeat(32) }, { type: "openPreview", previewId: id, path: "/etc/passwd" }, { type: "openPreview", previewId: id, languageId: "x" }, { type: "openPreview" }, { type: "openPreview", previewId: 5 }, { type: "openPreview", previewId: id.toUpperCase() }]) panel.post(m);
    panel.post({ type: "openPreview", previewId: id }, {});
    await flush();
    expect(panel.opened).toHaveLength(0);
    panel.close();
    expect(await p).toBe("deny");
    panel.post({ type: "openPreview", previewId: id });
    await flush();
    expect(panel.opened).toHaveLength(0);
    expect(a.previews.size).toBe(0);
  });

  it("a later request cannot open an earlier request's preview", async () => {
    const a = fake();
    const first = a.prompt(CMD("first"), signal());
    await flush();
    const oldId = a.st.panels[0]!.model.previews[0]!.previewId;
    a.st.panels[0]!.post(decide("deny"));
    await first;
    const second = a.prompt(CMD("second"), signal());
    await flush();
    a.st.panels[1]!.post({ type: "openPreview", previewId: oldId });
    await flush();
    expect(a.st.panels[1]!.opened).toHaveLength(0);
    a.st.panels[1]!.post(decide("deny"));
    await second;
  });

  it("offers a code cell its runtime's language and the proposal's per-file diffs from the host", async () => {
    const eval_ = REQ({ tool: "execute", category: "execute", preview: SRC("print(1)", { kind: "code", language: "py", runtime: "python" }) });
    const e = await openPanel(eval_);
    expect(e.panel.model.facts.find((f) => f.label === "Runtime")?.value).toBe("Python");
    e.panel.post({ type: "openPreview", previewId: e.panel.model.previews[0]!.previewId });
    await flush();
    const target = e.panel.opened[0];
    expect(target?.action).toBe("open");
    expect(target?.action === "open" ? e.a.previews.info(target.snapshot)?.languageId : undefined).toBe("python");

    const a = fake();
    a.st.host = async () => ({ files: [{ path: "src/a.rs", root: 0, before: "old", after: "new" }, { path: "b/c.json", root: 1, before: "{}", after: "{\"a\":1}" }] });
    void a.prompt(EDIT(), signal());
    await flush();
    expect(a.st.previewAsks).toEqual([{ kind: "proposal", id: "prop-1" }]);
    expect(a.st.panels[0]?.model.previews.map((p) => [p.action, p.label])).toEqual([["open", "Open complete patch in Editor"], ["diff", "Open Diff 1/2: src/a.rs"], ["diff", "Open Diff 2/2: b/c.json"]]);
  });

  it("still shows the complete patch when the host cannot supply per-file documents", async () => {
    const a = fake();
    a.st.host = async () => { throw new Error("no"); };
    void a.prompt(EDIT(), signal());
    await flush();
    const m = a.st.panels[0]!.model;
    expect(m.previews.map((p) => p.action)).toEqual(["open"]);
    expect(m.notes.length).toBe(1);
  });
});

describe("DecisionGate", () => {
  it("accepts one exact message from the bound panel only", () => {
    const panel = {};
    const g = new DecisionGate(REQ(), () => true);
    expect(g.accept(panel, decide("allowOnce"))).toBeUndefined(); // not bound yet
    g.bind(panel);
    expect(g.accept({}, decide("allowOnce"))).toBeUndefined();
    expect(g.accept(panel, decide("allowOnce"))).toBe("allowOnce");
    expect(g.accept(panel, decide("deny"))).toBeUndefined();
  });

  it("turns any valid-looking message into Deny once the request is no longer live", () => {
    const panel = {};
    const g = new DecisionGate(REQ(), () => false);
    g.bind(panel);
    expect(g.accept(panel, decide("allowOnce"))).toBe("deny");
    expect(g.accept(panel, decide("allowOnce"))).toBeUndefined();
  });

  it("accepts only Deny when Allow is not offered", () => {
    const panel = {};
    const g = new DecisionGate(REQ(), () => true, false);
    g.bind(panel);
    expect(g.accept(panel, decide("allowOnce"))).toBeUndefined();
    expect(g.accept(panel, decide("deny"))).toBe("deny");
  });
});

describe("page markup", () => {
  const ctx = pageCtx({ cspSource: "vscode-webview://x", css: "vscode-webview://x/a.css", js: "vscode-webview://x/a.js", nonce: "N0NCE" });

  it("has a locked-down CSP and renders data as escaped text, with control and bidi characters made visible", () => {
    const m = detailModel(EDIT({ summary: ["<img src=x onerror=alert(1)>"] }), { workspace: "p\"><script>", remote: "local" }, { kind: "proposal", id: "prop-1", text: "+a\u202egnp.exe\n-<b>\u0000", stale: true });
    const html = detailHtml(ctx, m);
    const shell = shellOf(html);
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("script-src 'nonce-N0NCE'");
    expect(html).toContain("form-action 'none'");
    expect(html).not.toMatch(/connect-src|unsafe-inline|unsafe-eval/);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("\u202e");
    expect(shell).not.toMatch(/\sstyle\s*=|\son[a-z]+\s*=/i);
    expect(said(html)).toContain("⟦U+202E⟧");
    expect(said(html)).toContain("⟦U+0000⟧");
    expect(said(html)).toContain("out of date");
    expect(html.match(/<script(?![^>]*application\/json)/g)).toHaveLength(1); // the only executable script (a module); the translation table and the model are inert JSON data
    expect(html).toContain('<script nonce="N0NCE" type="module" src="vscode-webview://x/a.js"></script>');
    expect(html).toContain('data-page="approval"');
    const v = modelOf(html);
    expect(offered(v)).toEqual(["deny"]); // a stale subject can only be denied
    expect(v.countdown?.expiresAtUnixMs).toBe(m.expiresAtUnixMs);
  });

  it("escapes the exact subject, the preview labels and the shell, and offers Allow once for a live request", async () => {
    const { panel } = await openPanel(CMD("echo \"<script>alert(1)</script>\" \u202e\u0007"));
    const html = detailHtml(ctx, panel.model);
    expect(html).not.toContain("<script>alert");
    const v = modelOf(html);
    const code = v.sections.filter((x) => x.kind === "code").map((x) => x.text).join("\n");
    expect(code).toContain("<script>alert(1)</script>"); // inert text in the model, never markup
    expect(said(html)).toContain("⟦U+202E⟧");
    expect(said(html)).toContain("⟦U+0007⟧");
    const links = v.sections.flatMap((x) => (x.kind === "previews" ? x.links : []));
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(l.previewId).toMatch(/^[0-9a-f]{32}$/);
    expect(offered(v)).toContain("allowOnce");
  });

  it("offers the session button only when a scope was offered", () => {
    expect(offered(modelOf(detailHtml(ctx, detailModel(EDIT({ sessionScope: "Allow edits" }), { workspace: "p", remote: "local" }, undefined))))).toContain("allowSession");
    expect(offered(modelOf(detailHtml(ctx, detailModel(EDIT(), { workspace: "p", remote: "local" }, undefined))))).not.toContain("allowSession");
  });
});

describe("Approvals with the prompt", () => {
  const wire = (r: ApprovalRequest): unknown => ({ ...r });
  const stack = (f: ReturnType<typeof fake>) => new Approvals({
    now: () => Date.now(), trusted: async () => true, lease: () => (f.st.current ? { generation: 4, workspaceIdentity: "ws1:a" } : undefined), prompt: f.prompt, log: () => undefined,
  });

  it("answers in arrival order, one page at a time, never replacing a live one", async () => {
    const f = fake();
    const a = stack(f);
    const r1 = a.handle(wire(CMD("one", { approvalId: "1" })));
    const r2 = a.handle(wire(CMD("two", { approvalId: "2" })));
    const r3 = a.handle(wire(CMD("three", { approvalId: "3" })));
    await flush();
    expect(f.st.panels).toHaveLength(1);
    expect(f.st.panels[0]!.model.exact?.text).toBe("one");
    f.st.panels[0]!.post(decide("allowOnce"));
    expect((await r1)["decision"]).toBe("allowOnce");
    await flush();
    expect(f.st.panels).toHaveLength(2);
    expect(f.st.panels[1]!.model.exact?.text).toBe("two");
    f.st.panels[1]!.post(decide("deny"));
    await flush();
    // a click aimed at an earlier request's page cannot answer the next one
    f.st.panels[0]!.post(decide("allowOnce"));
    f.st.panels[1]!.post(decide("allowOnce"));
    expect(f.st.panels[2]!.closed).toBe(false);
    f.st.panels[2]!.post(decide("allowOnce"));
    expect([(await r2)["decision"], (await r3)["decision"]]).toEqual(["deny", "allowOnce"]);
  });

  it("a host disconnect denies the open page and every queued request", async () => {
    const f = fake();
    const a = stack(f);
    const first = a.handle(wire(EDIT({ approvalId: "1" })));
    const second = a.handle(wire(CMD("ls", { approvalId: "2" })));
    const r1 = expect(first).rejects.toMatchObject({ code: "ApprovalDenied" });
    const r2 = expect(second).rejects.toBeInstanceOf(ProtocolError);
    await flush();
    expect(f.st.panels).toHaveLength(1);
    a.cancelAll();
    await r1;
    await r2;
    expect(f.st.panels[0]?.closed).toBe(true);
    expect(f.st.panels).toHaveLength(1); // the queued one was never shown
    expect(a.pending).toBe(0);
    expect(f.previews.size).toBe(0);
  });

  it("a failed subject fetch answers Deny through the gateway answer, never an allow", async () => {
    const f = fake();
    f.st.fetch = async () => { throw new Error("boom"); };
    const r = await stack(f).handle(wire(EDIT()));
    expect(r["decision"]).toBe("deny");
  });

  it("parseRequest still carries the subject and session scope", () => {
    const r = parseRequest(wire(EDIT({ sessionScope: "s" })));
    expect(r.subject).toEqual({ kind: "proposal", id: "prop-1" });
    expect(r.sessionScope).toBe("s");
  });
});

describe("validateSubject", () => {
  it("returns the verified detail", () => {
    expect(validateSubject(EDIT(), GOOD)).toEqual(GOOD);
  });
});

describe("a request from a managed child agent", () => {
  const MANAGED = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => CMD("ls", { principal: "child:magent-0001", managed: { agentId: "magent-0001", attempt: 2 }, ...over });
  const INFO = { summary: "Audit the <b>build</b> scripts", claimedVia: "OpenAI tunnel", scopes: ["read", "execute"] };
  const ctx = pageCtx({ nonce: "abc" });

  it("parses the agent id and attempt only when the id is a managed id, and ignores everything else", () => {
    const wire = (extra: Record<string, unknown>): unknown => ({ ...REQ(), ...extra });
    expect(parseRequest(wire({ agentId: "magent-0001", attempt: 3 })).managed).toEqual({ agentId: "magent-0001", attempt: 3 });
    expect(parseRequest(wire({ agentId: "magent-0001" })).managed).toEqual({ agentId: "magent-0001", attempt: null });
    expect(parseRequest(wire({ agentId: "magent-0001", attempt: -1 })).managed).toEqual({ agentId: "magent-0001", attempt: null });
    for (const agentId of ["agent-1", "", null, 5, "magent-", "magent-a b", "magent-<script>"]) expect(parseRequest(wire({ agentId, attempt: 1 })).managed, String(agentId)).toBeUndefined();
    expect(parseRequest(wire({})).managed).toBeUndefined();
  });

  it("says who is asking from what the gateway knows of the agent", async () => {
    const { p, panel } = await openPanel(MANAGED(), { managedAgent: async () => INFO });
    expect(panel.model.managed).toEqual({ agentId: "magent-0001", attempt: 2, known: true, summary: INFO.summary, claimedVia: "OpenAI tunnel", scopes: ["read", "execute"] });
    panel.close();
    expect(await p).toBe("deny");
  });

  it("renders the Managed agent block and escapes everything the gateway or the child supplied", () => {
    const m = detailModel(MANAGED({ principal: "child:<script>x</script>" }), { workspace: "p", remote: "local" }, undefined, INFO);
    const html = detailHtml(ctx, m);
    const v = modelOf(html);
    const managed = v.sections.find((x) => x.kind === "managed");
    expect(managed).toMatchObject({ heading: "Managed agent", warning: "This was requested by an autonomous managed child agent, not by you or a connected client directly." });
    const facts = managed?.kind === "managed" ? managed.facts : [];
    expect(facts).toEqual([
      { label: "Agent", value: "magent-0001" },
      { label: "Attempt", value: "2" },
      { label: "Task", value: "Audit the <b>build</b> scripts" },
      { label: "Connected through", value: "OpenAI tunnel" },
      { label: "Permissions", value: "read, execute" },
    ]);
    expect(html).not.toContain("<b>build</b>");
    expect(html).not.toContain("<script>x</script>");
    expect(shellOf(html)).not.toContain("magent-0001");
  });

  it("still says who asks when the gateway cannot describe the agent", async () => {
    const { p, panel } = await openPanel(MANAGED(), { managedAgent: async () => { throw new Error("gateway busy"); } });
    expect(panel.model.managed).toMatchObject({ agentId: "magent-0001", known: false });
    const html = detailHtml(ctx, panel.model);
    expect(said(html)).toContain("not known to the gateway");
    expect(said(html)).toContain('{"label":"Permissions","value":"not known"}');
    panel.close();
    expect(await p).toBe("deny");
  });

  it("has no managed block for an ordinary request", () => {
    expect(detailHtml(ctx, detailModel(REQ(), { workspace: "p", remote: "local" }, undefined))).not.toContain("Managed agent");
  });

  it("denies a managed request that is stale without looking the agent up", async () => {
    let asked = 0;
    const a = fake({ managedAgent: async () => { asked++; return INFO; } });
    a.st.current = false;
    expect(await a.prompt(MANAGED(), signal())).toBe("deny");
    expect(asked).toBe(0);
  });
});

describe("the approval page shows identical code once", () => {
  const code = "console.log(1)\n  // two";
  const blocks = (summaryCode: string) => detailView({
    title: "Review command", sentence: "s", workspaceName: "demo", facts: [], summary: ["Runtime: bun", `Code:\n${summaryCode}`], subject: undefined, sessionScope: null,
    exact: { heading: "Exact code", text: code }, previews: [], notes: [], expiresAtUnixMs: 0, remainingText: "1 s",
  }).sections.flatMap((s) => (s.kind === "code" ? [s.text] : []));
  it("drops a summary copy only when it is the same character for character", () => {
    expect(blocks(code)).toEqual([code]);
    expect(blocks(`${code} `)).toEqual([code, `${code} `]);
  });
});
