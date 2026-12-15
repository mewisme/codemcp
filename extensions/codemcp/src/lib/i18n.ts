// The page's translator: `t("web.scope.slug", { name })`. Both catalogs (`l10n/en.json`, `l10n/vi.json`) are bundled into the page,
// reduced to the `web.` keys by the build (vite.config.mts), and the language is the one the host put on `<html lang>`. See
// `src/i18n-core.ts` for the message format.
import en from "../../l10n/en.json";
import vi from "../../l10n/vi.json";
import { createTranslator, parseCatalog, pickLanguage, type Catalog, type Translate } from "../i18n-core.js";
import type { Messages } from "../i18n-messages.gen.js";

/** A message key of the Webview pages. */
export type WebKey = Extract<keyof Messages, `web.${string}`>;

const CATALOGS: Readonly<Record<string, Catalog>> = { en: parseCatalog(en), vi: parseCatalog(vi) };
const lang = pickLanguage(typeof document === "undefined" ? undefined : document.documentElement.lang, Object.keys(CATALOGS));
const translate: Translate = createTranslator({ lang, catalog: CATALOGS[lang] ?? {}, fallback: CATALOGS["en"] ?? {} });

/** Translates a message of the page. The key must be a string literal (checked by `scripts/check-l10n.mjs`); a message with a
 * plural form takes a numeric `count`. */
export function t<K extends WebKey>(key: K, ...params: Messages[K] extends undefined ? [] : [params: Messages[K]]): string {
  return translate(key, params[0] as Parameters<Translate>[1]);
}
