// Two editor runs on ONE user-data-dir: phase 1 sets a cookie and checks it after the tab closes; phase 2 (a restart) checks again.
import { downloadAndUnzipVSCode, runTests } from "@vscode/test-electron";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const exe = await downloadAndUnzipVSCode("stable");
const work = mkdtempSync(join(tmpdir(), "cm-ibs-"));
mkdirSync(join(work, "user", "User"), { recursive: true });
const settings = process.argv[2] ? JSON.parse(process.argv[2]) : {};
writeFileSync(join(work, "user", "User", "settings.json"), JSON.stringify({ "security.workspace.trust.enabled": false, "telemetry.telemetryLevel": "off", "update.mode": "none", ...settings }));
for (const phase of ["1", "2"]) {
  const out = join(work, `out${phase}.json`);
  await runTests({ vscodeExecutablePath: exe, extensionDevelopmentPath: join(here, "ext"), extensionTestsPath: join(here, "storage.cjs"), launchArgs: [work, "--user-data-dir", join(work, "user"), "--extensions-dir", join(work, "ext"), "--disable-workspace-trust"], extensionTestsEnv: { SPIKE_OUT: out, SPIKE_PHASE: phase, SPIKE_PORT: "47311" } }).catch((e) => console.log("runTests error", String(e.message).slice(0, 120)));
  try { console.log(readFileSync(out, "utf8")); } catch { console.log("no output for phase", phase); }
}
rmSync(work, { recursive: true, force: true });
