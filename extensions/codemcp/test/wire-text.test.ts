import { afterEach, describe, expect, it } from "vitest";
import { resetL10n, setLanguage } from "../src/i18n.js";
import { codedText, parseCode } from "../src/ui/wire-text.js";

afterEach(() => resetL10n());

describe("wire text", () => {
  it("words a known code with its parameters and keeps the English sentence for an unknown one", () => {
    expect(codedText({ key: "oauth.reachable_error", params: { error: "ETIMEDOUT-7" }, detail: "English" })).toContain("ETIMEDOUT-7");
    setLanguage("vi");
    expect(codedText({ key: "oauth.pkce", params: {}, detail: "S256 is advertised" })).toBe("S256 được công bố");
    for (const key of ["web.from_the_future", "", "toString"]) expect(codedText({ key, params: {}, detail: "sent by another gateway" }), key).toBe("sent by another gateway");
  });
  it("reads a code leniently", () => {
    expect(parseCode({ key: 7, params: "x" })).toEqual({ key: "", params: {} });
    expect(parseCode({ key: "oauth.issuer", params: { n: 3, nested: { a: 1 } } })).toEqual({ key: "oauth.issuer", params: { n: "3" } });
  });
});
