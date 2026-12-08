// Remote-WSL variant: UI extension runs locally (Windows), Workspace extension + fixture live inside WSL.
// Uses the current logged-in editor session (no isolated profile). usage: node run-wsl.mjs <exe> <distro> <label>
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const [exe, distro, label] = process.argv.slice(2);
const wsl = (cmd) => execFileSync('wsl', ['-d', distro, '--', 'bash', '-lc', cmd], { encoding: 'utf8' });
const stamp = Date.now();
const rroot = `/tmp/cm-spike-${stamp}`;
const wslHere = wsl(`wslpath -a '${here.replace(/\\/g, '/')}'`).trim();
wsl(`mkdir -p ${rroot} && cp '${wslHere}/workspace.vsix' ${rroot}/workspace.vsix && cp -r '${wslHere}/fixture' ${rroot}/fixture && cd ${rroot}/fixture && git init -q && git -c user.name=t -c user.email=t@example.invalid add . && git -c user.name=t -c user.email=t@example.invalid commit -qm init`);
// Install route under test: the workspace-kind VSIX is installed INTO the remote server (what Marketplace dependency install does)
console.log(wsl(`~/.cursor-server/bin/*/bin/cursor-server --install-extension ${rroot}/workspace.vsix 2>&1 | tail -2`).trim());
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-spike-wsl-'));
const out = path.join(work, 'result.json');
fs.writeFileSync(path.join(os.tmpdir(), 'codemcp-spike-trigger.json'), JSON.stringify({ out, close: '1' })); // no fixture filter: remote folder paths differ
const args = ['--remote', `wsl+${distro}`, `--extensionDevelopmentPath=${path.join(here, 'ui')}`, '--new-window', `${rroot}/fixture`];
const child = spawn(exe, args, { stdio: 'ignore' });
const deadline = Date.now() + 240000;
while (!fs.existsSync(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1000));
fs.rmSync(path.join(os.tmpdir(), 'codemcp-spike-trigger.json'), { force: true });
if (!fs.existsSync(out)) { console.log('NO RESULT (timeout)'); process.exit(2); }
const res = JSON.parse(fs.readFileSync(out, 'utf8'));
await new Promise((r) => setTimeout(r, 4000));
try { wsl(`~/.cursor-server/bin/*/bin/cursor-server --uninstall-extension codemcp-spike.workspace 2>&1 | tail -1; rm -rf ${rroot}`); } catch {}
fs.mkdirSync(path.join(here, 'evidence'), { recursive: true });
fs.writeFileSync(path.join(here, 'evidence', `wsl-${label}.json`), JSON.stringify(res, null, 2).replace(/[A-Za-z]:\\\\Users\\\\[^"\\]+/g, '<home>'));
for (const r of res.results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.k} ${r.detail ?? ''}`);
console.log(JSON.stringify({ editor: res.editor, version: res.version, uiPlatform: res.uiHost?.platform, workspaceHost: res.workspaceHost?.platform, workspaceRemote: res.workspaceHost?.remoteName, failed: res.results.filter((r) => !r.ok).length }));
