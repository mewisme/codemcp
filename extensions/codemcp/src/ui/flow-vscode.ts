// The editor side of operations-flow.ts: confirmations are native Quick Picks, not modal dialogs.
import * as vscode from "vscode";
import { answerOf, choiceLines, confirmLines, type PickLine } from "./confirm-pick.js";
import type { Choice, FlowUi } from "./operations-flow.js";
import { t } from "../i18n.js";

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
    info: (message) => { void vscode.window.showInformationMessage(t("common.codemcp_codemcp", { codemcp: message })); },
    warn: (message) => { void vscode.window.showWarningMessage(t("common.codemcp_codemcp", { codemcp: message })); },
  };
}

/** A Quick Pick question. Resolves the chosen line's value; Escape, dismissal or Cancel resolve `undefined`. */
function ask(title: string, lines: PickLine[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { value?: string }>();
    qp.title = title;
    qp.placeholder = t("ui.flow_vscode.choose_an_answer_or_press_escape");
    qp.ignoreFocusOut = true; // a stray click must not decide anything
    qp.matchOnDetail = false;
    qp.items = lines.map((l) => (l.separator === true
      ? { label: l.label, kind: vscode.QuickPickItemKind.Separator }
      : { label: l.label, ...(l.description !== undefined ? { description: l.description } : {}), ...(l.detail !== undefined ? { detail: l.detail } : {}), ...(l.value !== undefined ? { value: l.value } : {}) }));
    const first = qp.items.find((i) => i.kind !== vscode.QuickPickItemKind.Separator);
    if (first) qp.activeItems = [first];
    let answer: string | undefined;
    qp.onDidAccept(() => { answer = qp.selectedItems[0]?.value ?? qp.activeItems[0]?.value; qp.hide(); });
    qp.onDidHide(() => { qp.dispose(); resolve(answer); });
    qp.show();
  });
}

/** The editor's yes/no question: `true` only when the person chose `button`. The title is the question, the detail says what happens and what does not. */
export async function confirmPick(message: string, detail: string, button: string): Promise<boolean> {
  return answerOf(await ask(message, confirmLines(detail, button))) === button;
}

/** A question with several answers; `undefined` when the person cancelled or dismissed it. */
export async function choosePick(message: string, detail: string, buttons: string[]): Promise<string | undefined> {
  return answerOf(await ask(message, choiceLines(detail, buttons)));
}
