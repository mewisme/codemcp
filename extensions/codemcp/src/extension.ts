import type * as vscode from "vscode";
import { activateUi, deactivateUi } from "./ui/activate.js";
import { createWorkspaceRuntime } from "./workspace/activate.js";

/** The one CodeMCP extension: the workspace runtime and the UI run together in the host that owns the project. */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const workspace = createWorkspaceRuntime(context);
  await activateUi(context, workspace);
}

export async function deactivate(): Promise<void> {
  await deactivateUi();
}
