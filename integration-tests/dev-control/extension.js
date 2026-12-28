"use strict";
// Development-only helper (never packaged into the CodeMCP VSIX). Keeps a descriptor of this window in the per-user
// control directory and runs the few whitelisted commands a local script queues for it. See core.cjs and
// docs/development/building-and-testing.md. Without `<control dir>/enabled` it does nothing at all.
const vscode = require("vscode");
const { dirname, join } = require("node:path");
const core = require("./core.cjs");

exports.activate = (context) => {
  const controller = core.createController({
    dir: core.controlDir(),
    now: () => Date.now(),
    pid: process.pid,
    execute: (command, ...args) => vscode.commands.executeCommand(command, ...args),
    folders: () => (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath),
    codemcp: () => {
      const e = vscode.extensions.getExtension("mewisme.codemcp");
      // The private storage of CodeMCP lies beside the helper's own.
      return { version: e ? String(e.packageJSON.version) : null, active: e ? e.isActive : false, path: e ? e.extensionUri.fsPath : null, storage: join(dirname(context.globalStorageUri.fsPath), "mewisme.codemcp") };
    },
  });
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    controller.tick().catch(() => undefined).finally(() => { busy = false; });
  }, 500);
  context.subscriptions.push({ dispose: () => { clearInterval(timer); controller.dispose(); } });
};

exports.deactivate = () => undefined;
