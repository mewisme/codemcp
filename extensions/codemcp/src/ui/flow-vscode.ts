// The editor side of operations-flow.ts: confirmations are native Quick Picks, not modal dialogs.
import * as vscode from "vscode";
import type { Choice, FlowUi } from "./operations-flow.js";

export function vscodeFlowUi(): FlowUi {
  return {
    async choose<T>(title: string, placeholder: string, items: Choice<T>[]): Promise<T | undefined> {
      type Line = vscode.QuickPickItem & { choice?: { value: T } };
      const lines: Line[] = items.map((i): Line => (i.separator === true
        ? { label: i.label, kind: vscode.QuickPickItemKind.Separator }
        : { label: i.label, ...(i.description !== undefined ? { description: i.description } : {}), ...(i.detail !== undefined ? { detail: i.detail } : {}), ...(i.value !== undefined ? { choice: { value: i.value } } : {}) }));
      // A stray click elsewhere must not decide anything; only Escape or an explicit choice ends it.
      const pick = await vscode.window.showQuickPick(lines, { title, placeHolder: placeholder, ignoreFocusOut: true });
      return pick?.choice?.value;
    },
    info: (message) => { void vscode.window.showInformationMessage(`CodeMCP: ${message}`); },
    warn: (message) => { void vscode.window.showWarningMessage(`CodeMCP: ${message}`); },
  };
}
