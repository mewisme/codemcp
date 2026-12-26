// The "before" record of the DR3-affected surfaces at 640 and 1440 (dark, English), with fixture states, into
// <out>/baseline. Uses the extension's dist as it is on disk (never builds).
// usage: node integration-tests/visual/dr3-baseline.mjs --out .local/ui-review/<stamp>-dr3 [--version 1.151.1] [--only <regex>]
import { join } from "node:path";
import { close, launch, openActivity, root, runCommand, setFixture, setSidebarWidth, setWebviewSize, sleep, vscodeExePath } from "./harness.mjs";
import { rich, richKernels, richPending, rtBase } from "./fixtures.mjs";
import { capture, createEvidence, HEIGHT, SHOT_WIDTHS } from "./dr3-evidence.mjs";
import { SURFACES, visitSurface } from "./dr3-surfaces.mjs";

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = arg("--out");
if (!OUT) throw new Error("--out is required");
const ONLY = arg("--only") ? new RegExp(arg("--only")) : undefined;
const evidence = createEvidence(join(OUT, "baseline"));
const ed = await launch({ vscodeExe: vscodeExePath(arg("--version", "1.151.1")), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1850, height: 1000, theme: "dark", settings: { "codemcp.language": "en" } });
try {
  await sleep(5000);
  await openActivity(ed, "CodeMCP");
  await setSidebarWidth(ed, 300);
  await runCommand(ed, "CodeMCP: Activate Here");
  await sleep(2500);
  await runCommand(ed, "CodeMCP: Open Control Center");
  await sleep(2500);
  await setFixture(ed, { ...rich, runtimes: { ...rtBase, kernels: richKernels, pending: richPending } });
  for (const s of SURFACES) {
    if (ONLY && !ONLY.test(s.surface)) continue;
    try {
      await setWebviewSize(ed, 1440, HEIGHT);
      await visitSurface(ed, s, async (state) => {
        for (const width of SHOT_WIDTHS) await capture(ed, evidence, { surface: s.surface, state, locale: "en", theme: "dark" }, width);
        await setWebviewSize(ed, 1440, HEIGHT);
      });
      console.log("ok", s.surface);
    } catch (e) { evidence.fail(s.surface, e); }
    evidence.save();
  }
} finally {
  evidence.save();
  await close(ed);
}
console.log(`${evidence.index.images.length} images, ${evidence.index.failures.length} failures`);
