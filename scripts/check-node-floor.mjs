// Refuses extension-host code that calls a Node API newer than the Node of the oldest supported editor (VS Code 1.82 runs
// Node 18.15). The host source is compiled against the type definitions of that release (`@types/node-host`, an alias of
// @types/node 18.15.13) and only "this does not exist" errors count: those old definitions also disagree with the current
// TypeScript about Buffer, which says nothing about what exists. Everything else is the normal typecheck's job.
// usage: node scripts/check-node-floor.mjs
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = join(root, "extensions", "codemcp", "tsconfig.host.json");
/** Unknown member, unknown name, unknown export; each also in its "did you mean" form. */
const MISSING = new Set([2339, 2551, 2304, 2552, 2305, 2724]);
/** Globals Node 18 has although its type definitions do not say so. */
const UNTYPED = new Set(["fetch", "Response", "Request", "Headers", "FormData"]);
/** Uses that test for the API first. */
const GUARDED = new Set(["extensions/codemcp/src/workspace/abort-any.ts: any"]);

/** `file:line: message` for every API the host code uses that Node 18.15 lacks; `files` replaces the configured sources. */
export function nodeFloorProblems(files) {
  const config = ts.getParsedCommandLineOfConfigFile(CONFIG, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n")); } });
  const program = ts.createProgram(files ?? config.fileNames, config.options);
  const broken = program.getOptionsDiagnostics()[0];
  if (broken) throw new Error(ts.flattenDiagnosticMessageText(broken.messageText, "\n"));
  const problems = [];
  for (const d of program.getSemanticDiagnostics()) {
    if (!d.file || !MISSING.has(d.code)) continue;
    const name = d.file.text.slice(d.start, d.start + d.length);
    const file = relative(root, d.file.fileName).replace(/\\/g, "/");
    if (UNTYPED.has(name) || GUARDED.has(`${file}: ${name}`)) continue;
    problems.push(`${file}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = nodeFloorProblems();
  for (const p of problems) console.error(`FAIL ${p}`);
  if (problems.length) process.exit(1);
  console.log("the extension host uses no Node API newer than 18.15");
}
