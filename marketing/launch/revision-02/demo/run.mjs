// Runs the film's bug for real and records what happened in captured/. Nothing in captured/ is written by hand.
//   node marketing/revision-02/demo/run.mjs
// It copies checkout/ to a temporary Git repository, runs the tests (one fails), applies the one edit, runs them again and
// commits. Only temporary paths and durations are replaced, and the commit dates are fixed so that its hash is the same every time.
// references.json needs the `typescript` package of this repository (`pnpm install`); the project itself has no dependencies.
// Stack traces contain line numbers of Node itself, so before.txt can differ on another Node version.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const captured = join(here, "captured");
const temp = mkdtempSync(join(tmpdir(), "codemcp-film-"));
const repo = join(temp, "checkout");
/** Never written: the commit must not depend on the settings of this machine. */
const noGitConfig = join(temp, "gitconfig");

/** The arguments of the `edit_file` call the film shows. */
const EDIT = {
  path: "src/payments/charge.ts",
  edits: [
    {
      oldText: "  for (let attempt = 1; ; attempt++) {\n    const idempotencyKey = crypto.randomUUID();\n",
      newText: "  const idempotencyKey = `order-${order.id}`;\n  for (let attempt = 1; ; attempt++) {\n",
    },
  ],
  save: true,
};
const TEST = ["--test", "--test-reporter=spec", "test/*.test.ts"];

const posix = (path) => path.replaceAll("\\", "/");
const save = (name, text) => writeFileSync(join(captured, name), text);
const saveJson = (name, value) => save(name, `${JSON.stringify(value, null, 2)}\n`);

function run(command, args, { env = {}, status = 0 } = {}) {
  const r = spawnSync(command, args, { cwd: repo, encoding: "utf8", env: { ...process.env, ...env } });
  if (r.error) throw r.error;
  if (r.status !== status) throw new Error(`${command} ${args.join(" ")}: expected exit ${status}, got ${r.status}\n${r.stdout}${r.stderr}`);
  return r.stdout;
}

const git = (...args) => run("git", args, {
  env: {
    GIT_CONFIG_GLOBAL: noGitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Sam Rivera",
    GIT_AUTHOR_EMAIL: "sam@example.com",
    GIT_AUTHOR_DATE: "2026-12-29T10:42:00Z",
    GIT_COMMITTER_NAME: "Sam Rivera",
    GIT_COMMITTER_EMAIL: "sam@example.com",
    GIT_COMMITTER_DATE: "2026-12-29T10:42:00Z",
  },
});

function commit(message) {
  git("add", "--all");
  git("commit", "--quiet", "--message", message);
}

function test(status) {
  // Without this a run started from another test runner reports to that runner instead of printing.
  const out = run(process.execPath, TEST, { env: { NODE_TEST_CONTEXT: undefined, NO_COLOR: "1", FORCE_COLOR: undefined }, status });
  return out
    .replaceAll(pathToFileURL(repo).href, "file:///checkout")
    .replace(/(?<=^test at )\S+/gm, posix)
    .replace(/\(\d+(?:\.\d+)?ms\)/g, "(0ms)")
    .replace(/(?<=duration_ms )\d+(?:\.\d+)?/g, "0");
}

const files = () => readdirSync(repo, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => posix(relative(repo, join(e.parentPath, e.name))))
  .filter((path) => !path.startsWith(".git/"))
  .sort();

const read = (path) => readFileSync(join(repo, path), "utf8");

/** What `search_text` answers: a literal query, any letter case, the first match of each line (workspace/catalog.ts). */
function search(query) {
  const all = files();
  const matches = all.flatMap((path) => read(path).split("\n").flatMap((text, i) => {
    const at = text.toLowerCase().indexOf(query.toLowerCase());
    return at === -1 ? [] : [{ path, line: i + 1, column: at + 1, text }];
  }));
  return { root: 0, matches, scannedFiles: all.length, skippedFiles: 0, truncated: false, filesTruncated: false };
}

/** What `find_references` answers, from the TypeScript language service, without the declaration. */
function references(name, path) {
  const ts = createRequire(import.meta.url)("typescript");
  const names = files().filter((f) => f.endsWith(".ts")).map((f) => posix(join(repo, f)));
  const options = { module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ESNext, allowImportingTsExtensions: true, noEmit: true, types: [] };
  const service = ts.createLanguageService({
    getCompilationSettings: () => options,
    getScriptFileNames: () => names,
    getScriptVersion: () => "1",
    getScriptSnapshot: (f) => (ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f)) : undefined),
    getCurrentDirectory: () => repo,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  });
  const at = read(path).indexOf(`function ${name}`) + "function ".length;
  const places = (list) => (list ?? []).map((r) => {
    const file = posix(relative(repo, r.fileName));
    const before = read(file).slice(0, r.textSpan.start).split("\n");
    return { root: 0, path: file, line: before.length, column: before.at(-1).length + 1 };
  });
  const from = posix(join(repo, path));
  const declared = new Set(places(service.getDefinitionAtPosition(from, at)).map((p) => JSON.stringify(p)));
  const locations = places(service.getReferencesAtPosition(from, at)).filter((p) => !declared.has(JSON.stringify(p)));
  return { count: locations.length, truncated: false, outsideWorkspace: 0, locations };
}

function applyEdit({ path, edits }) {
  let text = read(path);
  for (const { oldText, newText } of edits) {
    if (text.split(oldText).length !== 2) throw new Error(`oldText must match exactly once in ${path}`);
    text = text.replace(oldText, () => newText);
  }
  writeFileSync(join(repo, path), text);
}

try {
  cpSync(join(here, "checkout"), repo, { recursive: true });
  for (const path of files()) writeFileSync(join(repo, path), read(path).replaceAll("\r\n", "\n"));
  mkdirSync(captured, { recursive: true });
  git("init", "--quiet", "--initial-branch", "main");
  commit("feat(checkout): charge orders and send receipts");

  save("before.txt", test(1));
  saveJson("search.json", search("idempotencyKey"));
  saveJson("references.json", references("chargeOrder", EDIT.path));
  // The text the approval page shows for this call: the path and the edits, keys sorted as the gateway sends them.
  const edits = EDIT.edits.map(({ oldText, newText }) => ({ newText, oldText }));
  saveJson("approval.json", { edits, path: EDIT.path });

  applyEdit(EDIT);
  save("after.txt", test(0));
  save("diff.patch", git("diff"));
  commit("fix(payments): reuse one idempotency key per order");
  save("commit.txt", git("show", "--stat", "--format=fuller", "HEAD"));
  process.stdout.write(`captured: ${readdirSync(captured).sort().join(", ")}\n`);
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
