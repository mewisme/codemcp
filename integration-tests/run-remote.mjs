// Remote end-to-end of the INSTALLED single extension on an official VS Code remote host (Remote - WSL): the Linux VSIX and a
// tiny test helper are installed on the remote side, a Remote-WSL window is opened in a downloaded official VS Code with its own
// throw-away profile, and the clean-install smoke suite runs INSIDE the remote extension host (where the extension itself runs).
// Proves where the extension activates, that its gateway and native module work on the remote host, and that exactly one CodeMCP
// extension is installed.
// usage: node run-remote.mjs <wsl-distro> [stable|insiders|<x.y.z>]   (run `node scripts/package.mjs --target linux-x64` first)
import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const [distro, version = "stable"] = process.argv.slice(2);
if (!distro) throw new Error("usage: run-remote.mjs <wsl-distro> [stable|insiders|<x.y.z>]");
const pkgVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const vsix = join(root, "dist-vsix", `codemcp-${pkgVersion}-linux-x64.vsix`);
if (!existsSync(vsix)) throw new Error("missing linux-x64 VSIX; run `node scripts/package.mjs --target linux-x64`");
const wsl = (cmd) => execFileSync("wsl", ["-d", distro, "--", "bash", "-lc", cmd], { encoding: "utf8" });

const exe = await downloadAndUnzipVSCode(version);
const editorRoot = [dirname(exe), ...readdirSync(dirname(exe)).map((d) => join(dirname(exe), d))].find((d) => existsSync(join(d, "resources", "app", "product.json")));
const product = JSON.parse(readFileSync(join(editorRoot, "resources", "app", "product.json"), "utf8"));
const cli = join(dirname(exe), "bin", `${product.applicationName}${process.platform === "win32" ? ".cmd" : ""}`);
const serverHome = product.quality === "insider" ? "~/.vscode-server-insiders" : "~/.vscode-server";
const serverDir = `${serverHome}/bin/${product.commit}`;
const serverBin = product.quality === "insider" ? "code-server-insiders" : "code-server";
const wslPath = (p) => wsl(`wslpath -a '${p.replace(/\\/g, "/")}'`).trim();
// The remote side needs the server of this exact build: take it from the editor's own download service when it is not there yet.
wsl(`test -x ${serverDir}/bin/${serverBin} || (mkdir -p ${serverDir} && curl -fsSL https://update.code.visualstudio.com/commit:${product.commit}/server-linux-x64/${product.quality === "insider" ? "insider" : "stable"} | tar xz --strip-components=1 -C ${serverDir})`);
console.log(`editor: ${product.nameLong} ${product.version} (${product.commit.slice(0, 10)}), remote host: ${distro}`);

const work = mkdtempSync(join(tmpdir(), "codemcp-it-remote-"));
const profile = ["--user-data-dir", join(work, "user"), "--extensions-dir", join(work, "ext")];
mkdirSync(join(work, "user", "User"), { recursive: true });
const code = (...args) => execFileSync(cli, [...profile, ...args], { encoding: "utf8", shell: process.platform === "win32", stdio: ["ignore", "pipe", "pipe"] });
code("--install-extension", "ms-vscode-remote.remote-wsl");

// Test helper VSIX (workspace side, so it runs beside the extension): the suite files travel inside it.
const stage = join(work, "helper");
cpSync(join(here, "helper-ext"), stage, { recursive: true });
cpSync(join(here, "host"), join(stage, "host"), { recursive: true });
const helperVsix = join(work, "helper.vsix");
execFileSync(process.execPath, [join(root, "node_modules/@vscode/vsce/vsce"), "package", "--no-dependencies", "--allow-missing-repository", "--skip-license", "-o", helperVsix], { cwd: stage, stdio: "ignore" });

const extDir = `${serverHome}/extensions`;
// Removing the directories is not enough: the server also keeps a registry (extensions.json) and an obsolete list, and it refuses to
// reinstall a version it still lists. Drop exactly the entries of the two extensions this test installs.
const forgetInstalled = () => wsl(`cd ${extDir} 2>/dev/null && node -e 'const fs=require("fs");const mine=(s)=>/^(mewisme\\.codemcp|codemcp-test\\.codemcp-test-helper)(-|$)/.test(s);try{const j=JSON.parse(fs.readFileSync("extensions.json","utf8")).filter((e)=>!mine(e.identifier.id));fs.writeFileSync("extensions.json",JSON.stringify(j))}catch{}try{const o=JSON.parse(fs.readFileSync(".obsolete","utf8"));for(const k of Object.keys(o))if(mine(k))delete o[k];fs.writeFileSync(".obsolete",JSON.stringify(o))}catch{}' || true`);
const clean = (extra = "") => { try { wsl(`rm -f /tmp/codemcp-it-trigger.json; rm -rf ${extDir}/mewisme.codemcp-* ${extDir}/codemcp-test.codemcp-test-helper-* ${extra}`); forgetInstalled(); } catch { /* nothing installed yet */ } };
clean();
const remoteRoot = `/tmp/codemcp-it-${Date.now()}`;
const out = `${remoteRoot}/out.json`;
wsl(`mkdir -p ${remoteRoot}/workspace ${remoteRoot}/state && printf 'hello\\n' > ${remoteRoot}/workspace/a.txt`);
// The server of this build installs into itself (the editor CLI would install into the local profile instead).
for (const f of [vsix, helperVsix]) console.log(wsl(`${serverDir}/bin/${serverBin} --install-extension '${wslPath(f)}' 2>&1 | tail -1`).trim());
console.log("installed on the remote host:", wsl(`ls ${extDir} | grep -E '^(mewisme|codemcp-test)\\.' || true`).trim().split("\n").join(", "));
wsl(`printf '%s' '${JSON.stringify({ out, close: true, env: {}, suite: "suite-smoke.cjs" })}' > /tmp/codemcp-it-trigger.json`);
const editor = spawn(exe, [...profile, "--disable-workspace-trust", "--remote", `wsl+${distro}`, "--new-window", `${remoteRoot}/workspace`], { stdio: "ignore", detached: true });
editor.unref();
const end = Date.now() + 300_000;
const probe = (f) => { try { return wsl(`cat ${f} 2>/dev/null`); } catch { return ""; } };
while (!probe(`${out}.result`) && Date.now() < end) await new Promise((r) => setTimeout(r, 2000));
let ok = false;
const res = probe(`${out}.result`);
if (res) {
  const r = JSON.parse(res);
  ok = r.ok;
  console.log(r.ok ? `PASS remote workspace host (suite-smoke, installed single extension, ${product.nameLong} ${product.version})` : `FAIL ${r.error}`);
} else console.log("FAIL timeout waiting for the remote window");
// VS Code keeps a remote extension host alive for a grace period after its window closes, so the gateway it started may still be
// running. It belongs to the copy of the extension this run installed and is deleted next: stop it so it cannot hold the state
// directory of the next run on this machine.
if (ok) {
  const pattern = `$HOME/${serverHome.slice(2)}/extensions/mewisme.codemcp-.*codemcp-gateway`;
  try { wsl(`pkill -f "${pattern}" || true`); } catch { /* none running */ }
}
// The helper closes the window; make sure no process of this run's editor lingers.
if (process.platform === "win32" && editor.pid) { try { execFileSync("taskkill", ["/pid", String(editor.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* already gone */ } }
clean(remoteRoot);
await new Promise((r) => setTimeout(r, 4000));
try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 }); } catch { /* the editor still holds its profile: it is a temp folder */ }
process.exit(ok ? 0 : 1);
