// Remote end-to-end of the INSTALLED single extension: the Linux VSIX and a tiny test helper are installed into the
// editor's server inside WSL, a Remote-WSL window is opened in the user's logged-in editor, and the clean-install smoke
// suite runs INSIDE the remote extension host (where the extension itself runs). Proves where the extension activates,
// that its gateway and native module work on the remote host, and that exactly one CodeMCP extension is installed.
// usage: node run-remote.mjs <editor-exe> <wsl-distro> [cursor|code]     (run `node scripts/package.mjs --target linux-x64` first)
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const [exe, distro, flavour = "cursor"] = process.argv.slice(2);
if (!exe || !distro) throw new Error("usage: run-remote.mjs <editor-exe> <wsl-distro> [cursor|code]");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const vsix = join(root, "dist-vsix", `codemcp-${version}-linux-x64.vsix`);
if (!existsSync(vsix)) throw new Error("missing linux-x64 VSIX; run `node scripts/package.mjs --target linux-x64`");
const wsl = (cmd) => execFileSync("wsl", ["-d", distro, "--", "bash", "-lc", cmd], { encoding: "utf8" });
const wslPath = (p) => wsl(`wslpath -a '${p.replace(/\\/g, "/")}'`).trim();
const server = flavour === "cursor" ? "~/.cursor-server/bin/*/bin/cursor-server" : "~/.vscode-server/bin/*/bin/code-server";

// Test helper VSIX (kind workspace-first so it runs beside the extension): the suite files travel inside it.
const work = mkdtempSync(join(tmpdir(), "codemcp-it-remote-"));
const stage = join(work, "helper");
cpSync(join(here, "helper-ext"), stage, { recursive: true });
cpSync(join(here, "host"), join(stage, "host"), { recursive: true });
mkdirSync(join(stage, "host"), { recursive: true });
const helperVsix = join(work, "helper.vsix");
execFileSync(process.execPath, [join(root, "node_modules/@vscode/vsce/vsce"), "package", "--no-dependencies", "--allow-missing-repository", "--skip-license", "-o", helperVsix], { cwd: stage, stdio: "ignore" });

const extDir = `~/.${flavour === "cursor" ? "cursor" : "vscode"}-server/extensions`;
// Removing the directories is not enough: the server also keeps a registry (extensions.json) and an obsolete list, and it refuses to
// reinstall a version it still lists ("restart before reinstalling"). Drop exactly the entries of the two extensions this test installs.
const forgetInstalled = () => wsl(`cd ${extDir} 2>/dev/null && node -e 'const fs=require("fs");const mine=(s)=>/^(mewisme\\.codemcp|codemcp-test\\.codemcp-test-helper)(-|$)/.test(s);try{const j=JSON.parse(fs.readFileSync("extensions.json","utf8")).filter((e)=>!mine(e.identifier.id));fs.writeFileSync("extensions.json",JSON.stringify(j))}catch{}try{const o=JSON.parse(fs.readFileSync(".obsolete","utf8"));for(const k of Object.keys(o))if(mine(k))delete o[k];fs.writeFileSync(".obsolete",JSON.stringify(o))}catch{}' || true`);
{
  try { wsl(`rm -rf ${extDir}/mewisme.codemcp-* ${extDir}/codemcp-test.codemcp-test-helper-*`); forgetInstalled(); } catch { /* nothing installed yet */ }
}
const remoteRoot = `/tmp/codemcp-it-${Date.now()}`;
const out = `${remoteRoot}/out.json`;
wsl(`mkdir -p ${remoteRoot}/workspace ${remoteRoot}/state && printf 'hello\\n' > ${remoteRoot}/workspace/a.txt`);
for (const f of [vsix, helperVsix]) console.log(wsl(`${server} --install-extension '${wslPath(f)}' 2>&1 | tail -1`).trim());
const installed = wsl(`ls ~/.${flavour === "cursor" ? "cursor" : "vscode"}-server/extensions | grep -E '^(mewisme|codemcp-test)\\.' || true`).trim().split("\n");
console.log("installed on the remote host:", installed.join(", "));
wsl(`printf '%s' '${JSON.stringify({ out, close: true, env: {}, suite: "suite-smoke.cjs" })}' > /tmp/codemcp-it-trigger.json`);
spawn(exe, ["--remote", `wsl+${distro}`, "--new-window", `${remoteRoot}/workspace`], { stdio: "ignore", detached: true }).unref();
const end = Date.now() + 240_000;
const probe = (f) => { try { return wsl(`cat ${f} 2>/dev/null`); } catch { return ""; } };
while (!probe(`${out}.result`) && Date.now() < end) await new Promise((r) => setTimeout(r, 2000));
let ok = false;
const res = probe(`${out}.result`);
if (res) {
  const r = JSON.parse(res);
  ok = r.ok;
  console.log(r.ok ? `PASS remote workspace host (suite-smoke, installed ${flavour} server extension)` : `FAIL ${r.error}`);
} else console.log("FAIL timeout waiting for the remote window");
// The server's uninstall command does not find VSIX installs reliably; remove exactly the two directories this run installed.
try { wsl(`rm -f /tmp/codemcp-it-trigger.json; rm -rf ${extDir}/mewisme.codemcp-* ${extDir}/codemcp-test.codemcp-test-helper-* ${remoteRoot}`); forgetInstalled(); } catch { /* best effort */ }
rmSync(work, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
