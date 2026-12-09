import { downloadAndUnzipVSCode, runTests } from "@vscode/test-electron";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const versions = (process.argv[2] ?? "1.93.0,stable").split(",");
for (const v of versions) {
  const exe = await downloadAndUnzipVSCode(v);
  const work = mkdtempSync(join(tmpdir(), "cm-ib-"));
  const out = join(work, "out.json");
  mkdirSync(join(work, "user", "User"), { recursive: true });
  writeFileSync(join(work, "user", "User", "settings.json"), JSON.stringify({ "security.workspace.trust.enabled": false, "telemetry.telemetryLevel": "off", "update.mode": "none" }));
  try {
    await runTests({ vscodeExecutablePath: exe, extensionDevelopmentPath: join(here, "ext"), extensionTestsPath: join(here, "suite.cjs"), launchArgs: [work, "--user-data-dir", join(work, "user"), "--extensions-dir", join(work, "ext"), "--disable-workspace-trust"], extensionTestsEnv: { SPIKE_OUT: out } });
  } catch (e) { console.log(v, "runTests error", String(e.message).slice(0, 200)); }
  try { console.log(v, readFileSync(out, "utf8")); } catch { console.log(v, "no output"); }
  rmSync(work, { recursive: true, force: true });
}
