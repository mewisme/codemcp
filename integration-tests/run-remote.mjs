// Remote-WSL end-to-end: UI companion runs locally (dev extension), the workspace companion is INSTALLED as a
// VSIX into the WSL server, and the real suite is driven through the user's logged-in editor session.
// usage: node run-remote.mjs <editor-exe> <wsl-distro>      (run `node scripts/package.mjs --target linux-x64` first)
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const [exe, distro] = process.argv.slice(2);
if (!exe || !distro) throw new Error("usage: run-remote.mjs <editor-exe> <wsl-distro>");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const vsix = join(root, "dist-vsix", `codemcp-workspace-${version}-linux-x64.vsix`);
if (!existsSync(vsix)) throw new Error("missing linux-x64 workspace VSIX; run `node scripts/package.mjs --target linux-x64`");
const wsl = (cmd) => execFileSync("wsl", ["-d", distro, "--", "bash", "-lc", cmd], { encoding: "utf8" });
const remoteRoot = `/tmp/codemcp-it-${Date.now()}`;
const wslVsix = wsl(`wslpath -a '${vsix.replace(/\\/g, "/")}'`).trim();
const server = "~/.cursor-server/bin/*/bin/cursor-server";
wsl(`mkdir -p ${remoteRoot}/workspace && printf 'hello\\n' > ${remoteRoot}/workspace/a.txt`);
console.log(wsl(`${server} --install-extension '${wslVsix}' 2>&1 | tail -1`).trim());
// Agents: build the labelled fake agent program inside the distro and point the machine-scoped setting at it.
const fake = wsl(`cd '${wsl(`wslpath -a '${root.replace(/\\/g, "/")}'`).trim()}' && CARGO_TARGET_DIR=$HOME/.cache/cm-target cargo build -p codemcp-agents --bin fake-codex >&2 && echo $HOME/.cache/cm-target/debug/fake-codex`).trim();
const settingsPath = "~/.cursor-server/data/Machine/settings.json";
wsl(`mkdir -p ~/.cursor-server/data/Machine && printf '{"codemcp.agents.codexPath": "%s", "codemcp.browser.headless": true}' '${fake}' > ${settingsPath}`);
const work = mkdtempSync(join(tmpdir(), "codemcp-it-remote-"));
const out = join(work, "out.json");
writeFileSync(join(tmpdir(), "codemcp-it-trigger.json"), JSON.stringify({ out, close: true, env: { CODEMCP_FAKE_CODEX: fake }, suite: "suite-both.cjs" }));
spawn(exe, ["--remote", `wsl+${distro}`, `--extensionDevelopmentPath=${join(root, "extensions/ui")}`, `--extensionDevelopmentPath=${join(here, "helper-ext")}`, "--new-window", `${remoteRoot}/workspace`], { stdio: "ignore", detached: true }).unref();
const end = Date.now() + 240_000;
while (!existsSync(`${out}.result`) && Date.now() < end) await new Promise((r) => setTimeout(r, 1000));
rmSync(join(tmpdir(), "codemcp-it-trigger.json"), { force: true });
let ok = false;
if (existsSync(`${out}.result`)) {
  const r = JSON.parse(readFileSync(`${out}.result`, "utf8"));
  ok = r.ok;
  const rec = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : {};
  console.log(r.ok ? `PASS remote workspace host: remote=${rec.remoteName} platform=${rec.platform}` : `FAIL ${r.error}`);
} else console.log("FAIL timeout waiting for the remote window");
try { wsl(`rm -f ${settingsPath}; ${server} --uninstall-extension mewisme.codemcp-workspace 2>&1 | tail -1; rm -rf ${remoteRoot}`); } catch { /* best effort */ }
rmSync(work, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
