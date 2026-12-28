// The third-party packages inside each shipped file, and the licence notices they require.
//  - bundle.mjs records the npm packages each bundler read, package.mjs adds the crates linked into the binaries, and the result
//    ships as extension/dist/components.json. Every entry carries the digest of its file, so a list cannot outlive its build.
//  - package.mjs writes extension/THIRD_PARTY_LICENSES.txt from the licence files of those packages.
//  - verify-vsix.mjs and verify-release-set.mjs check both with componentProblems; release.mjs builds the SBOM from the lists.
// A package is { type: "npm" | "cargo", name, version, license, repository?, firstParty? }.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LICENCE_FILE = /^((un)?licen[cs]es?|copying|notice|copyright)([._-].*)?$/i;
/** Rust targets of the VSIX targets. */
const TRIPLES = { "win32-x64": "x86_64-pc-windows-msvc", "win32-arm64": "aarch64-pc-windows-msvc", "linux-x64": "x86_64-unknown-linux-gnu", "linux-arm64": "aarch64-unknown-linux-gnu", "darwin-x64": "x86_64-apple-darwin", "darwin-arm64": "aarch64-apple-darwin" };

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const byName = (a, b) => (a.type + a.name < b.type + b.name ? -1 : a.type + a.name > b.type + b.name ? 1 : a.version.localeCompare(b.version));
const id = (p) => `${p.type} ${p.name}@${p.version}`;
const unique = (packages) => [...new Map(packages.map((p) => [id(p), p])).values()].sort(byName);
/** An SPDX expression; old manifests write "MIT/Apache-2.0" or { type: "MIT" }. */
const licenceOf = (l) => ((typeof l === "string" ? l : l?.type) ?? "").replace(/\s*\/\s*/g, " OR ");
const repositoryOf = (r) => { const url = typeof r === "string" ? r : r?.url; return url ? { repository: url } : {}; };

/** The packages a style sheet imports by name. Tailwind inlines them itself, so the bundler never lists them as modules. */
function importedStyles(file) {
  return [...readFileSync(file, "utf8").matchAll(/@import\s+(?:url\()?["']([^."'/][^"']*)["']/g)].filter(([, name]) => !/^[a-z]+:/i.test(name)).map(([, name]) => {
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      const candidate = join(dir, "node_modules", name);
      if (existsSync(join(dir, "node_modules", ...name.split("/").slice(0, name.startsWith("@") ? 2 : 1)))) return candidate;
      if (dir === dirname(dir)) throw new Error(`${file} imports ${name}, which is not installed`);
    }
  });
}

/** The npm packages the given module paths belong to, each with its directory. Paths outside node_modules are first-party source. */
export function npmPackages(modules) {
  const found = new Map();
  const paths = modules.map((m) => m.replace(/^\0/, "").replace(/[?#].*$/, ""));
  for (const module of [...paths, ...paths.filter((p) => p.endsWith(".css") && existsSync(p)).flatMap(importedStyles)]) {
    const path = module.replace(/\\/g, "/");
    const at = path.lastIndexOf("/node_modules/");
    if (at < 0) continue;
    const [scope, name] = path.slice(at + "/node_modules/".length).split("/");
    const dir = join(path.slice(0, at), "node_modules", ...(scope.startsWith("@") ? [scope, name] : [scope]));
    if (found.has(dir)) continue;
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    found.set(dir, { type: "npm", name: pkg.name, version: pkg.version, license: licenceOf(pkg.license), ...repositoryOf(pkg.repository), author: typeof pkg.author === "string" ? pkg.author : pkg.author?.name, dir });
  }
  return unique([...found.values()]);
}

/** The crates linked into the gateway and the native module of a VSIX target: their normal dependency closure. */
export function cargoPackages(target) {
  if (!TRIPLES[target]) throw new Error(`no Rust target is known for ${target}`);
  const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", TRIPLES[target]], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const closure = (name) => {
    const seen = new Set();
    const stack = [meta.packages.find((p) => p.name === name && !p.source).id];
    while (stack.length) {
      const next = stack.pop();
      if (seen.has(next)) continue;
      seen.add(next);
      for (const d of nodes.get(next)?.deps ?? []) if (d.dep_kinds.some((k) => k.kind === null)) stack.push(d.pkg);
    }
    return unique([...seen].map((x) => packages.get(x)).map((p) => ({ type: "cargo", name: p.name, version: p.version, license: licenceOf(p.license), ...repositoryOf(p.repository), ...(p.source ? {} : { firstParty: true }), author: p.authors.join(", "), dir: dirname(p.manifest_path) })));
  };
  return { gateway: closure("codemcp-gateway"), native: closure("codemcp-native-workspace") };
}

/** What components.json records of a package. */
export const publicPackage = (p) => ({ type: p.type, name: p.name, version: p.version, license: p.license, ...(p.repository ? { repository: p.repository } : {}), ...(p.firstParty ? { firstParty: true } : {}) });

const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;
const LLVM_EXCEPTION = `---- LLVM Exceptions to the Apache 2.0 License ----

As an exception, if, as a result of your compiling your source code, portions of this Software are embedded into an Object form of such source code, you may redistribute such embedded portions in such Object form without complying with the conditions of Sections 4(a), 4(b) and 4(d) of the License.

In addition, if you combine or link compiled forms of this Software with software that is licensed under the GPLv2 ("Combined Software") and if a court of competent jurisdiction determines that the patent provision (Section 3), the indemnity provision (Section 9) or other Section of the License conflicts with the conditions of the GPLv2, you may retroactively and prospectively choose to deem waived or otherwise exclude such Section(s) of the License, but only in their entirety and only with respect to the Combined Software.`;

const tidy = (text) => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/^\n+|\n+$/g, "");

/** The licence files of a package, including those of C and C++ sources it carries a few directories down. */
function licenceFiles(dir, depth = 3) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  return [
    ...entries.filter((e) => e.isFile() && LICENCE_FILE.test(e.name) && !/\.(rs|c|h|js|ts|json|py|go)$/i.test(e.name)).map((e) => tidy(readFileSync(join(dir, e.name), "utf8"))).filter((t) => t !== ""),
    ...(depth === 0 ? [] : entries.filter((e) => e.isDirectory() && !/^(node_modules|tests?|fuzz|benches|examples|target)$/.test(e.name)).flatMap((e) => licenceFiles(join(dir, e.name), depth - 1))),
  ];
}

/** The licence text of a package that ships none: the terms its manifest names, with the holders its manifest names. */
function standardText(p) {
  const holders = `Copyright (c) ${p.author || `the ${p.name} authors${p.repository ? ` (${p.repository})` : ""}`}`;
  if (/\bMIT\b/.test(p.license)) return `MIT License\n\n${holders}\n\n${MIT}`;
  if (/\bApache-2\.0\b/.test(p.license)) return `${holders}\n\n${tidy(readFileSync(join(root, "crates", "cf-tunnel", "UPSTREAM-LICENSE"), "utf8"))}${/LLVM-exception/.test(p.license) ? `\n\n${LLVM_EXCEPTION}` : ""}`;
  throw new Error(`${id(p)} (${p.license || "no licence named"}) ships no licence file; its notice must be added by hand`);
}

const RULE = "=".repeat(80);
/** THIRD_PARTY_LICENSES.txt: one line per third-party package naming its texts, then each distinct text once. */
export function licenceNotices(packages) {
  const numbers = new Map();
  const lines = unique(packages.filter((p) => !p.firstParty)).map((p) => {
    const own = licenceFiles(p.dir);
    const refs = [...new Set(own.length ? own : [standardText(p)])].map((text) => {
      if (!numbers.has(text)) numbers.set(text, numbers.size + 1);
      return `[${numbers.get(text)}]`;
    });
    return `${id(p)} | ${p.license || "see the text"} | ${p.repository ?? "-"} | ${refs.join(" ")}`;
  });
  return `Licences of the third-party packages compiled or bundled into this build of CodeMCP.
Each line names a package, its licence, its source and the numbers of the licence texts below.
Source that was copied into CodeMCP and changed is described in THIRD_PARTY_NOTICES.md.

${lines.join("\n")}

${[...numbers].map(([text, n]) => `${RULE}\n[${n}]\n${RULE}\n${text}\n`).join("\n")}`;
}

/** The packages THIRD_PARTY_LICENSES.txt covers: listed there, and every text they refer to is present and not empty. */
function covered(notices) {
  const parts = notices.replace(/\r\n/g, "\n").split(new RegExp(`^${RULE}\\n\\[(\\d+)\\]\\n${RULE}\\n`, "m"));
  const texts = new Set();
  for (let i = 1; i < parts.length; i += 2) if (parts[i + 1].trim() !== "") texts.add(parts[i]);
  const out = new Set();
  for (const line of parts[0].split("\n")) {
    const [name, , , refs] = line.split(" | ");
    const numbers = [...(refs ?? "").matchAll(/\[(\d+)\]/g)].map((m) => m[1]);
    if (numbers.length > 0 && numbers.every((n) => texts.has(n))) out.add(name);
  }
  return out;
}

const COMPONENTS = "extension/dist/components.json";
const LICENCES = "extension/THIRD_PARTY_LICENSES.txt";
/** Files built from packages: every bundle and every native binary. */
const BUILT = /^extension\/(dist\/.+\.(js|css)|bin\/[^/]+|native\/[^/]+\.node)$/;
/** Packages known to be in a file; without them its list was not made by a working bundler hook. */
const KNOWN = { "extension/dist/app/control-center.js": ["npm react", "npm radix-ui"], "extension/dist/app/assets/control-center.css": ["npm tailwindcss"], "extension/bin/codemcp-gateway": ["cargo tokio"] };

/** Reads the component lists of an opened VSIX: file name in the VSIX -> { sha256, packages }. */
export async function readComponents(zip) {
  const entry = zip.file(COMPONENTS);
  return entry ? JSON.parse(await entry.async("string")) : undefined;
}

/** What is wrong with the component lists and licence notices of an opened VSIX. */
export async function componentProblems(zip) {
  const components = await readComponents(zip);
  if (!components) return [`no ${COMPONENTS}`];
  const notices = zip.file(LICENCES);
  if (!notices) return [`no ${LICENCES}`];
  const have = covered(await notices.async("string"));
  const problems = [];
  const missing = new Set();
  for (const name of Object.keys(zip.files).filter((n) => BUILT.test(n))) {
    const entry = Object.hasOwn(components, name) ? components[name] : undefined;
    if (!entry) { problems.push(`${name} is not listed in ${basename(COMPONENTS)}`); continue; }
    if (entry.sha256 !== digest(await zip.files[name].async("nodebuffer"))) problems.push(`${name} is not the file ${basename(COMPONENTS)} describes`);
    for (const known of KNOWN[name.replace(/\.exe$/, "")] ?? []) if (!entry.packages.some((p) => `${p.type} ${p.name}` === known)) problems.push(`${name} does not list ${known}`);
    for (const p of entry.packages) if (!p.firstParty && !have.has(id(p))) missing.add(id(p));
  }
  for (const m of missing) problems.push(`${m} has no licence notice in ${basename(LICENCES)}`);
  return problems;
}

/** CycloneDX components for the packages of the given lists (one per VSIX). */
export function sbomComponents(lists) {
  return unique(lists.flatMap((l) => Object.values(l)).flatMap((x) => x.packages)).map((p) => ({
    type: "library", name: p.name, version: p.version, purl: `pkg:${p.type}/${p.name.replace(/^@/, "%40")}@${p.version}`,
    ...(p.license ? { licenses: [{ expression: p.license }] } : {}),
    scope: "required",
    ...(p.firstParty ? { properties: [{ name: "codemcp:first-party", value: "true" }] } : {}),
  }));
}

/** Packages of the lists that an SBOM lacks. */
export function sbomProblems(sbom, lists) {
  const purls = new Set((sbom.components ?? []).map((c) => c.purl));
  return sbomComponents(lists).filter((c) => !purls.has(c.purl)).map((c) => `${c.purl} is missing from the SBOM`);
}

/** Reads dist/components.json of a bundled extension directory. */
export function bundledComponents(extensionDir) {
  const file = join(extensionDir, "dist", "components.json");
  if (!existsSync(file)) throw new Error("no dist/components.json; run the bundle (pnpm build:ts) first");
  return JSON.parse(readFileSync(file, "utf8"));
}
