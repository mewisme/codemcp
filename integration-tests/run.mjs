// Extension-host integration tests against real VS Code builds.
// usage: node run.mjs [--versions 1.82.0,stable,insiders]   (the oldest supported VS Code, Stable and Insiders)
// CODEMCP_VSCODE_VERSIONS gives the same list where no argument does (CI runs Insiders apart from the gate).
import { downloadAndUnzipVSCode, runTests } from "@vscode/test-electron";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const versions = (process.argv.includes("--versions") ? process.argv[process.argv.indexOf("--versions") + 1] : process.env.CODEMCP_VSCODE_VERSIONS || "1.82.0,stable,insiders").split(",");
const exe = process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway";
for (const need of [join(root, "extensions/codemcp/dist/extension.js"), join(root, "extensions/codemcp/bin", exe)]) {
  if (!existsSync(need)) throw new Error(`missing build output (run \`pnpm build\`): ${need.replace(root, ".")}`);
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;

for (const version of versions) {
  const vscodeExecutablePath = await downloadAndUnzipVSCode(version);
  for (const scenario of [
    { name: "both", dev: ["extensions/codemcp", "integration-tests/debug-fixture"], suite: "suite-both.cjs" },
    { name: "capabilities", dev: ["extensions/codemcp"], suite: "suite-capabilities.cjs" },
    { name: "multiroot", dev: ["extensions/codemcp"], suite: "suite-multiroot.cjs", roots: ["app", "back", "front"] },
  ]) {
    const work = mkdtempSync(join(tmpdir(), "codemcp-it-"));
    const userData = join(work, "user");
    mkdirSync(join(userData, "User"), { recursive: true });
    writeFileSync(join(userData, "User", "settings.json"), JSON.stringify({ "codemcp.browser.privateMode": "headless", "codemcp.approvals.timeoutSeconds": 300, "codemcp.localHttp.enabled": true, "security.workspace.trust.enabled": false, "telemetry.telemetryLevel": "off", "update.mode": "none" }));
    let folder = join(work, "workspace");
    if (scenario.roots) {
      // Identical folders, listed by a .code-workspace file.
      for (const name of scenario.roots) {
        cpSync(join(here, "fixtures/workspace"), join(folder, name), { recursive: true });
        writeFileSync(join(folder, name, "n.ts"), "const needle = 1;\n");
      }
      const file = join(folder, "multi.code-workspace");
      writeFileSync(file, JSON.stringify({ folders: scenario.roots.map((path) => ({ path })) }));
      folder = file;
    } else {
      cpSync(join(here, "fixtures/workspace"), folder, { recursive: true });
    }
    const out = join(work, "out.json");
    process.stdout.write(`[${version}] ${scenario.name} ... `);
    try {
      await runTests({
        vscodeExecutablePath,
        extensionDevelopmentPath: scenario.dev.map((d) => join(root, d)),
        extensionTestsPath: join(here, "host", scenario.suite),
        launchArgs: [folder, "--user-data-dir", userData, "--extensions-dir", join(work, "ext"), "--disable-gpu", "--disable-workspace-trust"],
        extensionTestsEnv: { CODEMCP_TEST_OUT: out, CODEMCP_STATE_DIR: join(work, "state"), CODEMCP_CONFIG_DIR: join(work, "config"), CODEMCP_ASSET_CACHE: process.env.CODEMCP_ASSET_CACHE ?? join(root, ".local/camoufox-cache") },
      });
      // After the window closed, the gateway child must be gone (no orphan).
      const rec = JSON.parse(readFileSync(out, "utf8"));
      let gone = false;
      for (let i = 0; i < 40 && !gone; i++) { gone = !alive(rec.gatewayPid); if (!gone) await sleep(250); }
      if (!gone) throw new Error(`gateway pid ${rec.gatewayPid} outlived the extension host`);
      console.log(scenario.name === "both" ? `PASS (no bridge commands: ${rec.noBridgeCommands}; views checked: ${rec.viewsChecked}; permission modes and operations: ${rec.operationsRan}; browser block ran: ${rec.browserRan} via ${rec.browserBackend})` : "PASS");
    } catch (e) {
      failed++;
      console.log(`FAIL\n${String(e?.message ?? e).split("\n").slice(0, 6).join("\n")}`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}
process.exit(failed ? 1 : 0);
