// The translator behind `t()` of the host (`src/i18n.ts`) and of the Webview pages (`src/lib/i18n.ts`). It never imports `vscode` or
// the DOM, so it runs in the extension host, in a page and in unit tests.
//
// A catalog is a flat `{ "area.scope.slug": "Message with {name}" }` object (`l10n/en.json`, `l10n/vi.json`).
//  - Placeholders are named: `{name}` is replaced by `params.name`; an unknown name is left as written, so a wrong call stays visible.
//  - Plurals: a message with forms is stored as `key_one`, `key_other`, ... (the CLDR categories `zero one two few many other`) and
//    asked for as `key` with a numeric `count` parameter. The form comes from `Intl.PluralRules` of the catalog's language, so
//    English needs `_one` and `_other`, Vietnamese only `_other`.
//  - Lookup: the active catalog, then English, then the key itself.
export type Arg = string | number | boolean;
export type Params = Readonly<Record<string, Arg>>;
export type Catalog = Readonly<Record<string, string>>;
export type Translate = (key: string, params?: Params) => string;

/** The CLDR plural categories a catalog may spell as a key suffix. */
export const PLURAL_CATEGORIES = ["zero", "one", "two", "few", "many", "other"] as const;
export type PluralCategory = (typeof PLURAL_CATEGORIES)[number];

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Names of the placeholders of a message, in order of appearance (each once). */
export function placeholders(message: string): string[] {
  return [...new Set([...message.matchAll(PLACEHOLDER)].map((m) => m[1] as string))];
}

/** Replaces `{name}` by `params.name`; a name without a parameter stays as written. */
export function interpolate(message: string, params: Params | undefined): string {
  if (params === undefined || !message.includes("{")) return message;
  return message.replace(PLACEHOLDER, (whole, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : whole));
}

/** The string entries of untrusted JSON; anything else (a damaged file, a non-string value) is dropped, so it only means English. */
export function parseCatalog(raw: unknown): Catalog {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"));
}

/** The supported language a BCP 47 tag (`vi`, `vi-VN`, `vi_VN`) belongs to; English when none matches. */
export function pickLanguage(tag: string | undefined, supported: readonly string[]): string {
  const base = (tag ?? "").toLowerCase().split(/[-_]/)[0] ?? "";
  return supported.includes(base) ? base : "en";
}

interface Source {
  readonly catalog: Catalog;
  readonly plural: Intl.PluralRules;
}

const own = (catalog: Catalog, key: string): string | undefined => (Object.hasOwn(catalog, key) ? catalog[key] : undefined);

function find(source: Source, key: string, count: number | undefined): string | undefined {
  if (count !== undefined) {
    const form = own(source.catalog, `${key}_${source.plural.select(count)}`) ?? own(source.catalog, `${key}_other`);
    if (form !== undefined) return form;
  }
  return own(source.catalog, key);
}

/** A translator for `lang`: `catalog` is its messages, `fallback` the English ones (each plural-selected by its own language). */
export function createTranslator(options: { lang: string; catalog: Catalog; fallback: Catalog }): Translate {
  const sources: Source[] = [
    { catalog: options.catalog, plural: new Intl.PluralRules(options.lang) },
    { catalog: options.fallback, plural: new Intl.PluralRules("en") },
  ];
  return (key, params) => {
    const raw = params?.["count"];
    const count = typeof raw === "number" ? raw : undefined;
    for (const source of sources) {
      const message = find(source, key, count);
      if (message !== undefined) return interpolate(message, params);
    }
    return key;
  };
}
