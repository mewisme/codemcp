// Localization of everything the extension host shows: `t("area.scope.slug", { name })`. The messages live in `l10n/en.json` (source)
// and `l10n/vi.json`, both bundled into the extension, so a language never needs a file read; `src/i18n-core.ts` explains the
// message format (named placeholders, plural suffixes, fallback to English). Keys prefixed `web.` belong to the Webview pages
// (`src/lib/i18n.ts`) and are not available here. This module never imports `vscode`, so it also runs in unit tests, where no language
// is selected and English is returned.
import en from "../l10n/en.json";
import vi from "../l10n/vi.json";
import { createTranslator, parseCatalog, pickLanguage, type Catalog, type Translate } from "./i18n-core.js";
import type { Messages } from "./i18n-messages.gen.js";

export type { Arg, Catalog, Params } from "./i18n-core.js";
/** A message key of the host. */
export type Key = Exclude<keyof Messages, `web.${string}`>;

/** The languages that have a catalog; the first is the source language. */
export const LANGUAGES = ["en", "vi"] as const;
export type Language = (typeof LANGUAGES)[number];

const CATALOGS: Readonly<Record<Language, Catalog>> = { en: parseCatalog(en), vi: parseCatalog(vi) };

const make = (lang: Language): Translate => createTranslator({ lang, catalog: CATALOGS[lang], fallback: CATALOGS.en });

let language: Language = "en";
let translate: Translate = make(language);

/** The catalog of a language (read-only), for tools and tests. */
export const catalogOf = (lang: Language): Catalog => CATALOGS[lang];

/** Selects the language of a BCP 47 tag (`vi`, `vi-VN`); a language without a catalog selects English. Returns the language in use. */
export function setLanguage(tag: string | undefined): Language {
  language = pickLanguage(tag, LANGUAGES) as Language;
  translate = make(language);
  return language;
}

/** The language `t` answers in. */
export const currentLanguage = (): Language => language;

/** Test hook: back to English. */
export function resetL10n(): void {
  setLanguage("en");
}

/** Translates a message of the host. The key must be a string literal (checked by `scripts/check-l10n.mjs`); a message with a
 * plural form takes a numeric `count`. */
export function t<K extends Key>(key: K, ...params: Messages[K] extends undefined ? [] : [params: Messages[K]]): string {
  return translate(key, params[0] as Parameters<Translate>[1]);
}
