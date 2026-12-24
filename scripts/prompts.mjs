#!/usr/bin/env node
// Offline validator and generator of the model-facing prompt catalogue (`prompts/`).
//
//   node scripts/prompts.mjs check [--catalogue file.json] [--require-catalogue]   validate; fail when generated files are stale
//   node scripts/prompts.mjs generate                                              write prompts/manifest.json and the VS Code help bundle
//   node scripts/prompts.mjs stats [--json] [--catalogue file.json]                tool-description and guide size report
//
// No network, no Bun/Python, no shell on Markdown. The Rust crate `codemcp-prompts` embeds the same files at build time;
// `prompts/manifest.json` holds the digests both sides must agree on (a Rust test and a vitest test compare them).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

// CODEMCP_PROMPTS_ROOT lets the validator's own tests run it against a mutated copy of the tree.
const root = process.env.CODEMCP_PROMPTS_ROOT ? resolve(process.env.CODEMCP_PROMPTS_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), "..");
const promptsDir = join(root, "prompts");
const MANIFEST = join(promptsDir, "manifest.json");
const BUNDLE = join(root, "extensions", "codemcp", "src", "workspace", "prompt-bundle.generated.ts");

const GUIDE_KEYS = ["title", "summary", "tools", "guides", "template"];
const WORKFLOW_KEYS = ["title", "description", "tools", "arguments"];
// Public tools of code mode that are a facade of the gateway, not part of `--print-tools`.
const FACADE_TOOLS = new Set(["search"]);
const INSTRUCTIONS = ["code", "code_note", "common", "direct", "fanout"];
const GUIDE_VARIABLES = ["trusted", "location", "nativeLoaded", "artifacts", "pythonReady", "python", "bunReady", "bun", "features", "problems"];
// Tool-name families: a backticked snake_case word starting with one of these must be a real tool.
const TOOL_FAMILIES = /^(git|ast|edit|review|experiment|process|test|debug|browser|memory|skill|agent|eval|execute|resource|find|lsp|changes|get|go|list|search|read|write|delete|rename|run|code|document|project|workspace|artifact|problem)_[a-z_]+$/;
// Backticked words that merely look like tool names (prelude helpers, error codes, fields).
const NOT_TOOLS = new Set(["eval_cell", "artifact_id"]);

const errors = [];
const warnings = [];
const fail = (m) => errors.push(m);

const sha = (s) => createHash("sha256").update(s).digest("hex");
const norm = (s) => s.replace(/\r\n/g, "\n");
const nameOk = (s, underscore) => new RegExp(`^[a-z0-9][a-z0-9-${underscore ? "_" : ""}]{0,63}$`).test(s);

function list(dir) {
  return readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function readText(path) {
  const text = norm(readFileSync(path, "utf8"));
  if (text.includes("\r") || text.includes("\0")) fail(`${relative(root, path)}: bare CR or NUL`);
  // Bidirectional overrides and zero-width characters have no business in model-facing text.
  if (/[\u202a-\u202e\u2066-\u2069\u200b-\u200f\ufeff]/.test(text)) fail(`${relative(root, path)}: contains bidi or zero-width characters`);
  return text;
}

function splitFront(text, label) {
  if (!text.startsWith("---\n")) {
    fail(`${label}: must start with a --- front matter block`);
    return undefined;
  }
  const rest = text.slice(4);
  const end = rest.indexOf("\n---\n");
  if (end < 0) {
    fail(`${label}: front matter is not closed`);
    return undefined;
  }
  let front;
  try {
    front = parseYaml(rest.slice(0, end + 1), { uniqueKeys: true });
  } catch (e) {
    fail(`${label}: invalid front matter: ${e.message}`);
    return undefined;
  }
  return { front: front ?? {}, body: rest.slice(end + 5).replace(/^\n+/, "") };
}

function checkKeys(front, allowed, label) {
  for (const k of Object.keys(front)) if (!allowed.includes(k)) fail(`${label}: unknown front matter key ${k}`);
}

const strList = (v, label, key) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    fail(`${label}: ${key} must be a list of strings`);
    return [];
  }
  return v;
};

function walkGuides(dir, prefix, out) {
  for (const name of list(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!nameOk(name, false)) fail(`guides/${prefix}${name}: directory name must be lowercase letters, digits and hyphens`);
      walkGuides(p, `${prefix}${name}/`, out);
    } else if (name.endsWith(".md")) {
      const stem = name.slice(0, -3);
      if (!nameOk(stem, false)) fail(`guides/${prefix}${name}: file name must be lowercase letters, digits and hyphens`);
      out.push({ id: `${prefix}${stem}`, path: p });
    } else fail(`guides/${prefix}${name}: unexpected file`);
  }
}

/** The templated prompts of one directory (`workflows/`, `handoff/`): the same front matter and the same rules for both. */
function loadTemplated(dir) {
  const out = [];
  for (const file of list(join(promptsDir, dir))) {
    const label = `${dir}/${file}`;
    if (!file.endsWith(".md")) {
      fail(`${label}: not a .md file`);
      continue;
    }
    const name = file.slice(0, -3);
    if (!nameOk(name, true) || name.includes("-")) fail(`${label}: file name is the prompt name (lowercase, digits, underscore)`);
    const path = join(promptsDir, dir, file);
    const text = readText(path);
    const parts = splitFront(text, label);
    if (!parts) continue;
    const { front, body } = parts;
    checkKeys(front, WORKFLOW_KEYS, label);
    for (const k of ["title", "description"]) if (typeof front[k] !== "string" || front[k].length === 0) fail(`${label}: ${k} is required`);
    const args = Array.isArray(front.arguments) ? front.arguments : front.arguments === undefined ? [] : (fail(`${label}: arguments must be a list`), []);
    const declared = [];
    for (const a of args) {
      if (typeof a !== "object" || a === null || typeof a.name !== "string" || typeof a.description !== "string") {
        fail(`${label}: each argument needs name and description`);
        continue;
      }
      for (const k of Object.keys(a)) if (!["name", "description", "required"].includes(k)) fail(`${label}: unknown argument field ${k}`);
      if (declared.includes(a.name)) fail(`${label}: duplicate argument ${a.name}`);
      declared.push(a.name);
    }
    if (body.trim().length === 0 || Buffer.byteLength(body) > 8 * 1024) fail(`${label}: template is 1 byte to 8 KiB`);
    // Variables: only declared arguments; only the supported tag forms.
    const stripped = body.replace(/\{% raw %\}[\s\S]*?\{% endraw %\}/g, "");
    for (const m of stripped.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) if (!declared.includes(m[1])) fail(`${label}: reads undeclared variable ${JSON.stringify(m[1])}`);
    for (const m of stripped.matchAll(/\{%\s*([^%]*?)\s*%\}/g)) {
      const t = m[1].split(/\s+/);
      const ok = (t[0] === "else" && t.length === 1) || (t[0] === "endif" && t.length === 1) || (t[0] === "if" && ((t.length === 2 && declared.includes(t[1])) || (t.length === 3 && t[1] === "not" && declared.includes(t[2]))));
      if (!ok) fail(`${label}: unsupported tag {% ${m[1]} %}`);
    }
    out.push({ name, title: String(front.title ?? ""), description: String(front.description ?? ""), arguments: args.filter((a) => typeof a === "object" && a !== null).map((a) => ({ name: a.name, description: a.description, required: a.required === true })), tools: strList(front.tools, label, "tools"), template: body, revision: sha(text), bytes: Buffer.byteLength(body) });
  }
  return out;
}

/** Loads and validates every file; returns the catalogue (no generated output yet). */
function load() {
  const cat = { tools: [], guides: [], workflows: [], handoffs: [], instructions: [] };
  for (const name of list(promptsDir)) if (!["tools", "guides", "workflows", "handoff", "instructions", "README.md", "manifest.json"].includes(name)) fail(`prompts/${name}: unexpected entry`);
  const expected = INSTRUCTIONS.map((n) => `${n}.md`).sort();
  if (list(join(promptsDir, "instructions")).join() !== expected.join()) fail(`instructions/ must hold exactly ${expected.join(", ")}`);
  else
    for (const name of INSTRUCTIONS) {
      const text = readText(join(promptsDir, "instructions", `${name}.md`));
      const body = text.trim();
      if (text.startsWith("---") || body.length === 0 || Buffer.byteLength(body) > 4000) fail(`instructions/${name}.md: 1 to 4000 bytes without front matter`);
      cat.instructions.push({ name, body, revision: sha(text), bytes: Buffer.byteLength(body) });
    }
  for (const file of list(join(promptsDir, "tools"))) {
    const label = `tools/${file}`;
    if (!file.endsWith(".md")) {
      fail(`${label}: not a .md file`);
      continue;
    }
    const name = file.slice(0, -3);
    if (!nameOk(name, true) || name.includes("-")) fail(`${label}: file name must be the exact tool name`);
    const text = readText(join(promptsDir, "tools", file));
    if (text.startsWith("---")) fail(`${label}: tool descriptions have no front matter`);
    const body = text.trim();
    if (body.length === 0 || Buffer.byteLength(body) > 4000) fail(`${label}: 1 to 4000 bytes`);
    cat.tools.push({ name, body, revision: sha(text), bytes: Buffer.byteLength(body) });
  }
  const guideFiles = [];
  walkGuides(join(promptsDir, "guides"), "", guideFiles);
  for (const { id, path } of guideFiles) {
    const label = `guides/${id}`;
    const parts = splitFront(readText(path), label);
    if (!parts) continue;
    const { front, body } = parts;
    checkKeys(front, GUIDE_KEYS, label);
    for (const k of ["title", "summary"]) if (typeof front[k] !== "string" || front[k].length === 0) fail(`${label}: ${k} is required`);
    if (front.template !== undefined && typeof front.template !== "boolean") fail(`${label}: template must be true or false`);
    if (body.trim().length === 0 || Buffer.byteLength(body) > 24 * 1024) fail(`${label}: body is 1 byte to 24 KiB`);
    cat.guides.push({ id, uri: `codemcp://help/${id}`, title: String(front.title ?? ""), summary: String(front.summary ?? ""), tools: strList(front.tools, label, "tools"), guides: strList(front.guides, label, "guides"), template: front.template === true, body, revision: sha(readText(path)), bytes: Buffer.byteLength(body) });
  }
  cat.workflows = loadTemplated("workflows");
  cat.handoffs = loadTemplated("handoff");
  return cat;
}

const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function digestOf(cat) {
  const rows = [...cat.tools.map((t) => ["tool", t.name, t.revision]), ...cat.guides.map((g) => ["guide", g.id, g.revision]), ...cat.workflows.map((w) => ["workflow", w.name, w.revision]), ...cat.handoffs.map((h) => ["handoff", h.name, h.revision]), ...cat.instructions.map((i) => ["instructions", i.name, i.revision])];
  rows.sort((x, y) => byKey(x[0], y[0]) || byKey(x[1], y[1]) || byKey(x[2], y[2]));
  return sha(rows.map((r) => `${r.join(":")}\n`).join(""));
}

function loadCatalogue(path, required) {
  let file = path;
  if (!file) {
    const exe = process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway";
    const found = ["target/debug", "target/release"].map((d) => join(root, d, exe)).filter(existsSync).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
    if (found) return JSON.parse(execFileSync(found, ["--print-tools"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
    if (required) fail("--require-catalogue: no gateway binary found; build it first or pass --catalogue");
    else warnings.push("tool catalogue not checked (no gateway binary under target/); pass --catalogue or build the gateway");
    return undefined;
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

function crossCheck(cat, catalogue) {
  const guideIds = new Set(cat.guides.map((g) => g.id));
  const known = new Set(catalogue?.map((t) => t.name));
  const text = [...cat.tools.map((t) => [`tools/${t.name}`, t.body]), ...cat.guides.map((g) => [`guides/${g.id}`, g.body]), ...cat.workflows.map((w) => [`workflows/${w.name}`, w.template]), ...cat.handoffs.map((h) => [`handoff/${h.name}`, h.template]), ...cat.instructions.map((i) => [`instructions/${i.name}`, i.body])];
  for (const [label, body] of text) {
    for (const m of body.matchAll(/codemcp:\/\/help\/([A-Za-z0-9._:/-]*)/g)) {
      const id = m[1].replace(/[.,;:]+$/, "");
      if (id.length > 0 && !guideIds.has(id)) fail(`${label}: links to unknown guide codemcp://help/${id}`);
    }
    if (/[A-Za-z]:\\|\/Users\/|\/home\/[a-z]|AKIA[0-9A-Z]{12}|sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|Bearer [A-Za-z0-9._-]{20,}/.test(body)) fail(`${label}: looks like a local path or credential`);
    if (catalogue && !label.startsWith("tools/")) {
      for (const m of body.matchAll(/`([a-z][a-z0-9_]+)`/g)) {
        const w = m[1];
        if (TOOL_FAMILIES.test(w) && !known.has(w) && !NOT_TOOLS.has(w) && !cat.workflows.some((x) => x.name === w)) fail(`${label}: \`${w}\` looks like a tool name but is not in the catalogue`);
      }
    }
  }
  for (const g of cat.guides) {
    for (const x of g.guides) if (!guideIds.has(x)) fail(`guides/${g.id}: related guide ${x} does not exist`);
    if (g.template) {
      for (const m of g.body.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) if (!GUIDE_VARIABLES.includes(m[1]) && !/\{% for (\w+) in/.test(g.body)) fail(`guides/${g.id}: reads undeclared variable ${m[1]}`);
    }
  }
  const index = cat.guides.find((g) => g.id === "index");
  if (!index) fail("guides/index.md is required");
  else for (const g of cat.guides) if (g.id !== "index" && !index.body.includes(`codemcp://help/${g.id}`)) fail(`guides/index: does not link codemcp://help/${g.id}`);
  if (index) for (const w of cat.workflows) if (!index.body.includes(`\`${w.name}\``)) fail(`guides/index: does not mention workflow prompt ${w.name}`);
  for (const w of cat.workflows) for (const t of w.tools) if (known.size > 0 && !known.has(t)) fail(`workflows/${w.name}: tool ${t} is not in the catalogue`);
  for (const h of cat.handoffs) for (const t of h.tools) if (known.size > 0 && !known.has(t)) fail(`handoff/${h.name}: tool ${t} is not in the catalogue`);
  for (const g of cat.guides) for (const t of g.tools) if (known.size > 0 && !known.has(t)) fail(`guides/${g.id}: tool ${t} is not in the catalogue`);
  if (catalogue) {
    const have = new Set(cat.tools.map((t) => t.name));
    for (const t of known) if (!have.has(t)) fail(`tools/${t}.md is missing`);
    for (const t of have) if (!known.has(t) && !FACADE_TOOLS.has(t)) fail(`tools/${t}.md has no tool in the catalogue`);
  }
}

const templatedEntry = ({ name, title, description, arguments: args, tools, revision, bytes }) => ({ name, title, description, arguments: args, tools, revision, bytes });

function generated(cat) {
  const digest = digestOf(cat);
  const manifest = {
    schema: 1,
    digest,
    tools: cat.tools.map(({ name, revision, bytes }) => ({ name, revision, bytes })),
    guides: cat.guides.map(({ id, uri, title, summary, tools, guides, template, revision, bytes }) => ({ id, uri, title, summary, tools, guides, template, revision, bytes })),
    workflows: cat.workflows.map(templatedEntry),
    handoffs: cat.handoffs.map(templatedEntry),
    instructions: cat.instructions.map(({ name, revision, bytes }) => ({ name, revision, bytes })),
  };
  const bundle = `// Generated by scripts/prompts.mjs from prompts/guides and prompts/handoff. Do not edit; run \`node scripts/prompts.mjs generate\`.\n` +
    `// The digest covers every embedded prompt entry and equals the one compiled into the gateway.\n\n` +
    `export interface HelpGuide {\n  readonly id: string;\n  readonly uri: string;\n  readonly title: string;\n  readonly summary: string;\n  readonly tools: readonly string[];\n  readonly guides: readonly string[];\n  readonly template: boolean;\n  readonly body: string;\n  readonly revision: string;\n}\n\n` +
    `export const HELP_DIGEST = ${JSON.stringify(digest)};\n\n` +
    `export const HELP_GUIDES: readonly HelpGuide[] = ${JSON.stringify(cat.guides.map(({ id, uri, title, summary, tools, guides, template, body, revision }) => ({ id, uri, title, summary, tools, guides, template, body, revision })), null, 2)};\n` +
    `\n/** Templates of the prompts the editor copies for the agent, by name. */\nexport const HANDOFF_PROMPTS: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(cat.handoffs.map((h) => [h.name, h.template])), null, 2)};\n`;
  return { manifest: `${JSON.stringify(manifest, null, 2)}\n`, bundle };
}

const sorted = (xs, key) => [...xs].sort((a, b) => byKey(key(a), key(b)));

function stats(cat, catalogue, json) {
  const tokens = (b) => Math.ceil(b / 4);
  const rows = sorted(cat.tools, (t) => t.name).map((t) => ({ name: t.name, bytes: t.bytes, tokens: tokens(t.bytes), category: catalogue?.find((c) => c.name === t.name)?.category ?? "?" }));
  const total = rows.reduce((s, r) => s + r.bytes, 0);
  const out = { method: "estimated tokens = ceil(utf8 bytes / 4); no tokenizer is bundled, so compare only values produced the same way", tools: rows.length, descriptionBytes: total, descriptionTokens: tokens(total), guides: cat.guides.map((g) => ({ id: g.id, bytes: g.bytes, tokens: tokens(g.bytes) })), workflows: cat.workflows.map((w) => ({ name: w.name, bytes: w.bytes, tokens: tokens(w.bytes) })), largestTools: [...rows].sort((a, b) => b.bytes - a.bytes).slice(0, 10) };
  if (json) return JSON.stringify(out, null, 2);
  return `${out.tools} tool descriptions: ${out.descriptionBytes} bytes, ~${out.descriptionTokens} tokens (${out.method})\n` + `${out.guides.length} guides: ${out.guides.reduce((s, g) => s + g.bytes, 0)} bytes\n` + `${out.workflows.length} workflows\n` + `largest: ${out.largestTools.map((r) => `${r.name}:${r.bytes}`).join(" ")}`;
}

const args = process.argv.slice(2);
const cmd = args[0] ?? "check";
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const cat = load();
const catalogue = loadCatalogue(opt("--catalogue"), args.includes("--require-catalogue"));
crossCheck(cat, catalogue);
if (errors.length > 0) {
  console.error(`prompt catalogue: ${errors.length} problem(s)\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  process.exit(1);
}
const out = generated(cat);
if (cmd === "generate") {
  writeFileSync(MANIFEST, out.manifest);
  writeFileSync(BUNDLE, out.bundle);
  console.log(`wrote prompts/manifest.json and the help bundle (digest ${JSON.parse(out.manifest).digest.slice(0, 12)})`);
} else if (cmd === "check") {
  const stale = [];
  if (!existsSync(MANIFEST) || norm(readFileSync(MANIFEST, "utf8")) !== out.manifest) stale.push("prompts/manifest.json");
  if (!existsSync(BUNDLE) || norm(readFileSync(BUNDLE, "utf8")) !== out.bundle) stale.push(relative(root, BUNDLE).replaceAll("\\", "/"));
  for (const w of warnings) console.warn(`warning: ${w}`);
  if (stale.length > 0) {
    console.error(`generated prompt files are out of date: ${stale.join(", ")}\nrun: node scripts/prompts.mjs generate`);
    process.exit(1);
  }
  console.log(`prompt catalogue ok: ${cat.tools.length} tools, ${cat.guides.length} guides, ${cat.workflows.length} workflows, ${cat.handoffs.length} hand-off prompts, digest ${JSON.parse(out.manifest).digest.slice(0, 12)}`);
} else if (cmd === "stats") {
  console.log(stats(cat, catalogue, args.includes("--json")));
} else {
  console.error("usage: node scripts/prompts.mjs check|generate|stats");
  process.exit(2);
}
