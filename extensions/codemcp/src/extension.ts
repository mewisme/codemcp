import { existsSync } from "node:fs";
import type * as vscode from "vscode";
import { activateUi, deactivateUi } from "./ui/activate.js";
import { applyLanguage } from "./ui/language.js";
import { createWorkspaceRuntime, deactivateWorkspace } from "./workspace/activate.js";

/** The one CodeMCP extension: the workspace runtime and the UI run together in the host that owns the project. */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // Asked before anything writes there: it tells an upgrade from a fresh install.
  const hadStorage = existsSync(context.globalStorageUri.fsPath);
  applyLanguage(); // before anything can show a message
  const workspace = createWorkspaceRuntime(context);
  await activateUi(context, workspace, hadStorage);
}

/** The commands and kernels of the workspace stop beside the gateway; the host may be ended as soon as this resolves. */
export async function deactivate(): Promise<void> {
  await Promise.all([deactivateWorkspace(), deactivateUi()]);
}
