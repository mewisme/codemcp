// usage: node run-cursor.mjs <cursor-exe> <wsl-distro>   (local window with the dev extension, then a Remote-WSL window with the VSIX installed)
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const [exe, distro] = process.argv.slice(2);
const wsl = (c) => execFileSync("wsl", ["-d", distro, "--", "bash", "-lc", c], { encoding: "utf8" });
const out = {};
const local = join(tmpdir(), "cm-ib-live-local-win32.json");
rmSync(local, { force: true });
spawn(exe, [`--extensionDevelopmentPath=${join(here, "live")}`, "--new-window", tmpdir()], { stdio: "ignore", detached: true }).unref();
for (let i = 0; i < 40 && !existsSync(local); i++) await new Promise((r) => setTimeout(r, 1500));
out.cursorLocal = existsSync(local) ? JSON.parse(readFileSync(local, "utf8")) : "no record";
const server = "~/.cursor-server/bin/*/bin/cursor-server";
const vsix = wsl(`wslpath -a '${join(here, "live.vsix").replace(/\\/g, "/")}'`).trim();
wsl(`${server} --install-extension '${vsix}' 2>&1 | tail -1; rm -f /tmp/cm-ib-live-*.json`);
spawn(exe, ["--remote", `wsl+${distro}`, "--new-window", "/tmp"], { stdio: "ignore", detached: true }).unref();
for (let i = 0; i < 40; i++) { try { wsl("test -f /tmp/cm-ib-live-host-linux.json"); break; } catch { await new Promise((r) => setTimeout(r, 1500)); } }
try { out.cursorRemoteWsl = JSON.parse(wsl("cat /tmp/cm-ib-live-host-linux.json")); } catch { out.cursorRemoteWsl = "no record"; }
try { wsl(`${server} --uninstall-extension spike.spike-ib-live 2>&1 | tail -1; rm -f /tmp/cm-ib-live-*.json`); } catch {}
const slim = (r) => typeof r === "string" ? r : { vscode: r.vscode, appName: r.appName, remoteName: r.remoteName, openBrowserTabApi: r.openBrowserTabApi, debuggerTypes: (r.debuggerTypes || []).map((d) => d.type), startDebugging: r.startDebugging, sessions: (r.sessions || []).map((s) => s.type), proxy: r.proxy, error: r.error };
console.log(JSON.stringify({ cursorLocal: slim(out.cursorLocal), cursorRemoteWsl: slim(out.cursorRemoteWsl) }, null, 1));
