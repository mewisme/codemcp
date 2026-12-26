"use strict";
// Development-only helper (never packaged into the CodeMCP VSIX). Keeps a descriptor of this window in the per-user
// control directory and runs the few whitelisted commands a local script queues for it. See core.cjs and
// docs/development/building-and-testing.md. Without `<control dir>/enabled` it does nothing at all.
const vscode = require("vscode");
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
      return { version: e ? String(e.packageJSON.version) : null, active: e ? e.isActive : false };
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
