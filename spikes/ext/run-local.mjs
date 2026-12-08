// Launches an editor with both spike extensions as development extensions in ONE local window, collects results.
// usage: node run-local.mjs --vscode 1.149.0 | --exe <path-to-Cursor.exe> [--untrusted] [--label name]
import { downloadAndUnzipVSCode } from '@vscode/test-electron';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const label = opt('--label') ?? opt('--vscode') ?? 'editor';
let exe = opt('--exe');
if (!exe) exe = await downloadAndUnzipVSCode(opt('--vscode') ?? 'stable');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-spike-run-'));
const fixture = path.join(work, 'fixture');
fs.cpSync(path.join(here, 'fixture'), fixture, { recursive: true });
execFileSync('git', ['init', '-q'], { cwd: fixture });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.'], { cwd: fixture });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init'], { cwd: fixture });
const out = path.join(work, 'result.json');
const current = argv.includes('--current-session'); // reuse the user's logged-in profile (no isolated dirs)
const args = [...(current ? [] : ['--user-data-dir', path.join(work, 'ud'), '--extensions-dir', path.join(work, 'ext')]), '--extensionDevelopmentPath=' + path.join(here, 'ui'), '--extensionDevelopmentPath=' + path.join(here, 'workspace'), '--skip-welcome', '--skip-release-notes', '--disable-gpu', '--new-window', ...(argv.includes('--untrusted') ? [] : ['--disable-workspace-trust']), fixture];
if (current) fs.writeFileSync(path.join(os.tmpdir(), 'codemcp-spike-trigger.json'), JSON.stringify({ out, close: '1', fixture }));
const child = spawn(exe, args, { env: { ...process.env, CODEMCP_SPIKE_OUT: out, CODEMCP_SPIKE_CLOSE: '1', ELECTRON_RUN_AS_NODE: undefined }, stdio: 'ignore', detached: false });
const deadline = Date.now() + 180000;
while (!fs.existsSync(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
if (!fs.existsSync(out)) { console.log('NO RESULT (timeout)'); if (!current) { try { child.kill(); } catch {} } process.exit(2); }
const res = JSON.parse(fs.readFileSync(out, 'utf8'));
// window was asked to close: wait for the UI extension host to die, then require the managed child to be gone too
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
let orphan = null; let parentGone = null;
if (fs.existsSync(out + '.child')) {
  const c = JSON.parse(fs.readFileSync(out + '.child', 'utf8')); res.gatewayChildPid = c.pid;
  const end = Date.now() + 30000;
  while (Date.now() < end && isAlive(c.extHostPid)) await new Promise((r) => setTimeout(r, 500));
  parentGone = !isAlive(c.extHostPid);
  await new Promise((r) => setTimeout(r, 3000));
  orphan = parentGone && isAlive(c.pid) ? c.pid : null;
  res.extensionHostExitedAfterWindowClose = parentGone;
  if (!parentGone && !current) {
    // closeWindow did not end the host (editor-specific); hard-kill the extension host = crash/reload equivalent
    try { execFileSync('taskkill', ['/F', '/PID', String(c.extHostPid)], { stdio: 'ignore' }); } catch {}
    await new Promise((r) => setTimeout(r, 4000));
    res.hostKillFallback = { hostGone: !isAlive(c.extHostPid), childGone: !isAlive(c.pid) };
    res.results.push({ k: 'lifecycle.child_exits_when_extension_host_killed', ok: res.hostKillFallback.hostGone && res.hostKillFallback.childGone, detail: JSON.stringify(res.hostKillFallback) });
  }
  if (!parentGone) res.note = 'window close did not terminate the extension host within 30s; orphan check inconclusive';
}
res.orphanAfterWindowClose = orphan !== null;
res.results.push({ k: 'lifecycle.child_exits_after_window_close', ok: orphan === null && parentGone === true, detail: parentGone ? (orphan === null ? '' : 'ORPHAN pid ' + orphan) : 'inconclusive: extension host still alive' });
const cpid = res.gatewayChildPid; if (cpid) try { process.kill(cpid); } catch {}
if (!current) { try { child.kill(); } catch {} try { execFileSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }); } catch {} } // never tear down a shared, logged-in instance
fs.mkdirSync(path.join(here, 'evidence'), { recursive: true });
fs.writeFileSync(path.join(here, 'evidence', `local-${label}.json`), JSON.stringify(res, null, 2).replace(/[A-Za-z]:\\\\Users\\\\[^"\\]+/g, '<home>'));
for (const r of res.results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.k} ${r.detail ?? ''}`);
console.log(JSON.stringify({ editor: res.editor, version: res.version, workspaceHost: res.workspaceHost?.platform, failed: res.results.filter((r) => !r.ok).length }));
fs.rmSync(work, { recursive: true, force: true });
