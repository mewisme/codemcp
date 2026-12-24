import { existsSync } from "node:fs";
import type * as vscode from "vscode";
import { activateUi, deactivateUi } from "./ui/activate.js";
import { createWorkspaceRuntime } from "./workspace/activate.js";

/** The one CodeMCP extension: the workspace runtime and the UI run together in the host that owns the project. */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // Asked before anything writes there: it tells an upgrade from a fresh install.
  const hadStorage = existsSync(context.globalStorageUri.fsPath);
  const workspace = createWorkspaceRuntime(context);
  await activateUi(context, workspace, hadStorage);
}

export async function deactivate(): Promise<void> {
  await deactivateUi();
}
