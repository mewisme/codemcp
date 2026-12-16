import { afterEach, describe, expect, it } from "vitest";
import { resetL10n, setLanguage } from "../src/i18n.js";
import { codedText, parseCode, storageText } from "../src/ui/wire-text.js";

afterEach(() => resetL10n());

describe("wire text", () => {
  it("words a known code with its parameters and keeps the English sentence for an unknown one", () => {
    const c = { key: "web.signed_in_ok", params: { site: "ChatGPT" }, detail: "ChatGPT is signed in (server-proven)" };
    expect(codedText(c)).toBe("ChatGPT is signed in (server-proven)");
    setLanguage("vi");
    expect(codedText(c)).toBe("ChatGPT đã đăng nhập (đã được máy chủ xác nhận)");
    expect(codedText({ key: "web.from_the_future", params: {}, detail: "sent by a newer gateway" })).toBe("sent by a newer gateway");
    expect(codedText({ key: "", params: {}, detail: "an earlier gateway" })).toBe("an earlier gateway");
  });
  it("picks the wording of the terms grade and the connector setup of the backend", () => {
    const off = { label: "ChatGPT Web", host: "chatgpt.com", provider: "OpenAI" };
    expect(codedText({ key: "web.enabled_off", params: { ...off, terms: "prohibited" }, detail: "" })).toContain("which OpenAI's terms do not permit");
    expect(codedText({ key: "web.enabled_off", params: { ...off, terms: "permitted" }, detail: "" })).toContain("(they automate chatgpt.com; your decision)");
    const nf = (backend: string): string => codedText({ key: "web.connector_not_found", params: { name: "CodeMCP", site: "Claude", backend }, detail: "" });
    expect(nf("claude-web")).toContain("in Claude (Settings > Connectors; switch it on");
    expect(nf("gemini-web")).toContain("as a custom app in Gemini");
  });
  it("reads a code leniently and words a storage condition", () => {
    expect(parseCode({ key: 7, params: "x" })).toEqual({ key: "", params: {} });
    expect(parseCode({ key: "storage.newer", params: { schema: 3, nested: { a: 1 } } })).toEqual({ key: "storage.newer", params: { schema: "3" } });
    expect(storageText("disk full", undefined, undefined)).toBe("disk full");
    expect(storageText("x", "storage.newer", { schema: "3" })).toContain("(schema 3)");
  });
});
