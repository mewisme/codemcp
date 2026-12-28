// The translations are a contract: every key in every catalog, the same placeholders, plural forms of the language, and a `t()` that
// resolves them the same way in the host and in the pages.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createTranslator, interpolate, parseCatalog, pickLanguage, placeholders } from "../src/i18n-core.js";
import { catalogOf, currentLanguage, resetL10n, setLanguage, t } from "../src/i18n.js";
import { integrationStateWord } from "../src/ui/presentation/copy.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("t()", () => {
  afterEach(() => resetL10n());
  it("answers in English with named placeholders filled when no language is selected", () => {
    expect(currentLanguage()).toBe("en");
    expect(t("common.loading")).toBe("Loading…");
    expect(t("ui.control_center.could_not_complete_that", { detail: "boom" })).toBe("Could not complete that: boom");
  });
  it("answers in Vietnamese after setLanguage and falls back to English for other languages", () => {
    expect(setLanguage("vi-VN")).toBe("vi");
    expect(t("common.loading")).toBe(catalogOf("vi")["common.loading"]);
    expect(t("common.loading")).not.toBe("Loading…");
    expect(setLanguage("fr")).toBe("en");
    expect(t("common.loading")).toBe("Loading…");
  });
  it("uses localized display words for known gateway state identifiers without hiding unknown values", () => {
    setLanguage("vi");
    expect(integrationStateWord("running")).toBe("Đang chạy");
    expect(integrationStateWord("new_future_state")).toBe("new future state");
  });
});

describe("translator core", () => {
  const en = parseCatalog({ "a.rows_one": "{count} row", "a.rows_other": "{count} rows", "a.hi": "Hi {name}", "a.only_en": "English only", "a.braces": "{ not a placeholder }" });
  const vi = parseCatalog({ "a.rows_other": "{count} dòng", "a.hi": "Chào {name}" });
  it("leaves an unknown placeholder as written and ignores inherited property names", () => {
    expect(interpolate("Hi {name} {missing} {constructor}", { name: "Mew" })).toBe("Hi Mew {missing} {constructor}");
    expect(interpolate("{ not a placeholder }", {})).toBe("{ not a placeholder }");
    expect(placeholders("{b} {a} {b}")).toEqual(["b", "a"]);
  });
  it("picks the plural form of the catalog's own language", () => {
    const tEn = createTranslator({ lang: "en", catalog: en, fallback: en });
    expect([0, 1, 2, 1.5].map((count) => tEn("a.rows", { count }))).toEqual(["0 rows", "1 row", "2 rows", "1.5 rows"]);
    const tVi = createTranslator({ lang: "vi", catalog: vi, fallback: en });
    expect([0, 1, 2].map((count) => tVi("a.rows", { count }))).toEqual(["0 dòng", "1 dòng", "2 dòng"]);
  });
  it("falls back to English per message, with English plural rules, and finally to the key", () => {
    const tVi = createTranslator({ lang: "vi", catalog: { "a.hi": "Chào {name}" }, fallback: en });
    expect(tVi("a.hi", { name: "Mew" })).toBe("Chào Mew");
    expect(tVi("a.only_en")).toBe("English only");
    expect(tVi("a.rows", { count: 1 })).toBe("1 row");
    expect(tVi("a.nothing")).toBe("a.nothing");
  });
  it("does not take a plural form for a non-numeric count and does not read inherited keys", () => {
    const tEn = createTranslator({ lang: "en", catalog: en, fallback: en });
    expect(tEn("a.rows", { count: "1" })).toBe("a.rows");
    expect(tEn("constructor")).toBe("constructor");
  });
  it("selects a language from a tag and drops damaged catalogs", () => {
    expect(["vi", "vi-VN", "vi_VN", "VI", "fr", "", undefined].map((tag) => pickLanguage(tag, ["en", "vi"]))).toEqual(["vi", "vi", "vi", "vi", "en", "en", "en"]);
    expect(parseCatalog({ a: "x", b: 1, c: null })).toEqual({ a: "x" });
    expect(parseCatalog([1])).toEqual({});
    expect(parseCatalog("nope")).toEqual({});
  });
});

describe("catalogs", () => {
  it("keeps every key translated with the same placeholders and plural forms (scripts/check-l10n.mjs)", () => {
    expect(() => execFileSync(process.execPath, [join(repo, "scripts", "check-l10n.mjs")], { stdio: "pipe" })).not.toThrow();
  });
  it("reports a translation that loses a placeholder, also the only one and one of a plural message", () => {
    const en = catalogOf("en");
    const vi = catalogOf("vi");
    const lone = Object.keys(en).find((k) => !/_(one|other)$/.test(k) && placeholders(en[k] as string).length === 1) as string;
    const plural = Object.keys(vi).find((k) => k.endsWith("_other") && placeholders(vi[k] as string).some((n) => n !== "count")) as string;
    const named = placeholders(vi[plural] as string).find((n) => n !== "count") as string;
    const dir = mkdtempSync(join(tmpdir(), "codemcp-l10n-"));
    const reported = (changed: Record<string, string>): string => {
      writeFileSync(join(dir, "en.json"), JSON.stringify(en));
      writeFileSync(join(dir, "vi.json"), JSON.stringify({ ...vi, ...changed }));
      const r = spawnSync(process.execPath, [join(repo, "scripts", "check-l10n.mjs"), "--catalogs", dir], { encoding: "utf8" });
      expect(r.error).toBeUndefined();
      return r.stderr.split("\n").filter((l) => l.includes("placeholders differ")).join("\n");
    };
    try {
      expect(reported({})).toBe("");
      expect(reported({ [lone]: "không còn gì" })).toContain(`placeholders differ in "${lone}"`);
      expect(reported({ [plural]: (vi[plural] as string).replaceAll(`{${named}}`, "") })).toContain(`placeholders differ in "${plural.slice(0, -"_other".length)}"`);
      expect(reported({ [plural]: (vi[plural] as string).replaceAll("{count}", "một") })).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("never uses Vietnamese UI literals in the English catalog", () => {
    const bad = Object.entries(catalogOf("en")).filter(([, v]) => /[À-ỹĐđĂăÂâÊêÔôƠơƯư]/u.test(v)).map(([k]) => k);
    expect(bad).toEqual([]);
  });
  it("translates the core Vietnamese interface without changing product names and protocol terms", () => {
    const vi = catalogOf("vi");
    const en = catalogOf("en");
    const of = (message: string): string => {
      const key = Object.keys(en).find((k) => en[k] === message);
      if (key === undefined) throw new Error(`no key for ${message}`);
      return vi[key] as string;
    };
    expect(of("Runtimes & Assets")).toBe("Runtime & Tài nguyên");
    expect(of("Sign out")).toBe("Đăng xuất");
    expect(of("Subagent")).toBe("Subagent");
    expect(of("OAuth")).toBe("OAuth");
  });

  it("keeps the glossary's technical terms in English in every Vietnamese string (docs/development/vietnamese-glossary.md)", () => {
    const banned = /không[ -]gian[ -]làm[ -]việc|vùng làm việc|điểm cuối|hồ sơ|mã thông báo|mã truy cập|tác nhân|tác tử|trình (soạn|chỉnh sửa)|môi trường (chạy|thực thi)|chương trình thời gian chạy|kho[áa] API|khả năng|máy chủ/iu;
    const manifest = JSON.parse(readFileSync(join(repo, "extensions", "codemcp", "package.nls.vi.json"), "utf8")) as Record<string, string>;
    const telegram = readFileSync(join(repo, "crates", "gateway", "locales", "vi.toml"), "utf8").split("\n");
    const strings: [string, string][] = [
      ...Object.entries(catalogOf("vi") as Record<string, string>),
      ...Object.entries(manifest),
      ...telegram.map((line, i): [string, string] => [`vi.toml:${i + 1}`, line]),
    ];
    expect(strings.filter(([, v]) => banned.test(v.normalize("NFC"))).map(([k]) => k)).toEqual([]);
  });

  it("names the Cloudflare channels the same way everywhere in Vietnamese", () => {
    const manifest = Object.values(JSON.parse(readFileSync(join(repo, "extensions", "codemcp", "package.nls.vi.json"), "utf8")) as Record<string, string>);
    const translated = /đường hầm (có tên|nhanh)|cloudflare (có tên|nhanh)/i;
    expect([...Object.values(catalogOf("vi")), ...manifest].filter((v) => translated.test(v as string))).toEqual([]);
  });

  it("does not call the Quick Tunnel development-only, in either language", () => {
    const manifests = ["package.nls.json", "package.nls.vi.json"].flatMap((f) => Object.values(JSON.parse(readFileSync(join(repo, "extensions", "codemcp", f), "utf8")) as Record<string, string>));
    const all = [...Object.values(catalogOf("en")), ...Object.values(catalogOf("vi")), ...manifests] as string[];
    expect(all.filter((v) => /quick/i.test(v) && /for development|development only|để phát triển|cho phát triển/i.test(v))).toEqual([]);
  });
});
