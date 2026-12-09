// usage: node run-wsl.mjs <Code.exe of an official VS Code download> <distro> [dev]
// Installs each variant into the WSL server of that build and opens a Remote-WSL window; with `dev` the same id is also loaded
// locally through --extensionDevelopmentPath. Records where each variant activated.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const [exe, distro] = process.argv.slice(2);
const wsl = (c) => execFileSync("wsl", ["-d", distro, "--", "bash", "-lc", c], { encoding: "utf8" });
const base = [dirname(exe), ...readdirSync(dirname(exe)).map((d) => join(dirname(exe), d))].find((d) => existsSync(join(d, "resources", "app", "product.json")));
const product = JSON.parse(readFileSync(join(base, "resources", "app", "product.json"), "utf8"));
const home = product.quality === "insider" ? "~/.vscode-server-insiders" : "~/.vscode-server";
const server = `${home}/bin/${product.commit}/bin/code-server`;
wsl(`test -x ${server} || (mkdir -p ${home}/bin/${product.commit} && curl -fsSL https://update.code.visualstudio.com/commit:${product.commit}/server-linux-x64/${product.quality === "insider" ? "insider" : "stable"} | tar xz --strip-components=1 -C ${home}/bin/${product.commit})`);
const work = mkdtempSync(join(tmpdir(), "topo-"));
const profile = ["--user-data-dir", join(work, "user"), "--extensions-dir", join(work, "ext")];
mkdirSync(join(work, "user", "User"), { recursive: true });
execFileSync(join(dirname(exe), "bin", "code.cmd"), [...profile, "--install-extension", "ms-vscode-remote.remote-wsl"], { shell: true, stdio: "ignore" });
console.log(`editor: ${product.nameLong} ${product.version}`);
const rows = [];
for (const k of ["a", "b", "c", "d"]) {
  const vsix = wsl(`wslpath -a '${join(here, "gen", `topo-${k}.vsix`).replace(/\\/g, "/")}'`).trim();
  let inst = ""; try { inst = wsl(`${server} --install-extension '${vsix}' 2>&1 | tail -1`).trim(); } catch (e) { inst = "install error"; }
  for (const f of [`topo-${k}-ui-local.json`, `topo-${k}-linux-host.json`]) rmSync(join(tmpdir(), f), { force: true });
  wsl(`rm -f /tmp/topo-${k}-*.json`);
  spawn(exe, [...profile, "--disable-workspace-trust", "--remote", `wsl+${distro}`, `--extensionDevelopmentPath=${join(here, "closer")}`, ...(process.argv[4] === "dev" ? [`--extensionDevelopmentPath=${join(here, "gen", k)}`] : []), "--new-window", "/tmp"], { stdio: "ignore", detached: true }).unref();
  await new Promise((r) => setTimeout(r, 45000));
  const local = join(tmpdir(), `topo-${k}-ui-local.json`);
  let remote = ""; try { remote = wsl(`cat /tmp/topo-${k}-linux-host.json 2>/dev/null`); } catch {}
  rows.push({ k, installed: inst, ui: existsSync(local) ? readFileSync(local, "utf8") : null, remote: remote || null });
}
for (const k of ["a", "b", "c", "d"]) { try { wsl(`rm -rf ${home}/extensions/spike.topo-${k}-*`); } catch {} }
try { rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 1000 }); } catch {}
console.log(JSON.stringify(rows, null, 1));
