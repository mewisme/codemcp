// Extension-host integration tests against real VS Code builds.
// usage: node run.mjs [--versions 1.147.0,stable,insiders]   (the oldest supported VS Code, Stable and Insiders)
import { downloadAndUnzipVSCode, runTests } from "@vscode/test-electron";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const versions = (process.argv.includes("--versions") ? process.argv[process.argv.indexOf("--versions") + 1] : "1.147.0,stable,insiders").split(",");
const exe = process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway";
for (const need of [join(root, "extensions/codemcp/dist/extension.js"), join(root, "extensions/codemcp/bin", exe)]) {
  if (!existsSync(need)) throw new Error(`missing build output (run \`pnpm build\`): ${need.replace(root, ".")}`);
}
// A system-installed Chromium-family browser for the installed-browser scenario (found like a user would have one).
const findBrowser = () => {
  const roots = process.platform === "win32" ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean) : [];
  const rels = process.platform === "win32" ? ["Microsoft\\Edge\\Application\\msedge.exe", "Google\\Chrome\\Application\\chrome.exe"] : process.platform === "darwin" ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"] : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
  const cands = process.platform === "win32" ? roots.flatMap((b) => rels.map((r) => join(b, r))) : rels;
  return cands.find((p) => existsSync(p));
};
const testBrowser = findBrowser();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;

for (const version of versions) {
  const vscodeExecutablePath = await downloadAndUnzipVSCode(version);
  for (const scenario of [
    { name: "both", dev: ["extensions/codemcp", "integration-tests/debug-fixture"], suite: "suite-both.cjs" },
  ]) {
    const work = mkdtempSync(join(tmpdir(), "codemcp-it-"));
    const userData = join(work, "user");
    mkdirSync(join(userData, "User"), { recursive: true });
    writeFileSync(join(userData, "User", "settings.json"), JSON.stringify({ "codemcp.browser.headless": true, "codemcp.localHttp.enabled": true, "security.workspace.trust.enabled": false, "telemetry.telemetryLevel": "off", "update.mode": "none" }));
    const folder = join(work, "workspace");
    cpSync(join(here, "fixtures/workspace"), folder, { recursive: true });
    const out = join(work, "out.json");
    process.stdout.write(`[${version}] ${scenario.name} ... `);
    try {
      await runTests({
        vscodeExecutablePath,
        extensionDevelopmentPath: scenario.dev.map((d) => join(root, d)),
        extensionTestsPath: join(here, "host", scenario.suite),
        launchArgs: [folder, "--user-data-dir", userData, "--extensions-dir", join(work, "ext"), "--disable-gpu", "--disable-workspace-trust"],
        extensionTestsEnv: { CODEMCP_TEST_OUT: out, ...(testBrowser ? { CODEMCP_TEST_BROWSER: testBrowser } : {}), CODEMCP_STATE_DIR: join(work, "state") },
      });
      // After the window closed, the gateway child must be gone (no orphan).
      const rec = JSON.parse(readFileSync(out, "utf8"));
      let gone = false;
      for (let i = 0; i < 40 && !gone; i++) { gone = !alive(rec.gatewayPid); if (!gone) await sleep(250); }
      if (!gone) throw new Error(`gateway pid ${rec.gatewayPid} outlived the extension host`);
      console.log(`PASS (no bridge commands: ${rec.noBridgeCommands}; views checked: ${rec.viewsChecked}; permission modes and operations: ${rec.operationsRan}; browser block ran: ${rec.browserRan} via ${rec.browserBackend}; installed browser: ${rec.externalRan}; Integrated Browser debug type: ${rec.integratedBrowserType})`);
    } catch (e) {
      failed++;
      console.log(`FAIL\n${String(e?.message ?? e).split("\n").slice(0, 6).join("\n")}`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}
process.exit(failed ? 1 : 0);
