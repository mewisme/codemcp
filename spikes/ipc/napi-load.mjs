// Loads the NAPI addon the way the Workspace extension will (require of a .node file) and calls it.
import { createRequire } from 'node:module';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const require = createRequire(import.meta.url);
const [, , file] = process.argv;
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-napi-')), 'x.node');
fs.copyFileSync(file, tmp); // dlopen a copy: avoids locking the build output on Windows
const m = require(tmp);
const out = { version: m.nativeVersion(), add: await m.asyncAdd(40, 2), sqlite: m.sqliteProbe(path.join(path.dirname(tmp), 'c.db')) };
let overflow; try { await m.asyncAdd(9223372036854775807n, 1n); } catch (e) { overflow = String(e.message || e); }
out.overflowError = overflow;
console.log(JSON.stringify(out));
// negative: corrupt binary must throw a catchable error, not crash the host
fs.writeFileSync(tmp + '.bad.node', Buffer.from('MZ not a real addon'));
try { require(tmp + '.bad.node'); console.log('CORRUPT_LOADED_UNEXPECTEDLY'); process.exit(1); } catch (e) { console.log('corrupt_binary_rejected: ' + String(e.message).split('\n')[0].slice(0, 80)); }
