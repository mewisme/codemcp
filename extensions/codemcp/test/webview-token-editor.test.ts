import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetL10n, setLanguage } from "../src/i18n.js";
import { localTime } from "../src/ui/presentation/tokens-page.js";
import type { TokenEditorModel } from "../src/ui/presentation/tokens-page.js";
import { TokenEditorBlock } from "../src/webview/control-center/token-editor.js";

// The CSP nonce is read from the document as soon as the page modules load.
vi.hoisted(() => { Object.assign(globalThis, { document: { querySelector: () => null, documentElement: { lang: "" } } }); });

const model = (over: Partial<TokenEditorModel> = {}): TokenEditorModel => ({
  key: `k${Math.random()}`, attempt: 0, name: "CI", scopes: ["read"], connections: ["local"],
  scopeOptions: [{ id: "read", label: "Read", high: false, ask: false }, { id: "write", label: "Write", high: true, ask: false }],
  limits: { local: ["read", "write"], remote: ["read"], named: ["read"] }, denied: [], ...over,
});
const draw = (m: TokenEditorModel): string => renderToStaticMarkup(React.createElement(TokenEditorBlock, { editor: m }));
/** The opening tag of the control with this data-key. */
const tag = (html: string, key: string): string => html.match(new RegExp(`<[^>]*data-key="${key}"[^>]*>`))![0];

afterEach(() => resetL10n());

describe("the bearer token form", () => {
  it("spans the content area and follows the keyboard order of its groups", () => {
    const html = draw(model());
    expect(html).not.toContain("cc-reading");
    const order = ["name", "expiry", "connection:local", "scope:read", "cancel", "submit"].map((k) => html.indexOf(`data-key="tokenEditor:${k}"`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
  });

  it("puts each problem beside its field and keeps Save disabled", () => {
    const html = draw(model({ name: "", connections: [] }));
    expect(html.indexOf('id="token-name-problem"')).toBeLessThan(html.indexOf('data-key="tokenEditor:expiry"'));
    expect(html.indexOf('id="token-connection-problem"')).toBeLessThan(html.indexOf('data-key="tokenEditor:scope:read"'));
    expect(tag(html, "tokenEditor:submit")).toContain('disabled=""');
    expect(tag(draw(model()), "tokenEditor:submit")).not.toContain('disabled=""');
  });

  it("blocks rights the connection and policy leave nothing of", () => {
    const html = draw(model({ denied: ["read"] }));
    expect(tag(html, "tokenEditor:submit")).toContain('disabled=""');
    expect(html).toContain("text-destructive");
  });

  it("writes list and form dates in the display language", () => {
    const at = Date.UTC(2027, 0, 15, 12);
    setLanguage("vi");
    expect(localTime(at)).toBe(new Date(at).toLocaleString("vi", { dateStyle: "medium", timeStyle: "short" }));
  });
});
