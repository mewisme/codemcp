// The editor side of the managed-agents commands (rules in managed-flow.ts): the same native Quick Picks, Input Boxes and
// notifications as the OAuth commands, plus a progress notification while the readiness check runs. No modal, no webview.
import * as vscode from "vscode";
import type { ManagedFlowUi } from "./managed-flow.js";
import { vscodeOAuthFlowUi } from "./oauth-vscode.js";

export function vscodeManagedFlowUi(): ManagedFlowUi {
  return {
    ...vscodeOAuthFlowUi(),
    progress: (title, work) => Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, () => work())),
  };
}
