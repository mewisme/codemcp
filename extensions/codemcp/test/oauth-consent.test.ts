import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelOf, offered, pageCtx, said, shellOf } from "./support/decision.js";
import { ProtocolError } from "@codemcp/protocol";
import { ConsentGate, OAuthConsent, consentHtml, consentModel, consentView, type ConsentModel, type ConsentUi } from "../src/ui/oauth-consent.js";
import { parseConsentRequest } from "../src/ui/oauth.js";
import { CONSENT } from "./support/oauth.js";

const NOW = 1_000_000;
const TOKEN = CONSENT.decisionToken;
const payload = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...CONSENT, expiresAtUnixMs: NOW + 60_000, ...over });
const OTHER = (): Record<string, unknown> => payload({ consentId: "consent-5678", decisionToken: "OTHER_TOKEN_value", client: { ...CONSENT.client, display: "Other App" } });
const PAGE = pageCtx();

interface Panel { token: object; model: ConsentModel; closed: boolean; revealed: number; post(raw: unknown, from?: object): void; close(): void }

/** Test double for the editor: records every page and message so the properties below can be asserted on all of them. There is deliberately no notification or Quick Pick to call. */
function rig(over: { noPage?: boolean; failFirst?: boolean } = {}) {
  const st = { panels: [] as Panel[], informs: [] as string[], logs: [] as string[], current: true, opens: 0 };
  const ui: ConsentUi = {
    openDetail: (model, onMessage, signal) => {
      st.opens++;
      if (over.noPage || (over.failFirst && st.opens === 1)) throw new Error("webview unavailable");
      let end!: () => void;
      const closed = new Promise<void>((r) => { end = r; });
      const panel: Panel = { token: {}, model, closed: false, revealed: 0, post: (raw, from) => onMessage(from ?? panel.token, raw), close: () => { panel.closed = true; end(); } };
      signal.addEventListener("abort", panel.close, { once: true });
      st.panels.push(panel);
      return { panel: panel.token, closed, reveal: () => { panel.revealed++; } };
    },
    inform: (t) => st.informs.push(t),
  };
  const consent = new OAuthConsent({ now: () => Date.now(), ui, current: () => st.current, where: () => ({ workspace: "proj", remote: "local" }), log: (l) => st.logs.push(l) });
  return { st, consent };
}
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const decide = (choice: string, scopes: string[]): unknown => ({ type: "decide", choice, scopes });
const everything = (st: ReturnType<typeof rig>["st"]): string => JSON.stringify([st.panels.map((p) => p.model), st.informs, st.logs]);

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe("telling one's own request from someone else's", () => {
  it("shows the browser's code, where the request came from and when, and asks to compare", () => {
    const at = { workspace: "proj", remote: "local" };
    const view = consentView(consentModel(parseConsentRequest(payload()), at, NOW));
    const facts = view.sections.flatMap((s) => (s.kind === "facts" ? s.facts : []));
    expect(facts.find((f) => f.label === "Request came from")!.value).toBe("https://acme.example");
    expect(facts.find((f) => f.label === "Started at")!.value).not.toBe("");
    expect(view.sections[0]).toMatchObject({ kind: "compare", code: "K7PQ-2MXB" });
    expect(JSON.stringify(view).split("K7PQ-2MXB")).toHaveLength(2); // the code is shown exactly once
  });
  it.each([undefined, "", "k7pq-2mxb", "K7PQ2MXB"])("never shows a request without a readable code (%s)", (code) => {
    expect(() => parseConsentRequest(payload({ code }))).toThrow(ProtocolError);
  });
});

describe("consent flow", () => {
  it("refuses an approval sent after the window's workspace changed, whatever was ticked", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload());
    st.current = false;
    st.panels[0]!.post(decide("approve", ["read", "write", "control"]));
    expect(await answer).toEqual({ consentId: "consent-1234", decisionToken: TOKEN, approve: false, scopes: [] });
  });
  it("opens the page immediately and approves exactly the checked scopes, echoing the ids", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload());
    expect(st.panels).toHaveLength(1); // no notification first, no Quick Pick
    expect(st.panels[0]!.model.scopes.map((s) => [s.scope, s.checked])).toEqual([["read", true], ["write", true], ["control", false]]);
    st.panels[0]!.post(decide("approve", ["write"]));
    expect(await answer).toEqual({ consentId: "consent-1234", decisionToken: TOKEN, approve: true, scopes: ["write"] });
    expect(st.panels[0]!.closed).toBe(true);
    expect(consent.pending()).toEqual([]);
  });

  it("denies from the page, on closing the page and on expiry (before and while it is shown)", async () => {
    const a = rig();
    const p1 = a.consent.present(payload());
    a.st.panels[0]!.post(decide("deny", []));
    expect(await p1).toMatchObject({ approve: false, scopes: [] });
    expect(a.st.logs.join("\n")).toContain("denied on the page");

    const d = rig();
    const p4 = d.consent.present(payload());
    d.st.panels[0]!.close();
    expect(await p4).toMatchObject({ approve: false });
    expect(d.st.logs.join("\n")).toContain("page closed without an answer");

    const e = rig();
    const p5 = e.consent.present(payload());
    vi.advanceTimersByTime(60_001);
    expect(await p5).toMatchObject({ approve: false, scopes: [] });
    expect(e.st.panels[0]!.closed).toBe(true);
  });

  it("denies exactly once when the timer and a late click race", async () => {
    const { st, consent } = rig();
    const answers: unknown[] = [];
    void consent.present(payload()).then((a) => answers.push(a));
    vi.advanceTimersByTime(60_001);
    await flush();
    st.panels[0]!.post(decide("approve", ["read"]));
    await flush();
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ approve: false });
  });

  it("ignores a forged message, a message from another page, extra fields, unknown or empty scopes, a preview request and a second answer", async () => {
    const { st, consent } = rig();
    let settled = false;
    const answer = consent.present(payload()).then((a) => { settled = true; return a; });
    const page = st.panels[0]!;
    page.post(decide("approve", ["read"]), {}); // not the page opened for this request
    page.post({ type: "decide", choice: "approve", scopes: ["read"], extra: 1 });
    page.post({ type: "decide", choice: "approve" });
    page.post({ type: "decide", choice: "approve", scopes: [] });
    page.post(decide("approve", ["read", "execute"])); // execute was never requested
    page.post(decide("approve", ["read", "read"]));
    page.post(decide("grantAll", ["read"]));
    page.post(decide("allowOnce", ["read"]));
    page.post({ type: "openPreview", previewId: "0".repeat(32) });
    page.post("approve");
    page.post(null);
    await flush();
    expect(settled).toBe(false);
    page.post(decide("approve", ["read"]));
    expect(await answer).toMatchObject({ approve: true, scopes: ["read"] });
    page.post(decide("approve", ["read", "write"])); // a stale or repeated message does nothing
    expect(consent.pending()).toEqual([]);
  });

  it("lets the owner grant any offered scope, never one the server does not offer", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload({ scopesRequested: ["read", "execute"], scopesAllowed: ["read", "write"] }));
    expect(st.panels[0]!.model.scopes.map((s) => [s.scope, s.offered])).toEqual([["read", true], ["write", true]]);
    st.panels[0]!.post(decide("approve", ["execute"]));
    st.panels[0]!.post(decide("approve", ["write"]));
    expect(await answer).toMatchObject({ approve: true, scopes: ["write"] });
  });

  it("denies and says why when the active workspace changed before Approve", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload());
    st.current = false;
    st.panels[0]!.post(decide("approve", ["read"]));
    expect(await answer).toMatchObject({ approve: false, scopes: [] });
    expect(st.informs.join(" ")).toMatch(/active workspace changed/);
  });

  it("denies and says why when it expired before Approve was pressed", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload());
    vi.setSystemTime(NOW + 60_000); // the clock moved but the timer has not fired yet
    st.panels[0]!.post(decide("approve", ["read"]));
    expect(await answer).toMatchObject({ approve: false });
    expect(st.informs.join(" ")).toMatch(/expired/);
  });

  it("shows nothing for a request that is not this window's (wrong window) or already expired", async () => {
    const a = rig();
    a.st.current = false;
    expect(await a.consent.present(payload())).toMatchObject({ approve: false });
    expect(a.st.panels).toEqual([]);
    const b = rig();
    expect(await b.consent.present(payload({ expiresAtUnixMs: NOW - 1 }))).toMatchObject({ approve: false });
    expect(b.st.panels).toEqual([]);
  });

  it("a page that cannot be opened denies with an answer (no Quick Pick, no hang) and says so", async () => {
    const { st, consent } = rig({ noPage: true });
    expect(await consent.present(payload())).toEqual({ consentId: "consent-1234", decisionToken: TOKEN, approve: false, scopes: [] });
    expect(st.informs.join(" ")).toMatch(/could not be opened/);
    expect(st.logs.join("\n")).toContain("page failed to open");
    expect(consent.pending()).toEqual([]);
  });

  it("rejects a payload it cannot read, so the gateway sees an error (a denial) and nothing is shown", () => {
    const { st, consent } = rig();
    expect(() => consent.present({ ...payload(), scopesRequested: 5 })).toThrow(ProtocolError);
    expect(st.panels).toEqual([]);
  });

  it("never puts the decision token (or any secret from the payload) in a page model, a message, a log or the page markup", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload({ authorizationCode: "SECRET_CODE_value", accessToken: "SECRET_ACCESS_value" }));
    expect(everything(st)).not.toMatch(new RegExp(`${TOKEN}|SECRET_CODE_value|SECRET_ACCESS_value`));
    st.panels[0]!.post(decide("approve", ["read"]));
    await answer;
    expect(everything(st)).not.toContain(TOKEN);
    expect(consentHtml(PAGE, st.panels[0]!.model)).not.toMatch(new RegExp(`${TOKEN}|consent-1234|SECRET_`));
    const { st: failed, consent: c2 } = rig({ noPage: true });
    await c2.present(payload());
    expect(everything(failed)).not.toContain(TOKEN);
  });
});

describe("several clients at once", () => {
  it("opens one page at a time and queues the rest, each answering only its own request", async () => {
    const { st, consent } = rig();
    const one = consent.present(payload());
    const two = consent.present(OTHER());
    expect(st.panels).toHaveLength(1); // no tab storm
    expect(consent.pending().map((p) => [p.client, p.open])).toEqual([["Acme Assistant", true], ["Other App", false]]);
    st.panels[0]!.post(decide("approve", ["read"]));
    expect(await one).toMatchObject({ consentId: "consent-1234", approve: true });
    await flush();
    expect(st.panels).toHaveLength(2);
    expect(st.panels[1]!.model.client).toBe("Other App");
    st.panels[0]!.post(decide("approve", ["read", "write"]), st.panels[1]!.token); // a click aimed at the other page's identity with the first page's closed gate
    expect(consent.pending()).toHaveLength(1);
    st.panels[1]!.post(decide("approve", ["write"]));
    expect(await two).toEqual({ consentId: "consent-5678", decisionToken: "OTHER_TOKEN_value", approve: true, scopes: ["write"] });
  });

  it("closing one page never approves another, and the next one opens", async () => {
    const { st, consent } = rig();
    const one = consent.present(payload());
    const two = consent.present(OTHER());
    st.panels[0]!.close();
    expect(await one).toMatchObject({ approve: false });
    await flush();
    expect(st.panels[1]!.model.client).toBe("Other App");
    expect(st.panels[1]!.closed).toBe(false);
    st.panels[1]!.post(decide("deny", []));
    expect(await two).toMatchObject({ approve: false });
  });

  it("a queued request that expires is denied without ever opening a page, and does not block the next", async () => {
    const { st, consent } = rig();
    const one = consent.present(payload({ expiresAtUnixMs: NOW + 120_000 }));
    const two = consent.present(OTHER());
    vi.advanceTimersByTime(60_001); // the queued one expires, the open one lives on
    expect(await two).toMatchObject({ consentId: "consent-5678", approve: false });
    expect(st.panels).toHaveLength(1);
    expect(consent.pending().map((p) => p.consentId)).toEqual(["consent-1234"]);
    st.panels[0]!.post(decide("deny", []));
    await one;
  });

  it("a failed page does not strand the queue: the next request still opens", async () => {
    const { st, consent } = rig({ failFirst: true });
    const one = consent.present(payload());
    const two = consent.present(OTHER());
    expect(await one).toMatchObject({ approve: false });
    await flush();
    expect(st.panels).toHaveLength(1);
    expect(st.panels[0]!.model.client).toBe("Other App");
    st.panels[0]!.post(decide("approve", ["read"]));
    expect(await two).toMatchObject({ approve: true });
  });

  it("refuses a repeated id without touching the first request", async () => {
    const { st, consent } = rig();
    const one = consent.present(payload());
    expect(await consent.present(payload())).toMatchObject({ approve: false });
    expect(st.panels[0]!.closed).toBe(false);
    st.panels[0]!.post(decide("approve", ["read"]));
    expect(await one).toMatchObject({ approve: true });
  });

  it("Review brings the open page to the front and never opens another", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload());
    void consent.present(OTHER());
    expect(consent.review("nope")).toBe(false);
    expect(consent.review("consent-5678")).toBe(true); // queued: the page that is open is revealed
    expect(consent.review("consent-1234")).toBe(true);
    expect(st.panels).toHaveLength(1);
    expect(st.panels[0]!.revealed).toBe(2);
    st.panels[0]!.close();
    expect(await answer).toMatchObject({ approve: false });
  });

  it("cancelAll denies every waiting request, queued or on screen, and closes the page", async () => {
    const { st, consent } = rig();
    const one = consent.present(payload());
    const two = consent.present(OTHER());
    consent.cancelAll("host lost");
    expect(await one).toMatchObject({ approve: false });
    expect(await two).toMatchObject({ approve: false });
    expect(st.panels).toHaveLength(1);
    expect(st.panels[0]!.closed).toBe(true);
    expect(consent.pending()).toEqual([]);
  });
});

describe("consent gate", () => {
  const req = parseConsentRequest(payload());
  it("is closed after it settles and accepts nothing from an unbound page", () => {
    const gate = new ConsentGate(req, () => "ok");
    const panel = {};
    expect(gate.accept(panel, decide("deny", []))).toBeUndefined(); // not bound yet
    gate.bind(panel);
    gate.close();
    expect(gate.accept(panel, decide("approve", ["read"]))).toBeUndefined();
  });
  it("answers once", () => {
    const gate = new ConsentGate(req, () => "ok");
    const panel = {};
    gate.bind(panel);
    expect(gate.accept(panel, decide("approve", ["write", "read"]))).toEqual({ approve: true, scopes: ["read", "write"] });
    expect(gate.accept(panel, decide("deny", []))).toBeUndefined();
  });
});

describe("consent page", () => {
  const model = (over: Record<string, unknown> = {}): ConsentModel => consentModel(parseConsentRequest(payload(over)), { workspace: "proj", remote: "local" }, NOW);

  it("has a strict CSP, one nonce script, no inline handlers or styles, and the sentence that this is not a website sign-in", () => {
    const html = consentHtml(PAGE, model());
    expect(html).toContain(`default-src 'none'`);
    expect(html).toContain(`script-src 'nonce-NONCE123'`);
    expect(html).not.toContain("unsafe-inline");
    expect(html.match(/<script(?![^>]*application\/json)/g)).toHaveLength(1); // the only executable script; the translation table is inert JSON data
    expect(html).toContain('<script nonce="NONCE123" type="module" src="x.js"></script>');
    expect(shellOf(html)).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    const v = modelOf(html);
    expect(v.lead).toContain("It does not sign you in to any website.");
    expect(v.lead).toContain("This allows an MCP client to use CodeMCP tools in this workspace.");
    expect(said(html)).toContain("Verified document at acme.example");
    expect(offered(v)).toEqual(["approve", "deny"]);
  });

  it("shows markup, bidi and control characters in a client name as inert plain text", () => {
    const hostile = "<img src=x onerror=alert(1)>\u202eevil\u0007 \"quoted\"";
    const m = model({ client: { ...CONSENT.client, display: hostile, host: "<b>h</b>" } });
    const html = consentHtml(PAGE, m);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("\u202e");
    expect(html).not.toContain("\u0007");
    expect(said(html)).toContain("<img src=x onerror=alert(1)>"); // inert text in the model
    expect(said(html)).toContain("⟦U+202E⟧");
    expect(said(html)).toContain("⟦U+0007⟧");
    expect(m.title).not.toContain("\u202e");
  });

  it("states the redirect address and host prominently and warns for a loopback redirect", () => {
    const loop = consentHtml(PAGE, model({ redirectUri: "http://127.0.0.1:5555/cb", redirectHost: "127.0.0.1", redirectLoopback: true }));
    const facts = modelOf(loop).sections.flatMap((x) => (x.kind === "facts" ? x.facts : []));
    expect(facts).toContainEqual({ label: "Redirect address", value: "http://127.0.0.1:5555/cb", strong: true });
    expect(facts).toContainEqual({ label: "Redirect host", value: "127.0.0.1", strong: true });
    expect(modelOf(loop).sections).toContainEqual({ kind: "alert", role: "alert", text: expect.stringContaining("The response goes to an address on this machine") });
    expect(consentHtml(PAGE, model())).not.toContain("The response goes to an address on this machine");
  });

  it("labels each identity kind, and warns that a dynamic name is not verified", () => {
    expect(said(consentHtml(PAGE, model({ client: { ...CONSENT.client, identity: "dynamic" } })))).toMatch(/Unverified \(dynamic registration\)\. Anyone can register under any name/);
    expect(said(consentHtml(PAGE, model({ client: { ...CONSENT.client, identity: "known" } })))).toContain("Known client");
  });

  it("lists every offered permission, pre-checks what was asked for, never pre-checks control, and flags high risk", () => {
    const html = consentHtml(PAGE, model({ scopesRequested: ["read", "execute", "control"], scopesAllowed: ["read", "write", "execute", "network", "control"] }));
    const pick = modelOf(html).sections.find((x) => x.kind === "pick");
    const rows = pick?.kind === "pick" ? pick.rows : [];
    expect(rows.map((r) => [r.scope, r.checked, r.offered, r.requested])).toEqual([
      ["read", true, true, true], ["write", false, true, false], ["execute", true, true, true], ["network", false, true, false], ["control", false, true, true],
    ]);
    expect(rows.find((r) => r.scope === "control")?.high).toBe(true);
  });

  it("control grants every offered permission", () => {
    const req = parseConsentRequest(payload({ scopesRequested: ["read"], scopesAllowed: ["read", "write", "execute", "network", "control"] }));
    const gate = new ConsentGate(req, () => "ok");
    const panel = {};
    gate.bind(panel);
    expect(gate.accept(panel, decide("approve", ["control"]))).toEqual({ approve: true, scopes: ["read", "write", "execute", "network", "control"] });
  });

  it("refuses to offer Approve when nothing can be granted", () => {
    const html = consentHtml(PAGE, model({ scopesRequested: [], scopesAllowed: [] }));
    expect(said(html)).toContain("so it cannot be approved");
    expect(modelOf(html).sections.some((x) => x.kind === "pick")).toBe(false);
  });

  it("gives the page what it reads: the countdown time and the scope names", () => {
    const html = consentHtml(PAGE, model());
    expect(html).toContain(`data-page="oauth-consent"`);
    expect(modelOf(html).countdown?.expiresAtUnixMs).toBe(NOW + 60_000);
    const pick = modelOf(html).sections.find((x) => x.kind === "pick");
    expect(pick?.kind === "pick" ? pick.rows.map((r) => r.scope) : []).toContain("read");
  });
});
