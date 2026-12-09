// Keeps the translations honest. English is the source language and the English sentence is the message key.
//  1. every `tr("...")` call in src/ and webview/ uses a plain string literal (so it can be extracted) and has an entry in
//     l10n/bundle.l10n.vi.json; the bundle has no entry that no call uses
//  2. the placeholders ({0}, {1}) of a translation are exactly those of its English message
//  3. package.nls.json has an entry for every %key% in package.json (and no unused one); every package.nls.<lang>.json has
//     exactly the keys of package.nls.json and the same placeholders
// usage: node scripts/check-l10n.mjs [--write]   (--write regenerates l10n/bundle.l10n.json, the English template)
import { readFileSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ext = join(root, "extensions", "codemcp");
const problems = [];

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

// A string literal as written in source: "..." or '...' with escapes.
const LIT = String.raw`"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'`;
const CALL = new RegExp(String.raw`(?<![\w.$])tr\(\s*(?:${LIT})`, "g");
const ANY = /(?<![\w.$])tr\(\s*(["'])?/g;
const unescape = (s) => JSON.parse(`"${s.replace(/\\'/g, "'").replace(/"/g, '\\"').replace(/\\\\"/g, '\\"')}"`);
const holes = (s) => [...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]).sort().join(",");

const used = new Map();
for (const file of [...walk(join(ext, "src")), ...walk(join(ext, "webview"))]) {
  if (file.endsWith("i18n.ts")) continue;
  const src = readFileSync(file, "utf8");
  const where = file.slice(root.length + 1).replace(/\\/g, "/");
  let literal = 0;
  for (const m of src.matchAll(CALL)) { used.set(unescape(m[1] ?? m[2]), where); literal++; }
  const all = [...src.matchAll(ANY)].filter((m) => !/^\s*(?:import|\/\/)/.test(src.slice(src.lastIndexOf("\n", m.index) + 1, m.index))).length;
  if (all !== literal) problems.push(`${where}: ${all - literal} tr() call(s) whose message is not a plain string literal`);
}

const bundle = (p) => JSON.parse(readFileSync(p, "utf8"));
const l10nDir = join(ext, "l10n");
const template = Object.fromEntries([...used.keys()].sort().map((k) => [k, k]));
if (process.argv.includes("--write")) writeFileSync(join(l10nDir, "bundle.l10n.json"), `${JSON.stringify(template, null, 2)}\n`);
for (const f of readdirSync(l10nDir).filter((f) => /^bundle\.l10n\.[\w-]+\.json$/.test(f))) {
  const b = bundle(join(l10nDir, f));
  for (const k of used.keys()) if (!(k in b)) problems.push(`${f}: missing "${k.slice(0, 70)}" (${used.get(k)})`);
  for (const [k, v] of Object.entries(b)) {
    if (!used.has(k)) problems.push(`${f}: unused entry "${k.slice(0, 70)}"`);
    else if (typeof v !== "string" || v.trim() === "") problems.push(`${f}: empty translation of "${k.slice(0, 70)}"`);
    else if (holes(v) !== holes(k)) problems.push(`${f}: placeholders differ in "${k.slice(0, 70)}"`);
  }
}

const pkg = readFileSync(join(ext, "package.json"), "utf8");
const en = bundle(join(ext, "package.nls.json"));
const keys = new Set([...pkg.matchAll(/"%([^%"]+)%"/g)].map((m) => m[1]));
for (const k of keys) if (!(k in en)) problems.push(`package.nls.json: missing key ${k}`);
for (const k of Object.keys(en)) if (!keys.has(k)) problems.push(`package.nls.json: unused key ${k}`);
for (const f of readdirSync(ext).filter((f) => /^package\.nls\.[\w-]+\.json$/.test(f))) {
  const b = bundle(join(ext, f));
  for (const k of Object.keys(en)) {
    if (!(k in b)) problems.push(`${f}: missing key ${k}`);
    else if (holes(b[k]) !== holes(en[k])) problems.push(`${f}: placeholders differ in ${k}`);
  }
  for (const k of Object.keys(b)) if (!(k in en)) problems.push(`${f}: unknown key ${k}`);
}

if (problems.length > 0) { console.error(problems.join("\n")); process.exit(1); }
console.log(`l10n ok: ${used.size} messages, ${Object.keys(en).length} manifest strings`);
