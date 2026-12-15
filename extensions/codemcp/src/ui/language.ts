// The display language of the extension: follow VS Code (default) or a language chosen for this extension only
// (`codemcp.language`). Covers `t()` and the Webview pages (`<html lang>`); manifest strings (command and setting names) are
// resolved by VS Code itself and always follow the editor.
import * as vscode from "vscode";
import { LANGUAGES, setLanguage } from "../i18n.js";

function chosen(): string | undefined {
  const v = vscode.workspace.getConfiguration("codemcp").get<string>("language", "auto");
  return LANGUAGES.find((c) => c === v);
}

/** Language tag for `<html lang>` and the like: the chosen one, else the editor's. */
export function displayLanguage(): string {
  return chosen() ?? vscode.env.language;
}

/** Selects the language of `t()` for the current setting. Call at activation and again when `codemcp.language` changes. */
export function applyLanguage(): void {
  setLanguage(displayLanguage());
}
