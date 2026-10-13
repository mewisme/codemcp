import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import ts from "typescript"

const here = path.dirname(fileURLToPath(import.meta.url))
const src = path.resolve(here, "../src")
const rootExceptions = new Set([
  "README.md",
  "app.test.tsx",
  "app.tsx",
  "index.css",
  "index.html",
  "main.tsx",
  "native.ts",
  "surface-probe.css",
  "surface-probe.html",
  "surface-probe.ts",
])
const extensions = [".ts", ".tsx", ".mts", ".js", ".jsx"]
const files = new Map()
function crawl(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) crawl(full)
    else if (extensions.some((ext) => full.endsWith(ext))) {
      files.set(full, readFileSync(full, "utf8"))
    }
  }
}
crawl(src)
const rootFiles = readdirSync(src).filter((entry) =>
  statSync(path.join(src, entry)).isFile()
)
const unexpected = rootFiles.filter((file) => !rootExceptions.has(file))
const missing = [...rootExceptions].filter((file) => !rootFiles.includes(file))
if (unexpected.length || missing.length) {
  throw new Error(
    `Unexpected source root: ${unexpected.join(", ")}; missing documented roots: ${missing.join(", ")}`
  )
}
for (const orphan of [
  "components/canvasui",
  "runtime-client.ts",
  "runtime-shell.ts",
  "runtime-toast.tsx",
  "recovery.ts",
  "transfer.ts",
]) {
  if (existsSync(path.join(src, orphan)))
    throw new Error(`Legacy duplicate owner: ${orphan}`)
}

function resolveImport(source, request) {
  if (request.startsWith("@/")) request = path.join(src, request.slice(2))
  else if (request.startsWith("."))
    request = path.resolve(path.dirname(source), request)
  else return null
  const candidates = [request, ...extensions.map((ext) => request + ext)]
  for (const ext of extensions)
    candidates.push(path.join(request, "index" + ext))
  return candidates.find((candidate) => files.has(candidate)) ?? null
}
const adjacency = new Map()
let totalImports = 0
let dynamicImports = 0
let unresolved = []
for (const [filename, code] of files) {
  const tree = ts.createSourceFile(
    filename,
    code,
    ts.ScriptTarget.Latest,
    true,
    filename.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const dependencies = new Set()
  function track(specifier, typeOnly, dynamic = false) {
    if (typeOnly || typeof specifier !== "string") return
    if (specifier.endsWith("?raw") || specifier.endsWith("?url")) return
    if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return
    const resolved = resolveImport(filename, specifier)
    if (resolved) {
      dependencies.add(resolved)
      totalImports++
      if (dynamic) dynamicImports++
    } else if (
      /\.(ts|tsx|js|jsx)$/.test(specifier) ||
      !path.extname(specifier)
    ) {
      unresolved.push(`${path.relative(src, filename)}: ${specifier}`)
    }
  }
  function visit(node) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const clause = node.importClause
      const typesOnly =
        clause?.isTypeOnly ||
        (clause?.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every(
            (element) => element.isTypeOnly
          ) &&
          !clause.name)
      track(node.moduleSpecifier.text, typesOnly)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      track(node.moduleSpecifier.text, node.isTypeOnly)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      track(node.arguments[0].text, false, true)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  adjacency.set(filename, [...dependencies])
}
// The independently deployed Telegram client must not cross Desktop IPC or
// retired Browser Admin boundaries.
for (const [filename, code] of files) {
  if (!filename.startsWith(path.join(src, "mini-app") + path.sep)) continue
  const tree = ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, true)
  function check(node) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const request = node.moduleSpecifier.text
      if (
        /^@tauri-apps\//.test(request) ||
        /^@\/(native|runtime|shell)(\/|$)/.test(request) ||
        /^@\/lib\/(api|admin-http-client)(\/|$)/.test(request)
      ) {
        throw new Error(
          "Telegram must not import Desktop or Browser Admin: " +
            path.relative(src, filename) +
            " -> " +
            request
        )
      }
    }
    ts.forEachChild(node, check)
  }
  check(tree)
}
const facade = readFileSync(path.join(src, "native.ts"), "utf8")
if (
  !facade
    .trim()
    .split("\n")
    .every((line) => /^export \* from "\.\/native\/[a-z-]+"$/.test(line.trim()))
) {
  throw new Error(
    "Root native facade must contain native module re-exports only"
  )
}
const websurfaceRegistry = readFileSync(
  path.resolve(src, "../src-tauri/src/native/websurface/registry.rs"),
  "utf8"
)
if (
  (websurfaceRegistry.match(/pub struct DesktopSurfaceHost\s*\{/g) ?? [])
    .length !== 1
) {
  throw new Error("Rust must retain exactly one WebSurface host registry")
}
if (unresolved.length) {
  throw new Error(
    `Unresolved local module imports:\n${unresolved.slice(0, 25).join("\n")}`
  )
}
const state = new Map()
const stack = []
const cycles = []
function dfs(node) {
  state.set(node, 1)
  stack.push(node)
  for (const next of adjacency.get(node) ?? []) {
    if (state.get(next) === 1) {
      const start = stack.indexOf(next)
      cycles.push(
        [...stack.slice(start), next]
          .map((file) => path.relative(src, file))
          .join(" -> ")
      )
    } else if (!state.has(next)) dfs(next)
  }
  stack.pop()
  state.set(node, 2)
}
for (const filename of files.keys()) if (!state.has(filename)) dfs(filename)
if (cycles.length) {
  throw new Error(
    `Runtime import cycles detected:\n${cycles.slice(0, 15).join("\n")}`
  )
}
const groups = new Map()
let lines = 0
for (const [filename, code] of files) {
  const owner = path.relative(src, filename).split(path.sep)[0]
  groups.set(owner, (groups.get(owner) ?? 0) + 1)
  lines += code.split("\n").length
}
console.log(
  JSON.stringify(
    {
      status: "pass",
      files: files.size,
      lines,
      imports: totalImports,
      lazyImports: dynamicImports,
      runtimeCycles: 0,
      sourceRoot: [...rootFiles].sort(),
      majorOwners: Object.fromEntries(
        [...groups]
          .filter(([name]) => !name.includes("."))
          .sort((a, b) => b[1] - a[1])
          .slice(0, 16)
      ),
    },
    null,
    2
  )
)
