// usage: node run-wsl.mjs <cursor-exe> <distro>
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const [exe, distro] = process.argv.slice(2);
const wsl = (c) => execFileSync("wsl", ["-d", distro, "--", "bash", "-lc", c], { encoding: "utf8" });
const server = "~/.cursor-server/bin/*/bin/cursor-server";
const rows = [];
for (const k of ["a", "b", "c", "d"]) {
  const vsix = wsl(`wslpath -a '${join(here, "gen", `topo-${k}.vsix`).replace(/\\/g, "/")}'`).trim();
  let inst = ""; try { inst = wsl(`${server} --install-extension '${vsix}' 2>&1 | tail -1`).trim(); } catch (e) { inst = "install error"; }
  for (const f of [`topo-${k}-ui-local.json`, `topo-${k}-linux-host.json`]) rmSync(join(tmpdir(), f), { force: true });
  wsl(`rm -f /tmp/topo-${k}-*.json`);
  spawn(exe, ["--remote", `wsl+${distro}`, `--extensionDevelopmentPath=${join(here, "closer")}`, ...(process.argv[4] === "dev" ? [`--extensionDevelopmentPath=${join(here, "gen", k)}`] : []), "--new-window", "/tmp"], { stdio: "ignore", detached: true }).unref();
  await new Promise((r) => setTimeout(r, 45000));
  const local = join(tmpdir(), `topo-${k}-ui-local.json`);
  let remote = ""; try { remote = wsl(`cat /tmp/topo-${k}-linux-host.json 2>/dev/null`); } catch {}
  rows.push({ k, installed: inst, ui: existsSync(local) ? readFileSync(local, "utf8") : null, remote: remote || null });
}
for (const k of ["a", "b", "c", "d"]) { try { wsl(`${server} --uninstall-extension spike.topo-${k} 2>&1 | tail -1`); } catch {} }
console.log(JSON.stringify(rows, null, 1));
