import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelOf, offered, pageCtx, said } from "./support/decision.js";
import { ProtocolError } from "@codemcp/protocol";
import { OAuthRebind, RebindGate, rebindHtml, rebindModel, type RebindModel, type RebindUi } from "../src/ui/oauth-rebind.js";
import { parseRebindRequest } from "../src/ui/oauth.js";

const NOW = 1_000_000;
const TOKEN = "REBIND_DECISION_TOKEN_value";
const REQUEST = {
  requestId: "rebind-1234",
  decisionToken: TOKEN,
  client: { display: "Claude", id: "https://claude.example/client.json", identity: "cimd", host: "claude.example" },
  scopes: ["read", "execute"],
  fromWorkspace: "wsid-from",
  workspaceIdentity: "wsid-now",
  generation: 7,
};
const payload = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...REQUEST, expiresAtUnixMs: NOW + 60_000, ...over });
const PAGE = pageCtx();

interface Panel { token: object; model: RebindModel; closed: boolean; post(raw: unknown, from?: object): void; close(): void }

interface RigState { panels: Panel[]; informs: string[]; logs: string[]; current: boolean }

/** Test double for the editor: records every page, message and notification so the properties below can be asserted on all of them. */
function rig(over: { noPage?: boolean } = {}): { st: RigState; rebind: OAuthRebind } {
  const st: RigState = { panels: [], informs: [], logs: [], current: true };
  const ui: RebindUi = {
    openDetail: (model, onMessage, signal) => {
      if (over.noPage) throw new Error("webview unavailable");
      let end!: () => void;
      const closed = new Promise<void>((r) => { end = r; });
      const panel: Panel = { token: {}, model, closed: false, post: (raw, from) => onMessage(from ?? panel.token, raw), close: () => { panel.closed = true; end(); } };
      signal.addEventListener("abort", panel.close, { once: true });
      st.panels.push(panel);
      return { panel: panel.token, closed };
    },
    inform: (_level, t) => st.informs.push(t),
  };
  const rebind = new OAuthRebind({ now: () => Date.now(), ui, current: () => st.current, where: () => ({ workspace: "proj", remote: "local" }), log: (l) => st.logs.push(l) });
  return { st, rebind };
}
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const decide = (choice: string): unknown => ({ type: "decide", choice });
const everything = (st: RigState): string => JSON.stringify([st.panels.map((p) => p.model), st.informs, st.logs]);

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe("rebind request", () => {
  it("is parsed strictly", () => {
    expect(parseRebindRequest(payload()).client.display).toBe("Claude");
    expect(parseRebindRequest(payload({ fromWorkspace: null })).fromWorkspace).toBe("");
    for (const bad of [null, "x", [], payload({ requestId: "has space" }), payload({ workspaceIdentity: "" }), payload({ scopes: "read" }), payload({ generation: -1 }), payload({ client: { ...REQUEST.client, identity: "other" } })]) {
      expect(() => parseRebindRequest(bad)).toThrow(ProtocolError);
    }
  });

  it("an unreadable request is rejected, never shown", () => {
    const { st, rebind } = rig();
    expect(() => rebind.present({ nonsense: true })).toThrow(ProtocolError);
    expect(st.panels).toHaveLength(0);
  });
});

describe("rebind flow", () => {
  it("opens the page at once and approves only on the owner's click, echoing the ids", async () => {
    const { st, rebind } = rig();
    const answer = rebind.present(payload());
    expect(st.panels).toHaveLength(1);
    expect(st.panels[0]!.model.scopes.map((s) => s.word)).toEqual(["Read", "Execute"]);
    st.panels[0]!.post(decide("approve"));
    expect(await answer).toEqual({ requestId: "rebind-1234", decisionToken: TOKEN, approve: true });
    expect(st.panels[0]!.closed).toBe(true);
    expect(st.informs.join("\n")).toContain("Claude now works in this workspace");
  });

  it("denies from the page, on closing the page and on expiry", async () => {
    const a = rig();
    const p1 = a.rebind.present(payload());
    a.st.panels[0]!.post(decide("deny"));
    expect(await p1).toMatchObject({ approve: false });

    const b = rig();
    const p2 = b.rebind.present(payload());
    b.st.panels[0]!.close();
    expect(await p2).toMatchObject({ approve: false });
    expect(b.st.logs.join("\n")).toContain("page closed without an answer");

    const c = rig();
    const p3 = c.rebind.present(payload());
    vi.advanceTimersByTime(60_001);
    expect(await p3).toMatchObject({ approve: false });
    expect(c.st.panels[0]!.closed).toBe(true);
  });

  it("is denied without a page when it is already expired, belongs to another workspace, or the page cannot open", async () => {
    const a = rig();
    expect(await a.rebind.present(payload({ expiresAtUnixMs: NOW }))).toMatchObject({ approve: false });
    expect(a.st.panels).toHaveLength(0);

    const b = rig();
    b.st.current = false;
    expect(await b.rebind.present(payload())).toMatchObject({ approve: false });
    expect(b.st.panels).toHaveLength(0);

    const c = rig({ noPage: true });
    expect(await c.rebind.present(payload())).toMatchObject({ approve: false });
    expect(c.st.informs.join("\n")).toContain("could not be opened");
  });

  it("turns an Approve into a Deny when the workspace changed while the page was open", async () => {
    const { st, rebind } = rig();
    const answer = rebind.present(payload());
    st.current = false;
    st.panels[0]!.post(decide("approve"));
    expect(await answer).toMatchObject({ approve: false });
    expect(st.informs.join("\n")).toContain("active workspace changed");
  });

  it("answers exactly once when the timer and a late click race", async () => {
    const { st, rebind } = rig();
    const answers: unknown[] = [];
    void rebind.present(payload()).then((a) => answers.push(a));
    vi.advanceTimersByTime(60_001);
    await flush();
    st.panels[0]!.post(decide("approve"));
    await flush();
    expect(answers).toEqual([{ requestId: "rebind-1234", decisionToken: TOKEN, approve: false }]);
  });

  it("never makes a second answer for a request id that is still waiting", async () => {
    const { st, rebind } = rig();
    const first = rebind.present(payload());
    expect(await rebind.present(payload())).toMatchObject({ approve: false });
    expect(st.panels).toHaveLength(1);
    st.panels[0]!.post(decide("approve"));
    expect(await first).toMatchObject({ approve: true });
  });

  it("shows one page at a time and answers the queued request in its turn", async () => {
    const { st, rebind } = rig();
    const first = rebind.present(payload());
    const second = rebind.present(payload({ requestId: "rebind-5678", decisionToken: "OTHER_TOKEN_value" }));
    expect(st.panels).toHaveLength(1);
    st.panels[0]!.post(decide("approve"));
    expect(await first).toMatchObject({ requestId: "rebind-1234", approve: true });
    expect(st.panels).toHaveLength(2);
    st.panels[1]!.post(decide("deny"));
    expect(await second).toEqual({ requestId: "rebind-5678", decisionToken: "OTHER_TOKEN_value", approve: false });
  });

  it("denies everything still waiting, queued requests without ever opening a page for them", async () => {
    const { st, rebind } = rig();
    const first = rebind.present(payload());
    const second = rebind.present(payload({ requestId: "rebind-5678" }));
    rebind.cancelAll("lease lost");
    expect(await first).toMatchObject({ approve: false });
    expect(await second).toMatchObject({ approve: false });
    expect(st.panels).toHaveLength(1);
  });

  it("takes down only the request that was answered elsewhere and shows the next one", async () => {
    const { st, rebind } = rig();
    const first = rebind.present(payload());
    const second = rebind.present(payload({ requestId: "rebind-5678", decisionToken: "OTHER_TOKEN_value" }));
    expect(rebind.withdraw("rebind-0000")).toBe(false);
    expect(rebind.withdraw("rebind-1234")).toBe(true);
    expect(await first).toMatchObject({ requestId: "rebind-1234", approve: false });
    expect(st.panels).toHaveLength(2);
    st.panels[1]!.post(decide("approve"));
    expect(await second).toMatchObject({ requestId: "rebind-5678", approve: true });
  });

  it("never puts the decision token in a page model, the page, a notification or a log line", async () => {
    const { st, rebind } = rig();
    const answer = rebind.present(payload({ client: { ...REQUEST.client, display: "App" } }));
    const html = rebindHtml(PAGE, st.panels[0]!.model);
    st.panels[0]!.post(decide("approve"));
    await answer;
    expect(everything(st)).not.toContain(TOKEN);
    expect(html).not.toContain(TOKEN);
  });
});

describe("rebind gate", () => {
  const live = (): "ok" | "expired" | "workspace" => "ok";
  it("counts only the exact message from the bound page, once", () => {
    const g = new RebindGate(live);
    const panel = {};
    expect(g.accept(panel, decide("approve"))).toBeUndefined(); // not bound yet
    g.bind(panel);
    for (const forged of [null, "approve", [], { type: "decide" }, { type: "decide", choice: "maybe" }, { type: "decide", choice: "approve", scopes: ["control"] }, { type: "openPreview", previewId: "x" }]) {
      expect(g.accept(panel, forged)).toBeUndefined();
    }
    expect(g.accept({}, decide("approve"))).toBeUndefined(); // another page
    expect(g.accept(panel, decide("approve"))).toEqual({ approve: true });
    expect(g.accept(panel, decide("approve"))).toBeUndefined(); // once
  });

  it("a Deny always counts, an Approve only while the request is live", () => {
    const expired = new RebindGate(() => "expired");
    const panel = {};
    expired.bind(panel);
    expect(expired.accept(panel, decide("approve"))).toEqual({ approve: false, reason: "expired" });
    const other = new RebindGate(() => "workspace");
    other.bind(panel);
    expect(other.accept(panel, decide("deny"))).toEqual({ approve: false });
  });
});

describe("rebind page", () => {
  it("escapes everything that comes from outside and names what stays allowed", () => {
    const req = parseRebindRequest(payload({ client: { ...REQUEST.client, display: "<script>alert(1)</script>\u202eevil" } }));
    const html = rebindHtml(PAGE, rebindModel(req, { workspace: "proj", remote: "local" }, NOW));
    expect(html).not.toContain("<script>alert(1)");
    expect(said(html)).toContain("<script>alert(1)</script>"); // inert text in the model
    expect(said(html)).toContain("Execute");
    expect(html).toContain('data-page="oauth-rebind"');
    expect(offered(modelOf(html))).toEqual(["approve", "deny"]);
  });
});
