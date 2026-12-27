import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetL10n, setLanguage } from "../src/i18n.js";
import { localTime } from "../src/ui/presentation/tokens-page.js";
import type { BearerData, BearerDraft } from "../src/ui/editors/kinds/bearer.js";
import { BearerForm, dateText, typedDate } from "../src/webview/editor/kinds/bearer.js";

// The CSP nonce is read from the document as soon as the page modules load.
vi.hoisted(() => { Object.assign(globalThis, { document: { querySelector: () => null, documentElement: { lang: "" } } }); });

const draft: BearerDraft = { name: "CI", scopes: ["read"], connections: ["local"], expiry: "24h", customAt: null };

describe("custom expiry input", () => {
  it("keeps a half-typed year on screen and follows a replaced draft", () => {
    const typed = typedDate("0002-03-04T05:06");
    expect(typed.ms).toBeNull();
    expect(dateText(typed, typed.ms)).toBe("0002-03-04T05:06");
    const host = new Date("2030-01-02T03:04").getTime();
    expect(dateText(typed, host)).toBe("2030-01-02T03:04");
    expect(dateText(typedDate("2031-05-06T07:08"), host)).toBe("2030-01-02T03:04");
  });
});
const data: BearerData = {
  existing: [], scopeOptions: [{ id: "read", label: "Read", high: false, ask: false }, { id: "write", label: "Write", high: true, ask: false }],
  limits: { local: ["read", "write"], remote: ["read"], named: ["read"] }, denied: [],
};
const draw = (errors: Record<string, string> = {}): string =>
  renderToStaticMarkup(React.createElement(BearerForm, { draft, data, errors, disabled: false, change: () => undefined, action: () => undefined }));

afterEach(() => resetL10n());

describe("the bearer token form", () => {
  it("offers every deep-link field in the reading order of its groups", () => {
    const html = draw();
    const order = ["name", "expiry", "connections", "scopes"].map((k) => html.indexOf(`data-field="${k}"`));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("puts each of the host's problems beside its field", () => {
    const html = draw({ name: "bad name", connections: "pick one" });
    expect(html.indexOf("bad name")).toBeLessThan(html.indexOf('data-field="expiry"'));
    expect(html.indexOf("pick one")).toBeLessThan(html.indexOf('data-field="scopes"'));
  });

  it("does not open an untouched new form with a name error", () => {
    const html = renderToStaticMarkup(React.createElement(BearerForm, { draft: { ...draft, name: "" }, data, errors: { name: "bad name" }, disabled: false, change: () => undefined, action: () => undefined }));
    expect(html).not.toContain("bad name");
    expect(html).toContain('aria-invalid="false"');
  });

  it("writes list dates in the display language", () => {
    const at = Date.UTC(2027, 0, 15, 12);
    setLanguage("vi");
    expect(localTime(at)).toBe(new Date(at).toLocaleString("vi", { dateStyle: "medium", timeStyle: "short" }));
  });
});
