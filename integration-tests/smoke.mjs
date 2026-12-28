// Clean-install smoke test of the release-candidate VSIX files in real VS Code builds, with no Rust toolchain on PATH.
// usage: node smoke.mjs [--versions 1.82.0,stable,insiders]   (run `pnpm package` for this platform first)
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from "@vscode/test-electron";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const target = `${process.platform}-${process.arch}`;
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const vsix = [join(root, "dist-vsix", `codemcp-${version}-${target}.vsix`)];
for (const f of vsix) if (!existsSync(f)) throw new Error(`missing ${f.replace(root, ".")}; run \`pnpm package\``);
const versions = (process.argv.includes("--versions") ? process.argv[process.argv.indexOf("--versions") + 1] : process.env.CODEMCP_VSCODE_VERSIONS || "1.82.0,stable,insiders").split(",");
// No Rust toolchain: drop every PATH entry that mentions cargo or rustup
const cleanPath = (process.env.PATH ?? "").split(delimiter).filter((p) => !/cargo|rustup/i.test(p)).join(delimiter);
let failed = 0;
for (const v of versions) {
  const exe = await downloadAndUnzipVSCode(v);
  const work = mkdtempSync(join(tmpdir(), "codemcp-smoke-"));
  const userData = join(work, "user");
  const extDir = join(work, "ext");
  mkdirSync(join(userData, "User"), { recursive: true });
  const folder = join(work, "workspace");
  cpSync(join(here, "fixtures/workspace"), folder, { recursive: true });
  const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(exe);
  const inst = spawnSync(cli, [...cliArgs, "--extensions-dir", extDir, "--user-data-dir", userData, ...vsix.flatMap((f) => ["--install-extension", f])], { encoding: "utf8", env: { ...process.env, PATH: cleanPath }, shell: process.platform === "win32" });
  const installed = readdirSync(extDir).filter((d) => d.startsWith("mewisme."));
  process.stdout.write(`[${v}] clean install of ${installed.join(", ") || "nothing"} ... `);
  if (installed.length !== 1) { failed++; console.log(`FAIL\n${(inst.stdout + inst.stderr).slice(0, 600)}`); continue; }
  try {
    await runTests({
      vscodeExecutablePath: exe,
      extensionDevelopmentPath: join(here, "helper-ext"),
      extensionTestsPath: join(here, "host", "suite-smoke.cjs"),
      launchArgs: [folder, "--user-data-dir", userData, "--extensions-dir", extDir, "--disable-gpu", "--disable-workspace-trust"],
      extensionTestsEnv: { CODEMCP_TEST_OUT: join(work, "out.json"), CODEMCP_STATE_DIR: join(work, "state"), CODEMCP_CONFIG_DIR: join(work, "config"), CODEMCP_BROWSER_HEADLESS: "1", PATH: cleanPath },
    });
    // the suite writes its record only after its last assertion; the gateway must be gone once the window closed
    const rec = JSON.parse(readFileSync(join(work, "out.json"), "utf8"));
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) { gone = !alive(rec.gatewayPid); if (!gone) await new Promise((r) => setTimeout(r, 250)); }
    if (!gone) throw new Error(`gateway pid ${rec.gatewayPid} outlived the editor`);
    console.log("PASS (suite completed, gateway exited with the window)");
  } catch (e) {
    failed++;
    console.log(`FAIL\n${String(e?.message ?? e).split("\n").slice(0, 6).join("\n")}`);
  }
}
process.exit(failed ? 1 : 0);
