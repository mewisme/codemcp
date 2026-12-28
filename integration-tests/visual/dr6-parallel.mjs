// DR6 real-window passes, run side by side. Every pass is its own process and VS Code window(s) with own user data,
// extensions, CODEMCP_STATE_DIR, CODEMCP_CONFIG_DIR, workspace, debug port and output folder. Build first (`pnpm build:ts`
// and a gateway binary; VS Code: `node integration-tests/run.mjs --versions 1.151.1`) and do not rebuild while passes run.
//
//   all passes      node integration-tests/visual/dr6-parallel.mjs --out .local/ui-review/<stamp>-dr6
//   some passes     ... --only "^focus"            --jobs 3 (windows at once, default 4)
//   installed VSIX  ... --vsix dist-vsix/<file>.vsix
//   one pass        node integration-tests/visual/dr6-<editors|pages|capabilities|oauth|focus>.mjs --out <dir> [--locale vi] [--theme light]
//
// Results: <out>/<pass>/{index.md,report.json,run.log,screens/}; <out>/index.md sums them.
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { root } from "./harness.mjs";

const arg = (flag) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : undefined; };
const OUT = arg("--out");
if (!OUT) throw new Error("--out is required");
const passed = ["--version", "--vsix"].flatMap((f) => (arg(f) ? [f, arg(f)] : []));
const jobs = Number(arg("--jobs") ?? 4);

/** name -> script and arguments. */
const PASSES = {
  ...Object.fromEntries(["en", "vi"].flatMap((l) => ["editors", "pages", "capabilities", "oauth", "toolbar"].map((s) => [`${s}-${l}`, [`dr6-${s}.mjs`, "--locale", l]]))),
  ...Object.fromEntries([["dark", "en"], ["light", "en"], ["hc", "en"], ["hcLight", "en"], ["dark", "vi"]].map(([theme, l]) => [`focus-${theme}-${l}`, ["dr6-focus.mjs", "--theme", theme, "--locale", l]])),
};

const run = ([name, [script, ...args]]) => new Promise((done) => {
  const dir = join(OUT, name);
  mkdirSync(dir, { recursive: true });
  const log = createWriteStream(join(dir, "run.log"));
  const p = spawn(process.execPath, [join(root, "integration-tests/visual", script), "--out", dir, ...passed, ...args], { cwd: root });
  p.stdout.pipe(log, { end: false });
  p.stderr.pipe(log, { end: false });
  p.on("exit", (code) => { log.end(); console.log(name, code === 0 ? "passed" : `exit ${code}`); done({ name, code, dir }); });
});

const only = arg("--only") ? new RegExp(arg("--only")) : undefined;
const queue = Object.entries(PASSES).filter(([name]) => !only || only.test(name));
if (queue.length === 0) throw new Error(`no pass matches --only ${arg("--only")}`);
const results = [];
await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => {
  for (let next = queue.shift(); next; next = queue.shift()) results.push(await run(next));
}));
const summary = results.sort((a, b) => a.name.localeCompare(b.name)).map((r) => {
  const index = join(r.dir, "index.md");
  return `- ${r.name}: ${r.code === 0 ? "passed" : `exit ${r.code}`} — ${existsSync(index) ? readFileSync(index, "utf8").split("\n")[2] : "no report"} ([report](${r.name}/index.md))`;
});
writeFileSync(join(OUT, "index.md"), ["# DR6 real-window passes", "", ...summary, ""].join("\n"));
process.exitCode = results.every((r) => r.code === 0) ? 0 : 1;
