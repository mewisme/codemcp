import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import {
  DecisionGate, MAX_SUBJECT_BYTES, createApprovalPrompt, detailHtml, detailModel, validateSubject,
  type ApprovalUi, type DetailModel, type PromptDeps, type QuickPickSpec,
} from "../src/ui/approval-detail.js";
import { Approvals, parseRequest, type ApprovalRequest, type Decision } from "../src/ui/approvals.js";

const NOW = 1_000_000;
const REQ = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  approvalId: "apr-1", fingerprint: "f".repeat(64), expiresAtUnixMs: NOW + 60_000, tool: "run_command", category: "execute", principal: "access:alice@example.com",
  transport: "cloudflare-named", workspaceIdentity: "ws1:a", generation: 4, operationId: "op-1", summary: ["Command: ls"], sessionScope: "Allow this exact command for the session", subject: null, ...over,
});
const EDIT = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => REQ({ tool: "edit_apply", category: "write", summary: ["Apply edit proposal prop-1"], sessionScope: null, subject: { kind: "proposal", id: "prop-1" }, ...over });
const GOOD = { kind: "proposal", id: "prop-1", text: "--- a.ts\n+++ a.ts\n-old\n+new", stale: false };

interface FakePanel { token: object; model: DetailModel; closed: boolean; post(raw: unknown, from?: object): void; close(): void }

function fake(over: Partial<PromptDeps> = {}) {
  const st = {
    quick: [] as QuickPickSpec[], panels: [] as FakePanel[], notes: [] as string[], logs: [] as string[], fetches: 0,
    fetch: (async () => GOOD) as () => Promise<unknown>, current: true, test: undefined as Decision | undefined,
    pick: undefined as ((s: QuickPickSpec) => Decision | undefined) | undefined, aborted: 0,
  };
  const ui: ApprovalUi = {
    quickPick: (spec, signal) => new Promise((resolve) => {
      st.quick.push(spec);
      signal.addEventListener("abort", () => { st.aborted++; resolve(undefined); }, { once: true });
      const p = st.pick?.(spec);
      if (st.pick) resolve(p);
    }),
    openDetail: (model, onMessage, signal) => {
      let end!: () => void;
      const closed = new Promise<void>((r) => { end = r; });
      const panel: FakePanel = { token: {}, model, closed: false, post: (raw, from) => onMessage(from ?? panel.token, raw), close: () => { panel.closed = true; end(); } };
      signal.addEventListener("abort", panel.close, { once: true });
      st.panels.push(panel);
      return { panel: panel.token, closed };
    },
    notify: (t) => st.notes.push(t),
  };
  const deps: PromptDeps = {
    now: () => Date.now(), ui, fetchSubject: async () => { st.fetches++; return st.fetch(); }, current: () => st.current,
    where: () => ({ workspace: "proj", remote: "local" }), testDecision: () => st.test, log: (l) => st.logs.push(l), ...over,
  };
  return { st, prompt: createApprovalPrompt(deps) };
}
const signal = (): AbortSignal => new AbortController().signal;
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const decide = (choice: string): unknown => ({ type: "decide", choice });

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe("simple approvals (Quick Pick)", () => {
  it("offers Allow once / Deny, plus the session grant only when the gateway offered one", async () => {
    const a = fake();
    a.st.pick = () => "allowOnce";
    expect(await a.prompt(REQ({ sessionScope: null }), signal())).toBe("allowOnce");
    expect(a.st.quick[0]?.items.map((i) => i.choice)).toEqual(["allowOnce", "deny"]);
    expect(a.st.quick[0]?.items[0]?.detail).toContain("access:alice@example.com via cloudflare-named");
    expect(a.st.quick[0]?.items[0]?.detail).toContain("proj");
    expect(a.st.panels).toHaveLength(0);
    await a.prompt(REQ(), signal());
    expect(a.st.quick[1]?.items.map((i) => i.choice)).toEqual(["allowOnce", "allowSession", "deny"]);
  });

  it("a session choice for a request that did not offer one is denied", async () => {
    const a = fake();
    a.st.pick = () => "allowSession";
    expect(await a.prompt(REQ({ sessionScope: null }), signal())).toBe("deny");
  });

  it("dismissing the Quick Pick denies", async () => {
    const a = fake();
    a.st.pick = () => undefined;
    expect(await a.prompt(REQ(), signal())).toBe("deny");
  });

  it("closes the Quick Pick and denies when the request expires", async () => {
    const a = fake();
    const p = a.prompt(REQ({ expiresAtUnixMs: NOW + 5_000 }), signal());
    await flush();
    expect(a.st.quick).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await p).toBe("deny");
    expect(a.st.aborted).toBe(1);
  });

  it("a stale generation denies without showing anything", async () => {
    const a = fake();
    a.st.current = false;
    expect(await a.prompt(REQ(), signal())).toBe("deny");
    expect(await a.prompt(EDIT(), signal())).toBe("deny");
    expect(a.st.quick).toHaveLength(0);
    expect(a.st.panels).toHaveLength(0);
    expect(a.st.fetches).toBe(0);
    expect(a.st.notes).toHaveLength(0);
  });

  it("an already expired request is not shown", async () => {
    const a = fake();
    expect(await a.prompt(REQ({ expiresAtUnixMs: NOW }), signal())).toBe("deny");
    expect(a.st.quick).toHaveLength(0);
  });

  it("the non-production test hook answers without any surface", async () => {
    const a = fake();
    a.st.test = "allowOnce";
    expect(await a.prompt(EDIT(), signal())).toBe("allowOnce");
    expect(a.st.quick.length + a.st.panels.length + a.st.fetches).toBe(0);
  });

  it("long arguments go to the detail page, not a Quick Pick", async () => {
    const a = fake();
    const p = a.prompt(REQ({ summary: ["Command:", "x".repeat(500)] }), signal());
    await flush();
    expect(a.st.quick).toHaveLength(0);
    expect(a.st.panels).toHaveLength(1);
    a.st.panels[0]?.post(decide("deny"));
    expect(await p).toBe("deny");
  });
});

describe("fail closed when the subject cannot be shown completely", () => {
  const denied = async (a: ReturnType<typeof fake>, req = EDIT()): Promise<void> => {
    expect(await a.prompt(req, signal())).toBe("deny");
    expect(a.st.panels).toHaveLength(0);
    expect(a.st.quick).toHaveLength(0);
    expect(a.st.notes).toHaveLength(1);
    expect(a.st.notes[0]).toContain("edit_apply");
  };

  it("fetch failure denies and tells the user", async () => {
    const a = fake();
    a.st.fetch = async () => { throw new Error("host unreachable"); };
    await denied(a);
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
    expect(a.st.panels).toHaveLength(1);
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
});

describe("detail page", () => {
  const open = async (req = EDIT()) => {
    const a = fake();
    const p = a.prompt(req, signal());
    await flush();
    const panel = a.st.panels[0];
    if (!panel) throw new Error("no panel");
    return { a, p, panel };
  };

  it("shows the whole subject and the request facts, and allows once on an explicit click", async () => {
    const { p, panel } = await open();
    expect(panel.model.subject?.text).toBe(GOOD.text);
    expect(panel.model.facts.map((f) => f.value).join("\n")).toContain("alice@example.com");
    panel.post(decide("allowOnce"));
    expect(await p).toBe("allowOnce");
    expect(panel.closed).toBe(true);
  });

  it("the session grant is accepted only when offered", async () => {
    const off = await open();
    off.panel.post(decide("allowSession"));
    off.panel.post({ type: "decide", choice: "allowSession", extra: 1 });
    expect(off.panel.closed).toBe(false);
    off.panel.post(decide("deny"));
    expect(await off.p).toBe("deny");

    const on = await open(EDIT({ sessionScope: "Allow edits" }));
    on.panel.post(decide("allowSession"));
    expect(await on.p).toBe("allowSession");
  });

  it("ignores forged messages and keeps waiting", async () => {
    const { p, panel } = await open();
    const forged: unknown[] = [
      undefined, null, "decide", 7, [], ["decide", "allowOnce"], {}, { type: "decide" }, { choice: "allowOnce" }, { type: "approve", choice: "allowOnce" },
      { type: "decide", choice: "ALLOWONCE" }, { type: "decide", choice: 1 }, { type: "decide", choice: "allowOnce", approvalId: "other" },
      { type: "decide", choice: "allowOnce", fingerprint: "x" }, { type: "decide", choice: { toString: () => "allowOnce" } },
    ];
    for (const m of forged) panel.post(m);
    panel.post(decide("allowOnce"), {}); // another panel
    expect(panel.closed).toBe(false);
    panel.post(decide("deny"));
    expect(await p).toBe("deny");
  });

  it("is one-shot: a second message after the answer changes nothing", async () => {
    const { p, panel } = await open();
    panel.post(decide("deny"));
    panel.post(decide("allowOnce"));
    expect(await p).toBe("deny");
  });

  it("a message after expiry is ignored and the answer is Deny", async () => {
    const { p, panel } = await open(EDIT({ expiresAtUnixMs: NOW + 1_000 }));
    await vi.advanceTimersByTimeAsync(1_000);
    panel.post(decide("allowOnce"));
    expect(await p).toBe("deny");
    expect(panel.closed).toBe(true);
  });

  it("a click after the lease moved on is answered Deny and closes the page", async () => {
    const { a, p, panel } = await open();
    a.st.current = false;
    panel.post(decide("allowOnce"));
    expect(await p).toBe("deny");
    expect(panel.closed).toBe(true);
  });

  it("closing the tab (or Escape, which the page turns into deny) denies", async () => {
    const { p, panel } = await open();
    panel.close();
    expect(await p).toBe("deny");
  });

  it("the queue's cancel closes the page and denies", async () => {
    const a = fake();
    const ac = new AbortController();
    const p = a.prompt(EDIT(), ac.signal);
    await flush();
    ac.abort();
    expect(await p).toBe("deny");
    expect(a.st.panels[0]?.closed).toBe(true);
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
});

describe("detail page markup", () => {
  const ctx = { cspSource: "vscode-webview://x", css: "vscode-webview://x/a.css", js: "vscode-webview://x/a.js", nonce: "N0NCE" };

  it("has a locked-down CSP and renders data as escaped text, with control and bidi characters made visible", () => {
    const m = detailModel(EDIT({ summary: ["<img src=x onerror=alert(1)>"] }), { workspace: "p\"><script>", remote: "local" }, { kind: "proposal", id: "prop-1", text: "+a\u202egnp.exe\n-<b>\u0000", stale: true });
    const html = detailHtml(ctx, m);
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("script-src 'nonce-N0NCE'");
    expect(html).toContain("form-action 'none'");
    expect(html).not.toMatch(/connect-src|unsafe-inline|unsafe-eval|https?:/);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("\u202e");
    expect(html).toContain("⟦U+202E⟧");
    expect(html).toContain("⟦U+0000⟧");
    expect(html).toContain("out of date");
    expect(html.match(/<script(?![^>]*application\/json)/g)).toHaveLength(1); // the only executable script; the translation table is inert JSON data
    expect(html).toContain('data-choice="allowOnce"');
    expect(html).toContain('data-choice="deny"');
    expect(html).not.toContain('data-choice="allowSession"');
  });

  it("offers the session button only when a scope was offered", () => {
    expect(detailHtml(ctx, detailModel(EDIT({ sessionScope: "Allow edits" }), { workspace: "p", remote: "local" }, undefined))).toContain('data-choice="allowSession"');
  });
});

describe("Approvals with the prompt", () => {
  const wire = (r: ApprovalRequest): unknown => ({ ...r });
  const stack = (f: ReturnType<typeof fake>) => new Approvals({
    now: () => Date.now(), trusted: async () => true, lease: () => (f.st.current ? { generation: 4, workspaceIdentity: "ws1:a" } : undefined), prompt: f.prompt, log: () => undefined,
  });

  it("answers in arrival order, one surface at a time", async () => {
    const f = fake();
    const order: string[] = [];
    f.st.pick = (s) => { order.push(s.placeholder); return "allowOnce"; };
    const a = stack(f);
    const rs = await Promise.all([a.handle(wire(REQ({ approvalId: "1", summary: ["one"] }))), a.handle(wire(REQ({ approvalId: "2", summary: ["two"] }))), a.handle(wire(REQ({ approvalId: "3", summary: ["three"] })))]);
    expect(order).toEqual(["one", "two", "three"]);
    expect(rs.map((r) => r["approvalId"])).toEqual(["1", "2", "3"]);
  });

  it("a host disconnect denies the open surface and every queued request", async () => {
    const f = fake();
    const a = stack(f);
    const first = a.handle(wire(EDIT({ approvalId: "1" })));
    const second = a.handle(wire(REQ({ approvalId: "2" })));
    const r1 = expect(first).rejects.toMatchObject({ code: "ApprovalDenied" });
    const r2 = expect(second).rejects.toBeInstanceOf(ProtocolError);
    await flush();
    expect(f.st.panels).toHaveLength(1);
    a.cancelAll();
    await r1;
    await r2;
    expect(f.st.panels[0]?.closed).toBe(true);
    expect(f.st.quick).toHaveLength(0); // the queued one was never shown
    expect(a.pending).toBe(0);
  });

  it("a failed subject fetch answers Deny through the gateway answer, never an allow", async () => {
    const f = fake();
    f.st.fetch = async () => { throw new Error("boom"); };
    const a = stack(f);
    const r = await a.handle(wire(EDIT()));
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
  const MANAGED = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => REQ({ principal: "child:magent-0001", managed: { agentId: "magent-0001", attempt: 2 }, ...over });
  const INFO = { summary: "Audit the <b>build</b> scripts", claimedVia: "OpenAI tunnel", scopes: ["read", "execute"] };
  const ctx = { cspSource: "vscode-resource:", css: "a.css", js: "a.js", nonce: "abc" };

  it("parses the agent id and attempt only when the id is a managed id, and ignores everything else", () => {
    const wire = (extra: Record<string, unknown>): unknown => ({ ...REQ(), ...extra });
    expect(parseRequest(wire({ agentId: "magent-0001", attempt: 3 })).managed).toEqual({ agentId: "magent-0001", attempt: 3 });
    expect(parseRequest(wire({ agentId: "magent-0001" })).managed).toEqual({ agentId: "magent-0001", attempt: null });
    expect(parseRequest(wire({ agentId: "magent-0001", attempt: -1 })).managed).toEqual({ agentId: "magent-0001", attempt: null });
    for (const agentId of ["agent-1", "", null, 5, "magent-", "magent-a b", "magent-<script>"]) expect(parseRequest(wire({ agentId, attempt: 1 })).managed, String(agentId)).toBeUndefined();
    expect(parseRequest(wire({})).managed).toBeUndefined();
  });

  it("always opens the detail page (never a bare Quick Pick) and says who is asking", async () => {
    const a = fake({ managedAgent: async () => INFO });
    const p = a.prompt(MANAGED(), signal());
    await flush();
    expect(a.st.quick).toHaveLength(0);
    expect(a.st.panels).toHaveLength(1);
    expect(a.st.panels[0]!.model.managed).toEqual({ agentId: "magent-0001", attempt: 2, known: true, summary: INFO.summary, claimedVia: "OpenAI tunnel", scopes: ["read", "execute"] });
    a.st.panels[0]!.close();
    expect(await p).toBe("deny");
  });

  it("renders the Managed agent block with the requested-by wording and escapes everything the gateway or the child supplied", () => {
    const m = detailModel(MANAGED({ principal: "child:<script>x</script>" }), { workspace: "p", remote: "local" }, undefined, INFO);
    const html = detailHtml(ctx, m);
    expect(html).toContain("<h2 id=\"managed-h\">Managed agent</h2>");
    expect(html).toContain("This was requested by an autonomous ChatGPT child agent, not by you or a connected client directly.");
    expect(html).toContain("<dt>Agent</dt><dd>magent-0001</dd>");
    expect(html).toContain("<dt>Attempt</dt><dd>2</dd>");
    expect(html).toContain("Audit the &lt;b&gt;build&lt;/b&gt; scripts");
    expect(html).toContain("<dt>Connected through</dt><dd>OpenAI tunnel</dd>");
    expect(html).toContain("<dt>Permissions</dt><dd>read, execute</dd>");
    expect(html).not.toContain("<b>build</b>");
    expect(html).not.toContain("<script>x</script>");
    expect(html).toContain("script-src 'nonce-abc'");
  });

  it("still says who asks when the gateway cannot describe the agent", async () => {
    const a = fake({ managedAgent: async () => { throw new Error("gateway busy"); } });
    const p = a.prompt(MANAGED(), signal());
    await flush();
    const model = a.st.panels[0]!.model;
    expect(model.managed).toMatchObject({ agentId: "magent-0001", known: false });
    const html = detailHtml(ctx, model);
    expect(html).toContain("not known to the gateway");
    expect(html).toContain("<dt>Permissions</dt><dd>not known</dd>");
    a.st.panels[0]!.close();
    expect(await p).toBe("deny");
  });

  it("changes nothing for an ordinary request: no block and the Quick Pick as before", async () => {
    const a = fake({ managedAgent: async () => INFO });
    a.st.pick = () => "allowOnce";
    expect(await a.prompt(REQ(), signal())).toBe("allowOnce");
    expect(a.st.panels).toHaveLength(0);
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
