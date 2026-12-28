// Keeps the translations honest. Every UI text is a key of the flat catalogs extensions/codemcp/l10n/{en,vi}.json (en is the source),
// read with `t("area.scope.slug", { name })` (src/i18n.ts for the host, src/lib/i18n.ts for the Webview pages, keys `web.*`).
//  1. every `t(...)` call uses a string-literal key that exists in en.json (a key with plural forms is called by its base name and
//     passes `count`); en.json has no key that no call uses; a Webview file only uses `web.*` keys and a host file never does
//  2. every other catalog has exactly the keys of en.json; the placeholders ({name}) of a translation are those of the English
//     message; plural forms are exactly the CLDR categories of the language (Intl.PluralRules); no empty translation
//  3. the catalogs are sorted by key and src/i18n-messages.gen.ts (the typed key -> parameters table) is up to date
//  4. package.nls.json has an entry for every %key% in package.json (and no unused one); every package.nls.<lang>.json has
//     exactly the keys of package.nls.json and the same placeholders
// usage: node scripts/check-l10n.mjs [--write]   (--write sorts the catalogs and regenerates src/i18n-messages.gen.ts)
//        node scripts/check-l10n.mjs --catalogs <dir>   checks the catalogs of another directory and writes nothing (for tests)
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ext = join(root, "extensions", "codemcp");
const other = process.argv.includes("--catalogs") ? process.argv[process.argv.indexOf("--catalogs") + 1] : undefined;
const write = other === undefined && process.argv.includes("--write");
const problems = [];

const PLURAL = ["zero", "one", "two", "few", "many", "other"];
const FORM = new RegExp(`^(.+)_(${PLURAL.join("|")})$`);
const KEY = /^[a-z0-9_]+(\.[a-z0-9_]+)+$/;
const names = (s) => [...new Set([...s.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]))].sort();
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

// ---- 1. the catalogs
const l10nDir = other === undefined ? join(ext, "l10n") : resolve(other);
const langs = readdirSync(l10nDir).filter((f) => /^[a-z]{2,3}\.json$/.test(f)).map((f) => f.slice(0, -5));
if (!langs.includes("en")) problems.push("l10n/en.json is missing");
const catalogs = {};
for (const lang of langs) {
  const file = join(l10nDir, `${lang}.json`);
  let raw = readJson(file);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) { problems.push(`${lang}.json: not an object`); raw = {}; }
  const sorted = Object.fromEntries(Object.entries(raw).sort(([a], [b]) => cmp(a, b)));
  if (write) writeFileSync(file, `${JSON.stringify(sorted, null, 2)}\n`);
  else if (Object.keys(raw).join("\n") !== Object.keys(sorted).join("\n")) problems.push(`${lang}.json: keys are not sorted (node scripts/check-l10n.mjs --write)`);
  catalogs[lang] = sorted;
}

/** Logical messages of a catalog: base key -> { plural: Map(category -> text) | undefined, text }. */
function logical(lang, catalog) {
  const out = new Map();
  for (const [key, value] of Object.entries(catalog)) {
    if (!KEY.test(key)) problems.push(`${lang}.json: bad key "${key}" (lower-case dotted segments of [a-z0-9_])`);
    if (typeof value !== "string" || value.trim() === "") { problems.push(`${lang}.json: empty or non-string value of "${key}"`); continue; }
    const m = FORM.exec(key);
    if (m) {
      const entry = out.get(m[1]) ?? { forms: new Map() };
      if (entry.text !== undefined) problems.push(`${lang}.json: "${m[1]}" is both a message and a plural base`);
      entry.forms ??= new Map();
      entry.forms.set(m[2], value);
      out.set(m[1], entry);
    } else {
      if (out.has(key)) problems.push(`${lang}.json: "${key}" is both a message and a plural base`);
      out.set(key, { text: value });
    }
  }
  return out;
}
const messages = Object.fromEntries(Object.entries(catalogs).map(([lang, c]) => [lang, logical(lang, c)]));
const en = messages["en"] ?? new Map();
const texts = (entry) => (entry.forms ? [...entry.forms.values()] : [entry.text]);
const holes = (entry) => [...new Set(texts(entry).flatMap(names))].sort();

for (const [lang, msgs] of Object.entries(messages)) {
  const categories = new Intl.PluralRules(lang).resolvedOptions().pluralCategories.slice().sort().join(",");
  for (const [key, entry] of msgs) {
    if (entry.forms && [...entry.forms.keys()].sort().join(",") !== categories) problems.push(`${lang}.json: "${key}" needs the plural forms ${categories}, has ${[...entry.forms.keys()].sort().join(",")}`);
    if (lang === "en") continue;
    const source = en.get(key);
    if (source === undefined) { problems.push(`${lang}.json: unknown key "${key}"`); continue; }
    if (Boolean(source.forms) !== Boolean(entry.forms)) { problems.push(`${lang}.json: "${key}" is ${entry.forms ? "plural" : "plain"} here but not in en.json`); continue; }
    const want = holes(source);
    const got = holes(entry);
    // A plural form may leave the count out ("one row"), never another name.
    const kept = texts(entry).every((s) => want.every((n) => names(s).includes(n) || (entry.forms && n === "count")));
    if (!kept || got.some((n) => !want.includes(n))) problems.push(`${lang}.json: placeholders differ in "${key}" (en: ${want.join(",") || "none"}, ${lang}: ${got.join(",") || "none"})`);
  }
  if (lang !== "en") for (const key of en.keys()) if (!msgs.has(key)) problems.push(`${lang}.json: missing "${key}"`);
}

// ---- 2. the calls
function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") || p.endsWith(".tsx")) out.push(p);
  }
  return out;
}
const OWN = new Set(["i18n.ts", "i18n-core.ts", "i18n-messages.gen.ts", "lib/i18n.ts"]);
const isWeb = (r) => /^(webview|components|hooks|lib)\//.test(r);
const used = new Map();
const srcDir = join(ext, "src");
for (const file of walk(srcDir)) {
  const r = file.slice(srcDir.length + 1).replace(/\\/g, "/");
  if (OWN.has(r)) continue;
  const text = readFileSync(file, "utf8");
  if (!/\bt\(/.test(text)) continue;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let imported = false;
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && st.importClause?.namedBindings && ts.isNamedImports(st.importClause.namedBindings) && /(^|\/)i18n(\.js)?$/.test(st.moduleSpecifier.text)) {
      for (const e of st.importClause.namedBindings.elements) if (e.name.text === "t" && !e.propertyName) imported = true;
    }
  }
  if (!imported) continue;
  const visit = (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "t") {
      const [k, p] = n.arguments;
      const where = `${r}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
      if (!k || !(ts.isStringLiteral(k) || ts.isNoSubstitutionTemplateLiteral(k))) problems.push(`${where}: t() key is not a plain string literal`);
      else {
        const key = k.text;
        const entry = used.get(key) ?? { where, count: false };
        used.set(key, entry);
        if (isWeb(r) !== key.startsWith("web.")) problems.push(`${where}: "${key}" ${isWeb(r) ? "must" : "must not"} be a web.* key here`);
        const msg = en.get(key);
        if (msg === undefined) problems.push(`${where}: unknown key "${key}"`);
        else if (msg.forms && p && ts.isObjectLiteralExpression(p) && !p.properties.some((x) => !ts.isSpreadAssignment(x) && x.name?.getText(sf) === "count")) problems.push(`${where}: "${key}" has plural forms and needs a numeric count`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
for (const key of en.keys()) if (!used.has(key)) problems.push(`en.json: unused key "${key}"`);

// ---- 3. the typed table
const ARG = "Arg";
const lines = ["// Generated by `node scripts/check-l10n.mjs --write` from l10n/en.json: message key -> its parameters. Do not edit.",
  `import type { Arg } from "./i18n-core.js";`, "", "export interface Messages {"];
for (const key of [...en.keys()].sort(cmp)) {
  const entry = en.get(key);
  const params = holes(entry).map((n) => `${n}: ${entry.forms && n === "count" ? "number" : ARG}`);
  if (entry.forms && !holes(entry).includes("count")) params.push("count: number");
  params.sort(cmp);
  lines.push(`  ${JSON.stringify(key)}: ${params.length === 0 ? "undefined" : `{ ${params.join("; ")} }`};`);
}
lines.push("}", "");
const generated = lines.join("\n");
const genFile = join(srcDir, "i18n-messages.gen.ts");
if (write) writeFileSync(genFile, generated);
else {
  let current = "";
  try { current = readFileSync(genFile, "utf8"); } catch { /* reported below */ }
  if (current.replace(/\r\n/g, "\n") !== generated) problems.push("src/i18n-messages.gen.ts is out of date (node scripts/check-l10n.mjs --write)");
}

// ---- 4. the manifest
const pkg = readFileSync(join(ext, "package.json"), "utf8");
const manifestEn = readJson(join(ext, "package.nls.json"));
const keys = new Set([...pkg.matchAll(/"%([^%"]+)%"/g)].map((m) => m[1]));
for (const k of keys) if (!(k in manifestEn)) problems.push(`package.nls.json: missing key ${k}`);
for (const k of Object.keys(manifestEn)) if (!keys.has(k)) problems.push(`package.nls.json: unused key ${k}`);
const holesOf = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
for (const f of readdirSync(ext).filter((f) => /^package\.nls\.[\w-]+\.json$/.test(f))) {
  const b = readJson(join(ext, f));
  for (const k of Object.keys(manifestEn)) {
    if (!(k in b)) problems.push(`${f}: missing key ${k}`);
    else if (holesOf(b[k]) !== holesOf(manifestEn[k])) problems.push(`${f}: placeholders differ in ${k}`);
  }
  for (const k of Object.keys(b)) if (!(k in manifestEn)) problems.push(`${f}: unknown key ${k}`);
}

if (problems.length > 0) { console.error(problems.join("\n")); process.exit(1); }
console.log(`l10n ok: ${en.size} messages in ${langs.join("+")}, ${Object.keys(manifestEn).length} manifest strings`);
