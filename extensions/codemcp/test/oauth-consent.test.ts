import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { ConsentGate, OAuthConsent, consentHtml, consentModel, nativeReview, type ConsentModel, type ConsentUi, type NativeAsk } from "../src/ui/oauth-consent.js";
import { parseConsentRequest } from "../src/ui/oauth.js";
import { CONSENT } from "./support/oauth.js";

const NOW = 1_000_000;
const TOKEN = CONSENT.decisionToken;
const payload = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...CONSENT, expiresAtUnixMs: NOW + 60_000, ...over });
const PAGE = { cspSource: "vscode-resource:", css: "x.css", js: "x.js", nonce: "NONCE123" };

interface Panel { token: object; model: ConsentModel; closed: boolean; post(raw: unknown, from?: object): void; close(): void }

/** Test double for the editor: records every notification, page and message so the properties below can be asserted on all of them. */
function rig(over: { current?: () => boolean; noPage?: boolean } = {}) {
  const st = {
    notes: [] as { text: string; resolve(v: "review" | "deny" | undefined): void }[], panels: [] as Panel[], informs: [] as string[], logs: [] as string[], asked: [] as string[],
    current: true, choose: undefined as ((title: string, detail: string, buttons: string[]) => string | undefined) | undefined, confirm: true,
  };
  const ask: NativeAsk = {
    choose: async (title, detail, buttons) => { st.asked.push(`${title}\n${detail}`); return st.choose?.(title, detail, buttons); },
    confirm: async (title, detail) => { st.asked.push(`${title}\n${detail}`); return st.confirm; },
  };
  const ui: ConsentUi = {
    notify: (text) => new Promise((resolve) => { st.notes.push({ text, resolve }); }),
    openDetail: (model, onMessage, signal) => {
      if (over.noPage) throw new Error("webview unavailable");
      let end!: () => void;
      const closed = new Promise<void>((r) => { end = r; });
      const panel: Panel = { token: {}, model, closed: false, post: (raw, from) => onMessage(from ?? panel.token, raw), close: () => { panel.closed = true; end(); } };
      signal.addEventListener("abort", panel.close, { once: true });
      st.panels.push(panel);
      return { panel: panel.token, closed };
    },
    ask,
    inform: (t) => st.informs.push(t),
  };
  const consent = new OAuthConsent({ now: () => Date.now(), ui, current: () => (over.current ? over.current() : st.current), where: () => ({ workspace: "proj", remote: "local" }), log: (l) => st.logs.push(l) });
  return { st, consent };
}
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const decide = (choice: string, scopes: string[]): unknown => ({ type: "decide", choice, scopes });
const everything = (st: ReturnType<typeof rig>["st"]): string => JSON.stringify([st.notes.map((n) => n.text), st.panels.map((p) => p.model), st.informs, st.logs, st.asked]);

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe("consent flow", () => {
  it("shows a notification first, opens the page on Review and approves exactly the checked scopes, echoing the ids", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload());
    expect(st.notes.map((n) => n.text)).toEqual(["Acme Assistant wants to connect to this workspace"].map((t) => `${t}`));
    expect(st.panels).toHaveLength(0);
    st.notes[0]!.resolve("review");
    await flush();
    expect(st.panels).toHaveLength(1);
    expect(st.panels[0]!.model.scopes.map((s) => [s.scope, s.checked])).toEqual([["read", true], ["write", true], ["control", false]]);
    st.panels[0]!.post(decide("approve", ["write"]));
    expect(await answer).toEqual({ consentId: "consent-1234", decisionToken: TOKEN, approve: true, scopes: ["write"] });
    expect(st.panels[0]!.closed).toBe(true);
    expect(consent.pending()).toEqual([]);
  });

  it("denies from the page, from the notification, on dismissal, on closing the page and on expiry", async () => {
    const a = rig();
    const p1 = a.consent.present(payload());
    a.st.notes[0]!.resolve("review"); await flush();
    a.st.panels[0]!.post(decide("deny", []));
    expect(await p1).toMatchObject({ approve: false, scopes: [] });

    const b = rig();
    const p2 = b.consent.present(payload());
    b.st.notes[0]!.resolve("deny");
    expect(await p2).toMatchObject({ approve: false });

    const c = rig();
    const p3 = c.consent.present(payload());
    c.st.notes[0]!.resolve(undefined);
    expect(await p3).toMatchObject({ approve: false });

    const d = rig();
    const p4 = d.consent.present(payload());
    d.st.notes[0]!.resolve("review"); await flush();
    d.st.panels[0]!.close();
    expect(await p4).toMatchObject({ approve: false });

    const e = rig();
    const p5 = e.consent.present(payload());
    e.st.notes[0]!.resolve("review"); await flush();
    vi.advanceTimersByTime(60_001);
    expect(await p5).toMatchObject({ approve: false, scopes: [] });
    expect(e.st.panels[0]!.closed).toBe(true);
  });

  it("times out to a denial even if the notification was never touched", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload());
    vi.advanceTimersByTime(60_001);
    expect(await answer).toMatchObject({ approve: false });
    st.notes[0]!.resolve("review"); await flush();
    expect(st.panels).toHaveLength(0); // a late Review opens nothing
  });

  it("ignores a forged message, a message from another page, extra fields, unknown or empty scopes and a second answer", async () => {
    const { st, consent } = rig();
    let settled = false;
    const answer = consent.present(payload()).then((a) => { settled = true; return a; });
    st.notes[0]!.resolve("review"); await flush();
    const page = st.panels[0]!;
    page.post(decide("approve", ["read"]), {}); // not the page opened for this request
    page.post({ type: "decide", choice: "approve", scopes: ["read"], extra: 1 });
    page.post({ type: "decide", choice: "approve" });
    page.post({ type: "decide", choice: "approve", scopes: [] });
    page.post(decide("approve", ["read", "execute"])); // execute was never requested
    page.post(decide("approve", ["read", "read"]));
    page.post(decide("grantAll", ["read"]));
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
    st.notes[0]!.resolve("review"); await flush();
    expect(st.panels[0]!.model.scopes.map((s) => [s.scope, s.offered])).toEqual([["read", true], ["write", true]]);
    st.panels[0]!.post(decide("approve", ["execute"]));
    st.panels[0]!.post(decide("approve", ["write"]));
    expect(await answer).toMatchObject({ approve: true, scopes: ["write"] });
  });

  it("denies and says why when the active workspace changed before Approve", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload());
    st.notes[0]!.resolve("review"); await flush();
    st.current = false;
    st.panels[0]!.post(decide("approve", ["read"]));
    expect(await answer).toMatchObject({ approve: false, scopes: [] });
    expect(st.informs.join(" ")).toMatch(/active workspace changed/);
  });

  it("denies and says why when it expired before Approve was pressed", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload());
    st.notes[0]!.resolve("review"); await flush();
    vi.setSystemTime(NOW + 60_000); // the clock moved but the timer has not fired yet
    st.panels[0]!.post(decide("approve", ["read"]));
    expect(await answer).toMatchObject({ approve: false });
    expect(st.informs.join(" ")).toMatch(/expired/);
  });

  it("shows nothing for a request that is not this window's (wrong window) or already expired", async () => {
    const a = rig({ current: () => false });
    expect(await a.consent.present(payload())).toMatchObject({ approve: false });
    expect(a.st.notes).toEqual([]);
    const b = rig();
    expect(await b.consent.present(payload({ expiresAtUnixMs: NOW - 1 }))).toMatchObject({ approve: false });
    expect(b.st.notes).toEqual([]);
  });

  it("keeps two simultaneous requests independent, and refuses a repeated id", async () => {
    const { st, consent } = rig();
    const one = consent.present(payload());
    const two = consent.present(payload({ consentId: "consent-5678", decisionToken: "OTHER_TOKEN_value", client: { ...CONSENT.client, display: "Other App" } }));
    expect(consent.pending().map((p) => p.client)).toEqual(["Acme Assistant", "Other App"]);
    expect(await consent.present(payload())).toMatchObject({ approve: false }); // same id again
    expect(consent.review("consent-5678")).toBe(true);
    await flush();
    expect(st.panels).toHaveLength(1);
    expect(st.panels[0]!.model.client).toBe("Other App");
    st.panels[0]!.post(decide("approve", ["read"]));
    expect(await two).toEqual({ consentId: "consent-5678", decisionToken: "OTHER_TOKEN_value", approve: true, scopes: ["read"] });
    expect(consent.pending().map((p) => p.consentId)).toEqual(["consent-1234"]);
    st.notes[0]!.resolve("deny");
    expect(await one).toMatchObject({ consentId: "consent-1234", approve: false });
  });

  it("lets Review be opened later from the command when the notification went away", async () => {
    const { st, consent } = rig();
    const answer = consent.present(payload());
    expect(consent.review("nope")).toBe(false);
    expect(consent.review("consent-1234")).toBe(true);
    expect(consent.review("consent-1234")).toBe(true); // a second click does not open a second page
    await flush();
    expect(st.panels).toHaveLength(1);
    st.panels[0]!.close();
    expect(await answer).toMatchObject({ approve: false });
  });

  it("rejects a payload it cannot read, so the gateway sees an error (a denial) and nothing is shown", () => {
    const { st, consent } = rig();
    expect(() => consent.present({ ...payload(), scopesRequested: 5 })).toThrow(ProtocolError);
    expect(st.notes).toEqual([]);
  });

  it("falls back to Quick Picks with the same facts and a confirm step when the page cannot open", async () => {
    const { st, consent } = rig({ noPage: true });
    st.choose = (_t, _d, buttons) => buttons[1];
    const answer = consent.present(payload());
    st.notes[0]!.resolve("review"); await flush();
    expect(await answer).toEqual({ consentId: "consent-1234", decisionToken: TOKEN, approve: true, scopes: ["read", "write"] });
    expect(st.asked[0]).toMatch(/Redirect address: https:\/\/acme\.example\/callback/);
    expect(st.asked[0]).toMatch(/Control \(high risk\)/);
    expect(st.asked).toHaveLength(2);
  });

  it("denies in the fallback unless the person approves and then confirms", async () => {
    for (const [pick, confirm] of [["Deny", true], [undefined, true], ["Approve read, write", false]] as const) {
      const { st, consent } = rig({ noPage: true });
      st.choose = () => pick;
      st.confirm = confirm;
      const answer = consent.present(payload());
      st.notes[0]!.resolve("review"); await flush();
      expect(await answer, `${String(pick)}/${confirm}`).toMatchObject({ approve: false, scopes: [] });
    }
  });

  it("denies a fallback approval when the workspace changed while the Quick Pick was open", async () => {
    const { st, consent } = rig({ noPage: true });
    st.choose = (_t, _d, b) => { st.current = false; return b[1]; };
    const answer = consent.present(payload());
    st.notes[0]!.resolve("review"); await flush();
    expect(await answer).toMatchObject({ approve: false });
    expect(st.informs.join(" ")).toMatch(/workspace changed/);
  });

  it("never puts the decision token (or any secret from the payload) in a notification, a page model, a message, a log or a Quick Pick", async () => {
    const { st, consent } = rig({ noPage: false });
    const answer = consent.present(payload({ authorizationCode: "SECRET_CODE_value", accessToken: "SECRET_ACCESS_value" }));
    st.notes[0]!.resolve("review"); await flush();
    expect(everything(st)).not.toMatch(new RegExp(`${TOKEN}|SECRET_CODE_value|SECRET_ACCESS_value`));
    st.panels[0]!.post(decide("approve", ["read"]));
    await answer;
    expect(everything(st)).not.toContain(TOKEN);
    const html = consentHtml(PAGE, st.panels[0]!.model);
    expect(html).not.toMatch(new RegExp(`${TOKEN}|consent-1234|SECRET_`));
    const { st: fb, consent: c2 } = rig({ noPage: true });
    fb.choose = (_t, _d, b) => b[0];
    const a2 = c2.present(payload());
    fb.notes[0]!.resolve("review"); await flush();
    await a2;
    expect(everything(fb)).not.toContain(TOKEN);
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
    expect(html).toContain(`<script nonce="NONCE123" src="x.js"></script>`);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).toContain("It does not sign you in to any website.");
    expect(html).toContain("This allows an MCP client to use CodeMCP tools in this workspace.");
    expect(html).toContain("Verified document at acme.example");
    expect(html).toMatch(/<button type="button" class="secondary" data-choice="deny" autofocus>Deny<\/button>/);
  });

  it("shows markup, bidi and control characters in a client name as inert plain text", () => {
    const hostile = "<img src=x onerror=alert(1)>\u202eevil\u0007 \"quoted\"";
    const m = model({ client: { ...CONSENT.client, display: hostile, host: "<b>h</b>" } });
    const html = consentHtml(PAGE, m);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("\u202e");
    expect(html).not.toContain("\u0007");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("⟦U+202E⟧");
    expect(html).toContain("⟦U+0007⟧");
    expect(m.title).not.toContain("\u202e");
  });

  it("states the redirect address and host prominently and warns for a loopback redirect", () => {
    const loop = consentHtml(PAGE, model({ redirectUri: "http://127.0.0.1:5555/cb", redirectHost: "127.0.0.1", redirectLoopback: true }));
    expect(loop).toContain("<strong>http://127.0.0.1:5555/cb</strong>");
    expect(loop).toContain("<strong>127.0.0.1</strong>");
    expect(loop).toMatch(/class="warn" role="alert">The response goes to an address on this machine/);
    expect(consentHtml(PAGE, model())).not.toContain("The response goes to an address on this machine");
  });

  it("labels each identity kind, and warns that a dynamic name is not verified", () => {
    expect(consentHtml(PAGE, model({ client: { ...CONSENT.client, identity: "dynamic" } }))).toMatch(/Unverified \(dynamic registration\)\. Anyone can register under any name/);
    expect(consentHtml(PAGE, model({ client: { ...CONSENT.client, identity: "known" } }))).toContain("Known client");
  });

  it("lists every offered permission, pre-checks what was asked for, never pre-checks control, and flags high risk", () => {
    const html = consentHtml(PAGE, model({ scopesRequested: ["read", "execute", "control"], scopesAllowed: ["read", "write", "execute", "network", "control"] }));
    expect(html).toMatch(/data-scope="read" checked>/);
    expect(html).toMatch(/data-scope="write">/);
    expect(html).toMatch(/data-scope="execute" checked>/);
    expect(html).toMatch(/data-scope="network">/);
    expect(html).toMatch(/data-scope="control">/);
    expect(html).not.toContain("disabled");
    expect(html.match(/Asked for by the client/g)).toHaveLength(3);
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
    expect(html).toContain("so it cannot be approved");
    expect(html).not.toContain('type="checkbox"');
  });

  it("gives the page what its script reads: the countdown time and the scope names", () => {
    const html = consentHtml(PAGE, model());
    expect(html).toContain(`data-page="oauth-consent"`);
    expect(html).toContain(`data-expires="${NOW + 60_000}"`);
    expect(html).toContain('id="approve"');
  });
});

describe("native review", () => {
  it("has no choice to approve when nothing is pre-checked", async () => {
    const m = consentModel(parseConsentRequest(payload({ scopesRequested: ["control"], scopesAllowed: ["control"] })), { workspace: "p", remote: "local" }, NOW);
    expect(await nativeReview({ choose: async () => "Approve control", confirm: async () => true }, m)).toBeUndefined();
  });
});
