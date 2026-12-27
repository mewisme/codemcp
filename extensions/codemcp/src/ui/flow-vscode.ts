// The editor side of operations-flow.ts: a confirmation is a modal dialog (on the Control Center page when the page started the
// command, otherwise the editor's own), an input is an input box or the page's input dialog, a choice is a Quick Pick or the page's list.
import * as vscode from "vscode";
import { choiceLines } from "./confirm-pick.js";
import { askEach, currentSurface, type DialogSurface, type FieldsRequest, type InputRequest } from "./page-dialogs.js";
import type { Choice, FlowUi } from "./operations-flow.js";
import { t } from "../i18n.js";

export function vscodeFlowUi(): FlowUi {
  return {
    choose: (title, placeholder, items) => (currentSurface() ?? nativeDialogs).choose(title, placeholder, items),
    confirm: (title, detail, button) => confirmPick(title, detail, button),
    info: (message) => { void vscode.window.showInformationMessage(t("common.codemcp_codemcp", { codemcp: message })); },
    warn: (message) => { void vscode.window.showWarningMessage(t("common.codemcp_codemcp", { codemcp: message })); },
  };
}

/** The editor's own dialogs: a modal for a yes/no question, an input box for text, a Quick Pick for a choice. Escape or dismissal is a No / Cancel. */
export const nativeDialogs: DialogSurface = {
  async confirm(message, detail, button) {
    return (await vscode.window.showWarningMessage(message, { modal: true, ...(detail !== "" ? { detail } : {}) }, button)) === button;
  },
  input(o) {
    return Promise.resolve(vscode.window.showInputBox({ title: o.title, prompt: o.prompt, ...(o.value !== undefined ? { value: o.value } : {}), ...(o.password === true ? { password: true } : {}), ignoreFocusOut: true, ...(o.validate ? { validateInput: (v: string) => o.validate?.(v) } : {}) }));
  },
  async choose<T>(title: string, placeholder: string, items: Choice<T>[]): Promise<T | undefined> {
    type Line = vscode.QuickPickItem & { choice?: { value: T } };
    const lines: Line[] = items.map((i): Line => (i.separator === true
      ? { label: i.label, kind: vscode.QuickPickItemKind.Separator }
      : { label: i.label, ...(i.description !== undefined ? { description: i.description } : {}), ...(i.detail !== undefined ? { detail: i.detail } : {}), ...(i.value !== undefined ? { choice: { value: i.value } } : {}) }));
    // A stray click elsewhere must not decide anything; only Escape or an explicit choice ends it.
    const pick = await vscode.window.showQuickPick(lines, { title, placeHolder: placeholder, ignoreFocusOut: true });
    return pick?.choice?.value;
  },
  async reveal(title, note, copies) {
    // A Quick Pick that stays open (it is shown again after each copy) until dismissed, so every value can be copied.
    const items = copies.map((c, i) => ({ label: c.label, detail: c.text, value: i }));
    for (;;) {
      const picked = await nativeDialogs.choose<number>(title, note, items);
      const copy = picked === undefined ? undefined : copies[picked];
      if (!copy) return;
      await vscode.env.clipboard.writeText(copy.text);
    }
  },
};

/** A yes/no question: `true` only when the person chose `button`. The title is the question, the detail says what happens and what does not. */
export function confirmPick(message: string, detail: string, button: string): Promise<boolean> {
  return (currentSurface() ?? nativeDialogs).confirm(message, detail, button);
}

/** A line's label without the `$(codicon)` markers a Quick Pick renders as icons (the page shows plain text). */
const plainLabel = (label: string): string => label.replace(/\$\([a-z0-9-]+\)\s*/gi, "");

/**
 * A short list to choose one item from, with the options of `showQuickPick`: a Quick Pick, or a choice dialog on the page when the
 * page started the command. Resolves the chosen item itself; `undefined` when cancelled. An item with `picked` is shown as the
 * current one; one that `info` accepts is shown but cannot be chosen on the page.
 */
export async function pickItem<T extends vscode.QuickPickItem>(items: readonly T[], o: { title?: string; placeHolder: string; matchOnDescription?: boolean; info?: (item: T) => boolean }): Promise<T | undefined> {
  const page = currentSurface();
  if (!page) return vscode.window.showQuickPick(items, { ...(o.title !== undefined ? { title: o.title } : {}), placeHolder: o.placeHolder, ...(o.matchOnDescription === true ? { matchOnDescription: true } : {}) });
  return page.choose<T>(o.title ?? o.placeHolder, o.title !== undefined ? o.placeHolder : "", items.map((item): Choice<T> => (item.kind === vscode.QuickPickItemKind.Separator
    ? { label: plainLabel(item.label), separator: true }
    : { label: plainLabel(item.label), ...(item.description !== undefined ? { description: item.description } : {}), ...(item.detail !== undefined ? { detail: item.detail } : {}), ...(o.info?.(item) === true ? {} : { value: item }), ...(item.picked === true ? { selected: true } : {}) })));
}

/** A question for text: the typed value, or `undefined` when the person cancelled. */
export function askInput(o: InputRequest): Promise<string | undefined> {
  return (currentSurface() ?? nativeDialogs).input(o);
}

/** Several ordinary fields of one question: one dialog on the page, one input box after another in the editor. */
export function askFields(o: FieldsRequest): Promise<string[] | undefined> {
  const page = currentSurface();
  return page?.fields?.(o) ?? askEach(page ?? nativeDialogs, o);
}

/** A question with several answers; `undefined` when the person cancelled or dismissed it. */
export async function choosePick(message: string, detail: string, buttons: string[]): Promise<string | undefined> {
  const page = currentSurface();
  if (page) return page.choose(message, detail, buttons.map((b) => ({ label: b, value: b })));
  return nativeDialogs.choose(message, t("ui.flow_vscode.choose_an_answer_or_press_escape"), choiceLines(detail, buttons));
}
