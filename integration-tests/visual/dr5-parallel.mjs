// README · DR5 real-window harness (form editor tabs)
//
// Every worker is its own VS Code with its own user data, extensions, gateway state, workspace, debug port and output
// folder (harness.mjs launch()), so workers run side by side. Build first: `pnpm build:ts` (and a gateway binary, as for the
// other harnesses; VS Code must be downloaded: `node integration-tests/run.mjs --versions 1.151.1`).
//
//   all passes      node integration-tests/visual/dr5-parallel.mjs --out .local/ui-review/<stamp>-dr5
//   some workers    ... --only "^lifecycle"            (worker names: lifecycle-<mode>, geometry-<locale>, shots)
//   real OS focus   ... --real-focus                   (onWindowChange; opens Notepad briefly, so that worker runs last, alone)
//   installed VSIX  ... --vsix dist-vsix/<file>.vsix
//
//   one pass        node integration-tests/visual/dr5-lifecycle.mjs --out <dir> --mode off|afterDelay|onFocusChange|onWindowChange
//                   node integration-tests/visual/dr5-geometry.mjs  --out <dir> --locale en|vi
//                   node integration-tests/visual/dr5-shots.mjs     --out <dir> [--locale vi --theme dark]
//   MCP editor, capability pages, trust, key cancel: node integration-tests/visual/dr5-round2.mjs --out <dir> [--only mcp,key,pages,trust]
//
// Results: <dir>/<worker>/{index.md,report.json,run.log,screens/}. Entry points and field filling per editor are ENTRIES in
// dr5-kit.mjs . Lifecycle measures bytes on disk (gateway state, profile settings, workspace) and the probe marker, not UI
// text; a text file in the same window is the control for the auto save mode. Not covered here: lost workspace trust, one-time
// result after the tab closed, conflict and expiry (unit tests).
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import { root } from "./harness.mjs";

const arg = (flag) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : undefined; };
const OUT = arg("--out");
if (!OUT) throw new Error("--out is required");
const passed = ["--version", "--vsix"].flatMap((f) => (arg(f) ? [f, arg(f)] : []));
const realFocus = process.argv.includes("--real-focus");

/** name -> script and arguments. */
const WORKERS = {
  ...Object.fromEntries(["off", "afterDelay", "onFocusChange", "onWindowChange"].map((mode) => [`lifecycle-${mode}`, ["dr5-lifecycle.mjs", "--mode", mode, ...(realFocus && mode === "onWindowChange" ? ["--real-focus"] : [])]])),
  "geometry-en": ["dr5-geometry.mjs", "--locale", "en"],
  "geometry-vi": ["dr5-geometry.mjs", "--locale", "vi"],
  shots: ["dr5-shots.mjs"],
};

const run = ([name, [script, ...args]]) => new Promise((done) => {
  const dir = join(OUT, name);
  mkdirSync(dir, { recursive: true });
  const log = createWriteStream(join(dir, "run.log"));
  const p = spawn(process.execPath, [join(root, "integration-tests/visual", script), "--out", dir, ...passed, ...args], { cwd: root });
  p.stdout.pipe(log, { end: false });
  p.stderr.pipe(log, { end: false });
  p.on("exit", (code) => { log.end(); done({ name, code, dir }); });
});

const only = arg("--only") ? new RegExp(arg("--only")) : undefined;
const chosen = Object.entries(WORKERS).filter(([name]) => !only || only.test(name));
if (chosen.length === 0) throw new Error(`no worker matches --only ${arg("--only")}`);
// A window that loses the OS focus changes what the others measure: that worker never overlaps them.
const alone = (name) => realFocus && name === "lifecycle-onWindowChange";
const results = await Promise.all(chosen.filter(([name]) => !alone(name)).map(run));
for (const w of chosen.filter(([name]) => alone(name))) results.push(await run(w));
for (const r of results) console.log(r.name, r.code === 0 ? "passed" : `exit ${r.code}`, join(r.dir, "index.md"));
process.exitCode = results.every((r) => r.code === 0) ? 0 : 1;
