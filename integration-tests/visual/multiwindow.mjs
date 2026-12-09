// Two real editor windows sharing one gateway: only one workspace is active, each window says so truthfully, and nothing
// activates by itself. usage: node integration-tests/visual/multiwindow.mjs --out <dir> [--version 1.149.1]
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { close, evaluate, launch, openActivity, root, runCommand, screenshot, sleep, vscodeExePath, waitFor } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.149.1");
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });
const state = mkdtempSync(join(tmpdir(), "codemcp-mw-state-"));
const folders = ["project-alpha", "project-beta"].map((n) => { const f = join(mkdtempSync(join(tmpdir(), "codemcp-mw-")), n); cpSync(join(root, "integration-tests/fixtures/workspace"), f, { recursive: true }); return f; });
const results = [];
const check = (name, ok, evidence) => { results.push({ name, pass: !!ok, evidence }); process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(evidence)}\n`); };
const side = (ed) => evaluate(ed, "document.querySelector('.part.sidebar').innerText");

const a = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), folder: folders[0], port: 9611, env: { CODEMCP_STATE_DIR: state }, width: 1100, height: 700, theme: "dark" });
let b;
try {
  await sleep(5000);
  b = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), folder: folders[1], port: 9612, env: { CODEMCP_STATE_DIR: state }, width: 1100, height: 700, theme: "dark" });
  await sleep(6000);
  for (const ed of [a, b]) await openActivity(ed, "CodeMCP");
  await sleep(2000);
  const idle = [await side(a), await side(b)];
  check("neither window is active by itself", idle.every((t) => /Not active/.test(t)), idle.map((t) => t.split("\n").slice(0, 4).join(" | ")));
  await runCommand(a, "CodeMCP: Activate Here");
  await waitFor(a, `document.querySelector('.part.sidebar').innerText.includes('Active in this window')`, 20000, "window A active");
  await waitFor(b, `document.querySelector('.part.sidebar').innerText.includes('Active in another window')`, 20000, "window B sees A");
  check("activating A makes B say 'Active in another window'", true, { a: (await side(a)).split("\n").slice(0, 3).join(" | "), b: (await side(b)).split("\n").slice(0, 3).join(" | ") });
  await screenshot(a, join(out, "mw-a-active.png"));
  await screenshot(b, join(out, "mw-b-other.png"));
  await runCommand(b, "CodeMCP: Activate Here");
  await waitFor(b, `document.querySelector('.part.sidebar').innerText.includes('Active in this window')`, 25000, "window B active");
  await waitFor(a, `document.querySelector('.part.sidebar').innerText.includes('Active in another window')`, 25000, "window A sees B");
  check("an explicit Activate Here in B hands the workspace over; A reports it, nothing else moved", true, { a: (await side(a)).split("\n").slice(0, 3).join(" | "), b: (await side(b)).split("\n").slice(0, 3).join(" | ") });
  await screenshot(a, join(out, "mw-a-after-handoff.png"));
  await screenshot(b, join(out, "mw-b-after-handoff.png"));
} catch (e) {
  check("multi-window run", false, String(e.message ?? e));
} finally {
  writeFileSync(join(out, "multiwindow-report.json"), JSON.stringify(results, null, 2));
  if (b) await close(b);
  await close(a);
}
process.exit(results.every((r) => r.pass) ? 0 : 1);
