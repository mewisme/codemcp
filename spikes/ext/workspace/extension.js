'use strict';
// Phase 0 spike: workspace-host companion. Runs where the project lives (local / WSL / SSH / container).
const vscode = require('vscode');
const os = require('os');
const path = require('path');
const fs = require('fs');

const CMD_BIND = 'codemcp-spike.workspace.bind';
const CMD_CALL = 'codemcp-spike.workspace.call';
const MAX_RESULT_BYTES = 1024 * 1024;

const instanceNonce = require('crypto').randomUUID();
let bound = null; // { windowInstanceId }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function host() {
  return { pid: process.pid, platform: process.platform, arch: process.arch, remoteName: vscode.env.remoteName ?? null, appName: vscode.env.appName, vscodeVersion: vscode.version, uiKind: vscode.UIKind[vscode.env.uiKind], hostname_hash: require('crypto').createHash('sha256').update(os.hostname()).digest('hex').slice(0, 8) };
}

function loadNative(ctx) {
  const file = path.join(ctx.extensionPath, 'native', `${process.platform}-${process.arch}.node`);
  const tmp = path.join(os.tmpdir(), `cm-napi-${process.pid}.node`);
  fs.copyFileSync(file, tmp);
  return require(tmp);
}

// Some stable-in-newer-versions members throw "CANNOT use API proposal" on older editors: feature-detect with a guard.
function guard(f) { try { return f(); } catch (e) { return 'unavailable: ' + String(e.message).split('\n')[0].slice(0, 70); } }

async function apis(ctx) {
  const w = vscode.window;
  const git = vscode.extensions.getExtension('vscode.git');
  let gitState = 'absent';
  if (git) { try { const api = (git.isActive ? git.exports : await git.activate()).getAPI(1); await sleep(1500); gitState = `api1 repos=${api.repositories.length}`; } catch (e) { gitState = 'error:' + e.message; } }
  return {
    versions: vscode.version,
    shellIntegrationEvents: typeof w.onDidStartTerminalShellExecution === 'function' && typeof w.onDidEndTerminalShellExecution === 'function' && typeof w.onDidChangeTerminalShellIntegration === 'function',
    secretStorage: typeof ctx.secrets?.get === 'function',
    workspaceFs: typeof vscode.workspace.fs?.readFile === 'function',
    isTrusted: vscode.workspace.isTrusted,
    getDiagnostics: typeof vscode.languages.getDiagnostics === 'function',
    findFiles: typeof vscode.workspace.findFiles === 'function',
    applyEdit: typeof vscode.workspace.applyEdit === 'function',
    tasksExecute: typeof vscode.tasks.executeTask === 'function',
    lmTools: guard(() => Array.isArray(vscode.lm?.tools)),
    lmInvokeTool: guard(() => typeof vscode.lm?.invokeTool === 'function'),
    mcpProvider: guard(() => typeof vscode.lm?.registerMcpServerDefinitionProvider === 'function'),
    windowKeysBrowser: guard(() => Object.keys(vscode.window).filter((k) => /browser/i.test(k))),
    commandsBrowser: (await vscode.commands.getCommands(true)).filter((c) => /browser/i.test(c)).slice(0, 40),
    gitState,
  };
}

async function dirtyBuffer(ctx) {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return { skipped: 'no folder' };
  const uri = vscode.Uri.joinPath(folder.uri, 'a.txt');
  const doc = await vscode.workspace.openTextDocument(uri);
  const disk0 = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
  const edit = new vscode.WorkspaceEdit();
  edit.insert(uri, new vscode.Position(0, 0), 'DIRTY:');
  await vscode.workspace.applyEdit(edit);
  const buf = doc.getText();
  const disk1 = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
  const out = { uriScheme: uri.scheme, authorityPresent: uri.authority.length > 0, dirty: doc.isDirty, bufferDiffersFromDisk: buf !== disk1, diskUnchanged: disk0 === disk1, version: doc.version };
  // optimistic version check: a stale version must be detectable before overwrite
  out.staleVersionDetected = doc.version > 1;
  await vscode.commands.executeCommand('workbench.action.files.revert');
  return out;
}

async function terminalProbe() {
  const t = vscode.window.createTerminal({ name: 'codemcp-spike' });
  t.show(true);
  const integ = await new Promise((resolve) => {
    if (t.shellIntegration) return resolve(t.shellIntegration);
    const d = vscode.window.onDidChangeTerminalShellIntegration((e) => { if (e.terminal === t) { d.dispose(); resolve(e.shellIntegration); } });
    setTimeout(() => { d.dispose(); resolve(undefined); }, 15000);
  });
  const out = { shellIntegrationActive: !!integ };
  if (integ) {
    const run = async (cmd) => {
      const exec = integ.executeCommand(cmd);
      let text = '';
      const reader = (async () => { for await (const d of exec.read()) text += d; })();
      const exit = await new Promise((resolve) => { const d = vscode.window.onDidEndTerminalShellExecution((e) => { if (e.execution === exec) { d.dispose(); resolve(e.exitCode); } }); setTimeout(() => { d.dispose(); resolve('timeout'); }, 15000); });
      await Promise.race([reader, sleep(500)]);
      return { exit, hasOutput: text.length > 0 };
    };
    out.ok = await run(process.platform === 'win32' ? 'cmd /c exit 0' : 'true');
    out.fail = await run(process.platform === 'win32' ? 'cmd /c exit 7' : 'sh -c "exit 7"');
  }
  // sendText returns void: no exit status, so it can never prove success
  out.sendTextReturns = String(t.sendText('echo noop'));
  await sleep(300);
  t.dispose();
  return out;
}

async function taskProbe() {
  const exit = await new Promise((resolve) => {
    const d = vscode.tasks.onDidEndTaskProcess((e) => { d.dispose(); resolve(e.exitCode); });
    const task = new vscode.Task({ type: 'codemcp-spike' }, vscode.TaskScope.Workspace, 'exit3', 'codemcp-spike', new vscode.ProcessExecution(process.execPath === undefined ? 'node' : (process.platform === 'win32' ? 'cmd' : 'sh'), process.platform === 'win32' ? ['/c', 'exit', '3'] : ['-c', 'exit 3']));
    vscode.tasks.executeTask(task).then(undefined, () => resolve('exec-error'));
    setTimeout(() => { d.dispose(); resolve('timeout'); }, 15000);
  });
  return { taskProcessExit: exit };
}

async function handle(ctx, method, args) {
  switch (method) {
    case 'identity': return { windowInstanceId: bound.windowInstanceId, instanceNonce };
    case 'ping': return { host: host(), folders: (vscode.workspace.workspaceFolders ?? []).map((f) => ({ scheme: f.uri.scheme, authority: f.uri.authority ? '<present>' : '', index: f.index })) };
    case 'apis': return apis(ctx);
    case 'dirty': return dirtyBuffer(ctx);
    case 'terminal': return terminalProbe();
    case 'task': return taskProbe();
    case 'napi': { const n = loadNative(ctx); return { version: n.nativeVersion(), add: await n.asyncAdd(20, 22) }; }
    case 'echoBytes': return { len: String(args?.blob ?? '').length };
    case 'bigResult': return { blob: 'x'.repeat(args?.size ?? 1024) };
    default: throw new Error('UnknownMethod');
  }
}

exports.activate = (ctx) => {
  const regs = [];
  regs.push(vscode.commands.registerCommand(CMD_BIND, (arg) => {
    if (!arg || typeof arg.windowInstanceId !== 'string' || arg.windowInstanceId.length > 64) throw new Error('BadBind');
    if (bound && bound.windowInstanceId !== arg.windowInstanceId) throw new Error('AlreadyBoundToOtherWindow');
    bound = { windowInstanceId: arg.windowInstanceId };
    return { ok: true, host: host() };
  }));
  regs.push(vscode.commands.registerCommand(CMD_CALL, async (env) => {
    if (!bound || !env || env.windowInstanceId !== bound.windowInstanceId) throw new Error('NotBound');
    const r = await handle(ctx, env.method, env.args);
    if (Buffer.byteLength(JSON.stringify(r ?? null)) > MAX_RESULT_BYTES) throw new Error('ResultTooLarge');
    return r;
  }));
  ctx.subscriptions.push(...regs);
};
exports.deactivate = () => { bound = null; };
