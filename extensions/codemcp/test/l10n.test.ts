// The translations are a contract: no message without a Vietnamese entry, no stale entry, same placeholders.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { format, installL10n, resetL10n, tr } from "../src/i18n.js";
import { integrationStateWord } from "../src/ui/presentation/copy.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("l10n", () => {
  afterEach(() => resetL10n());
  it("returns English with placeholders filled when no translator is installed", () => {
    expect(tr("Hello {0}, {1}", "Mew", 3)).toBe("Hello Mew, 3");
    expect(format("a {5}", ["x"])).toBe("a {5}");
  });
  it("uses the installed translator", () => {
    installL10n((m, ...a) => format(m === "Save" ? "Lưu" : m, a), { Save: "Lưu" });
    expect(tr("Save")).toBe("Lưu");
    expect(tr("Cancel")).toBe("Cancel");
  });
  it("uses localized display words for known gateway state identifiers without hiding unknown values", () => {
    installL10n((message) => (message === "Running" ? "Đang chạy" : message === "Off" ? "Đã tắt" : message), {
      Running: "Đang chạy", Off: "Đã tắt",
    });
    expect(integrationStateWord("running")).toBe("Đang chạy");
    expect(integrationStateWord("disabled")).toBe("Đã tắt");
    expect(integrationStateWord("requires_user_action")).toBe("Needs your action");
    expect(integrationStateWord("new_future_state")).toBe("new future state");
  });

  it("keeps every message and manifest string translated (scripts/check-l10n.mjs)", () => {
    expect(() => execFileSync(process.execPath, [join(repo, "scripts", "check-l10n.mjs")], { stdio: "pipe" })).not.toThrow();
  });
  it("never uses Vietnamese UI literals as the canonical English message key", () => {
    const en = JSON.parse(readFileSync(join(repo, "extensions", "codemcp", "l10n", "bundle.l10n.json"), "utf8")) as Record<string, string>;
    expect(Object.keys(en).filter((k) => /[À-ỹĐđĂăÂâÊêÔôƠơƯư]/u.test(k))).toEqual([]);
  });

  it("translates the core Vietnamese interface without changing product names and protocol terms", () => {
    const vi = JSON.parse(readFileSync(join(repo, "extensions", "codemcp", "l10n", "bundle.l10n.vi.json"), "utf8")) as Record<string, string>;
    expect(vi["Runtimes & Assets"]).toBe("Runtime & Tài nguyên");
    expect(vi["Sign-in"]).toBe("Đăng nhập");
    expect(vi["Group"]).toBe("Nhóm");
    expect(vi["Description"]).toBe("Mô tả");
    expect(vi["Choosing Full Control asks you to confirm."]).toContain("xác nhận");
    expect(vi["ChatGPT Web"]).toBe("ChatGPT Web");
    expect(vi["OAuth"]).toBe("OAuth");
  });


});