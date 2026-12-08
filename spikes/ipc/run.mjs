// Phase 0 spike 2/4: managed child lifecycle + local IPC across two clients + no TCP listener.
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const bin = process.argv[2];
const isWin = process.platform === 'win32';
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-ipc-'));
const name = `codemcp-spike-${process.pid}`;
const endpoint = isWin ? `\\\\.\\pipe\\${name}` : path.join(stateDir, 'ipc.sock');
const results = [];
const rec = (k, ok, detail = '') => { results.push({ k, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${k} ${detail}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function frame(obj, rawLen) {
  const body = Buffer.from(JSON.stringify(obj));
  const h = Buffer.alloc(4); h.writeUInt32LE(rawLen ?? body.length);
  return Buffer.concat([h, rawLen ? Buffer.alloc(0) : body]);
}
function rpc(obj, rawLen) {
  return new Promise((resolve, reject) => {
    const s = net.connect(endpoint);
    let buf = Buffer.alloc(0);
    s.on('error', reject);
    s.on('connect', () => s.write(frame(obj, rawLen)));
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) { s.destroy(); resolve(JSON.parse(buf.subarray(4, 4 + buf.readUInt32LE(0)))); }
    });
    s.on('close', () => { if (!buf.length) resolve(null); });
    setTimeout(() => reject(new Error('timeout')), 5000);
  });
}

// parent process that owns the gateway child
const parent = spawn(process.execPath, [new URL('./parent.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), bin, stateDir, name], { stdio: ['ignore', 'pipe', 'inherit'] });
const ready = await new Promise((res, rej) => { parent.stdout.on('data', (d) => { const m = /"pid":(\d+)/.exec(d.toString()); if (m) res(+m[1]); }); setTimeout(() => rej(new Error('gateway not ready')), 10000); });
rec('gateway.ready', ready > 0, `pid=${ready}`);

// two "windows" talk to the same gateway concurrently
const [a, b] = await Promise.all([rpc({ window: 'A', n: 1 }), rpc({ window: 'B', n: 2 })]);
rec('ipc.two_clients', a?.echo?.window === 'A' && b?.echo?.window === 'B' && a.pid === b.pid, `pid=${a?.pid}`);

// bounded frames
const big = await rpc({}, 10 * 1024 * 1024);
rec('ipc.oversize_rejected', big?.error === 'PayloadTooLarge');
const bad = await new Promise((res) => { const s = net.connect(endpoint); s.on('connect', () => { const g = Buffer.from('not json'); const h = Buffer.alloc(4); h.writeUInt32LE(g.length); s.write(Buffer.concat([h, g])); }); let buf = Buffer.alloc(0); s.on('data', (d) => { buf = Buffer.concat([buf, d]); if (buf.length >= 4 + buf.readUInt32LE(0)) { s.destroy(); res(JSON.parse(buf.subarray(4))); } }); });
rec('ipc.malformed_rejected', bad.error === 'Malformed');

// single owner
const second = spawnSync(bin, [stateDir, name], { encoding: 'utf8', timeout: 10000 });
rec('owner.second_instance_denied', second.status === 3 && second.stdout.includes('owner_busy'), `exit=${second.status}`);

// no TCP listener
if (isWin) {
  const ns = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' });
  const hit = ns.split('\n').filter((l) => /LISTENING/.test(l) && new RegExp(`\\s${ready}\\s*$`).test(l.trim() ? l.trimEnd() : l));
  rec('net.no_tcp_listener', hit.length === 0, `listening_sockets_for_pid=${hit.length}`);
  const sddl = spawnSync(bin, ['--dump-acl', name], { encoding: 'utf8' }).stdout.trim();
  // expect owner + protected DACL with exactly one user ACE; no WD (Everyone) / AN (anonymous) / BU / AU entries
  rec('ipc.pipe_acl_user_only', /D:P\(A;;(GA|FA);;;S-1-5-21/.test(sddl) && (sddl.match(/\(A;/g) || []).length === 1 && !/;;;(WD|AN|BU|AU)\)/.test(sddl), `ace_count=${(sddl.match(/\(A;/g) || []).length}`);
  console.log('SDDL(redacted)=', sddl.replace(/S-1-5-21-[\d-]+/g, 'S-1-5-21-<redacted>'));
} else {
  const ns = execFileSync('ss', ['-ltnp'], { encoding: 'utf8' });
  rec('net.no_tcp_listener', !ns.includes(`pid=${ready},`));
  const st = fs.statSync(endpoint); const dm = fs.statSync(stateDir).mode & 0o777;
  rec('ipc.socket_perms', (st.mode & 0o777) === 0o600 && dm === 0o700, `sock=${(st.mode & 0o777).toString(8)} dir=${dm.toString(8)}`);
}

// kill the parent hard (= extension host crash / window close): child must exit, lock must free
if (isWin) execFileSync('taskkill', ['/F', '/PID', String(parent.pid)]); else process.kill(parent.pid, 'SIGKILL');
let gone = false; for (let i = 0; i < 50; i++) { if (!alive(ready)) { gone = true; break; } await sleep(100); }
rec('lifecycle.child_exits_when_parent_killed', gone, gone ? '' : 'ORPHAN LEFT');
if (!gone) try { process.kill(ready, 'SIGKILL'); } catch {}
const again = spawnSync(bin, [stateDir, name + '-2'], { input: '', encoding: 'utf8', timeout: 10000 });
rec('owner.lock_released_after_kill', again.stdout.includes('"ready"'), '');
fs.rmSync(stateDir, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ total: results.length, failed: failed.length }));
process.exit(failed.length ? 1 : 0);
