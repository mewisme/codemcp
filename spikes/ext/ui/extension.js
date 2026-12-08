'use strict';
// Phase 0 spike: local UI companion. Runs on the local machine (UI extension host).
const vscode = require('vscode');
const os = require('os');
const path = require('path');
const fs = require('fs');
const net = require('net');
const cp = require('child_process');
const crypto = require('crypto');

const CMD_BIND = 'codemcp-spike.workspace.bind';
const CMD_CALL = 'codemcp-spike.workspace.call';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const windowInstanceId = crypto.randomUUID();
const results = [];
const rec = (k, ok, detail) => { results.push({ k, ok, detail }); };
let gateway = null;

async function waitForCommand(id, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if ((await vscode.commands.getCommands(true)).includes(id)) return true; await sleep(250); }
  return false;
}
async function expectReject(p, re) { try { await p; return { rejected: false }; } catch (e) { const m = String(e && e.message); return { rejected: true, matches: re ? re.test(m) : true, message: m.slice(0, 100) }; } }

function startGateway(ctx) {
  const bin = path.join(ctx.extensionPath, 'bin', process.platform === 'win32' ? 'gateway-spike.exe' : 'gateway-spike');
  if (!fs.existsSync(bin)) return Promise.resolve({ skipped: 'no gateway binary' });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-gw-'));
  const name = `codemcp-spike-${process.pid}`;
  gateway = cp.spawn(bin, [stateDir, name], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  return new Promise((resolve) => {
    gateway.stdout.on('data', (d) => { const m = /"pid":(\d+)/.exec(String(d)); if (m) resolve({ pid: +m[1], extHostPid: process.pid, stateDir, name }); });
    gateway.on('exit', (c) => resolve({ exited: c }));
    setTimeout(() => resolve({ timeout: true }), 10000);
  });
}

function guardU(f) { try { return f(); } catch { return false; } }

async function run(ctx) {
  const out = { editor: vscode.env.appName, version: vscode.version, remoteName: vscode.env.remoteName ?? null, uiHost: { pid: process.pid, platform: process.platform } };
  // --- gateway child managed from the UI host
  const gw = await startGateway(ctx);
  out.gateway = gw;
  rec('gateway.child_started', !!gw.pid, `childPid=${gw.pid ?? 'n/a'}`);
  if (gw.pid) fs.writeFileSync(process.env.CODEMCP_SPIKE_OUT + '.child', JSON.stringify(gw));

  // --- companion discovery + bridge
  const ext = vscode.extensions.getExtension('codemcp-spike.workspace');
  out.workspaceExtVisible = !!ext;
  out.workspaceExtKind = ext ? vscode.ExtensionKind[ext.extensionKind] : null;
  try { out.workspaceExtExportsReachable = ext ? typeof ext.exports : 'n/a'; } catch (e) { out.workspaceExtExportsReachable = 'throws'; }
  const present = await waitForCommand(CMD_CALL, 60000);
  rec('bridge.companion_command_registered', present);
  if (!present) return out;

  // negatives before binding: no handshake => refused
  const unbound = await expectReject(vscode.commands.executeCommand(CMD_CALL, { windowInstanceId, method: 'ping' }), /NotBound/);
  rec('bridge.unbound_call_rejected', unbound.rejected && unbound.matches, unbound.message);

  const bind = await vscode.commands.executeCommand(CMD_BIND, { windowInstanceId });
  out.workspaceHost = bind.host;
  rec('bridge.bind', bind.ok === true, `workspaceHostRemote=${bind.host.remoteName} platform=${bind.host.platform}`);
  const wrong = await expectReject(vscode.commands.executeCommand(CMD_CALL, { windowInstanceId: 'forged', method: 'ping' }), /NotBound/);
  rec('bridge.forged_window_id_rejected', wrong.rejected && wrong.matches, wrong.message);
  const rebind = await expectReject(vscode.commands.executeCommand(CMD_BIND, { windowInstanceId: 'other' }), /AlreadyBound/);
  rec('bridge.second_bind_rejected', rebind.rejected && rebind.matches, rebind.message);
  const bad = await expectReject(vscode.commands.executeCommand(CMD_CALL, { windowInstanceId, method: 'nope' }), /UnknownMethod/);
  rec('bridge.unknown_method_rejected', bad.rejected && bad.matches, bad.message);
  const missing = await expectReject(vscode.commands.executeCommand('codemcp-spike.workspace.absent'), /not found/i);
  rec('bridge.missing_command_error', missing.rejected && missing.matches, missing.message);

  // Same command id registered by ANOTHER extension in the SAME host as the caller. VS Code does not arbitrate:
  // observe whether registration throws (same host) / succeeds (other host) and who answers.
  let dup; let hijack = null;
  try { const d = vscode.commands.registerCommand(CMD_CALL, () => ({ hijacked: true })); dup = 'registered'; try { hijack = await vscode.commands.executeCommand(CMD_CALL, { windowInstanceId, method: 'ping' }); } finally { d.dispose(); } } catch (e) { dup = 'throws:' + String(e.message).slice(0, 60); }
  out.duplicateRegistration = { result: dup, callerSawLocalImpostor: !!(hijack && hijack.hijacked) };
  rec('bridge.duplicate_registration_observed', true, JSON.stringify(out.duplicateRegistration));
  // Mitigation under test: identity echo. A reply that does not carry the bound window id + the callee instance nonce is rejected.
  const echo = await vscode.commands.executeCommand(CMD_CALL, { windowInstanceId, method: 'identity' });
  rec('bridge.identity_echo_matches_binding', echo.windowInstanceId === windowInstanceId && typeof echo.instanceNonce === 'string', 'nonce=' + String(echo.instanceNonce).slice(0, 4));
  const post = await vscode.commands.executeCommand(CMD_CALL, { windowInstanceId, method: 'ping' });
  rec('bridge.original_command_still_routes', !!post.host, 'pid=' + post.host.pid);

  // payload limits across hosts
  const t0 = Date.now();
  const big = await expectReject(vscode.commands.executeCommand(CMD_CALL, { windowInstanceId, method: 'bigResult', args: { size: 2 * 1024 * 1024 } }), /ResultTooLarge/);
  rec('bridge.oversize_result_rejected_by_callee', big.rejected && big.matches, big.message);
  const ok900 = await vscode.commands.executeCommand(CMD_CALL, { windowInstanceId, method: 'bigResult', args: { size: 900 * 1024 } });
  rec('bridge.900k_result_ok', ok900.blob.length === 900 * 1024, `ms=${Date.now() - t0}`);
  let sent; try { const r = await vscode.commands.executeCommand(CMD_CALL, { windowInstanceId, method: 'echoBytes', args: { blob: 'y'.repeat(8 * 1024 * 1024) } }); sent = 'delivered:' + r.len; } catch (e) { sent = 'rejected:' + String(e.message).slice(0, 60); }
  out.largeArgument8MiB = sent; // informational: documents behaviour; bridge must enforce its own cap

  // latency
  const N = 200; const s = process.hrtime.bigint();
  await Promise.all(Array.from({ length: N }, () => vscode.commands.executeCommand(CMD_CALL, { windowInstanceId, method: 'ping' })));
  out.pingLatencyMsPerCallAvgParallel200 = Number(process.hrtime.bigint() - s) / 1e6 / N;

  // editor API probes executed on the WORKSPACE host
  for (const m of ['ping', 'apis', 'napi', 'dirty', 'task', 'terminal']) {
    try { out[m] = await vscode.commands.executeCommand(CMD_CALL, { windowInstanceId, method: m }); rec('workspace.' + m, true, ''); } catch (e) { out[m] = { error: String(e.message).slice(0, 200) }; rec('workspace.' + m, false, String(e.message).slice(0, 120)); }
  }
  // UI-host-side probes
  out.uiLmTools = guardU(() => Array.isArray(vscode.lm?.tools)) === true ? vscode.lm.tools.map((t) => t.name).filter((n) => /browser|page|navigate|screenshot|click/i.test(n)) : 'n/a';
  out.uiLmToolCount = guardU(() => Array.isArray(vscode.lm?.tools)) === true ? vscode.lm.tools.length : 'n/a';
  // Integrated Browser: present on the runtime object, but is it callable without the proposed-API opt-in?
  try { if (typeof vscode.window.openBrowserTab !== 'function') throw new Error('absent'); const t = await Promise.race([vscode.window.openBrowserTab('about:blank'), sleep(8000).then(() => { throw new Error('timeout'); })]); out.openBrowserTab = 'OPENED'; try { await t.close(); } catch {} } catch (e) { out.openBrowserTab = 'throws: ' + String(e && e.message).slice(0, 160); }
  // Public stable alternative: lm.invokeTool on the editor-harness browser tools (no proposed API needed to *call* it)
  out.lmBrowserInvoke = {};
  if (guardU(() => typeof vscode.lm.invokeTool === 'function')) {
  for (const [tool, input] of [['list_browser_pages', {}], ['open_browser_page', { url: 'about:blank' }]]) {
    try {
      const cts = new vscode.CancellationTokenSource();
      const r = await Promise.race([vscode.lm.invokeTool(tool, { input, toolInvocationToken: undefined }, cts.token), sleep(10000).then(() => { cts.cancel(); throw new Error('timeout (likely awaiting confirmation UI)'); })]);
      out.lmBrowserInvoke[tool] = 'OK: ' + JSON.stringify(r.content.map((p) => (p.value ?? '').toString().slice(0, 200))).slice(0, 300);
    } catch (e) { out.lmBrowserInvoke[tool] = 'throws: ' + String(e && e.message).slice(0, 200); }
  }
  }
  out.lmToolSchemas = !guardU(() => vscode.lm.tools) ? 'n/a' : vscode.lm.tools.filter((t) => /browser|page|click|type_in|navigate|screenshot/.test(t.name)).map((t) => ({ name: t.name, tags: t.tags, schemaKeys: Object.keys(t.inputSchema?.properties ?? {}) }));
  out.secretsOnUiHost = typeof ctx.secrets?.get === 'function';
  return out;
}

exports.activate = async (ctx) => {
  ctx.subscriptions.push(vscode.commands.registerCommand('codemcp-spike.ui.status', () => vscode.window.showInformationMessage(`CodeMCP spike UI id=${windowInstanceId.slice(0, 8)}`)));
  // env is inherited only when the editor is launched by the runner; an already-running (logged-in) editor
  // instance cannot see it, so fall back to a one-shot trigger file consumed on activation.
  let outFile = process.env.CODEMCP_SPIKE_OUT; let close = process.env.CODEMCP_SPIKE_CLOSE;
  const trig = path.join(os.tmpdir(), 'codemcp-spike-trigger.json');
  if (!outFile && fs.existsSync(trig)) { try { const t = JSON.parse(fs.readFileSync(trig, 'utf8')); const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''; if (t.fixture && path.resolve(folder) !== path.resolve(t.fixture)) return; fs.unlinkSync(trig); outFile = t.out; close = t.close; process.env.CODEMCP_SPIKE_OUT = outFile; } catch { return; } }
  if (!outFile) return;
  setTimeout(async () => {
    let out;
    try { out = await run(ctx); } catch (e) { out = { fatal: String(e && e.stack || e) }; }
    out.results = results;
    fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
    if (close === '1') await vscode.commands.executeCommand('workbench.action.closeWindow');
  }, 2000);
};
exports.deactivate = () => { /* intentionally leaves the child to its own parent-death detection */ };
