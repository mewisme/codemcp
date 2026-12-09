// The translations are a contract: no message without a Vietnamese entry, no stale entry, same placeholders.
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { format, installL10n, resetL10n, tr } from "../src/i18n.js";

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
  it("keeps every message and manifest string translated (scripts/check-l10n.mjs)", () => {
    expect(() => execFileSync(process.execPath, [join(repo, "scripts", "check-l10n.mjs")], { stdio: "pipe" })).not.toThrow();
  });
});
