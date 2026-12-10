// The display language of the extension: follow VS Code (default) or a language chosen for this extension only
// (`codemcp.language`). Covers `tr()` and the webview tables; manifest strings (command and setting names) are resolved by
// VS Code itself and always follow the editor.
import { readFileSync } from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { format, installL10n } from "../i18n.js";

/** Languages the setting offers besides `auto`; each non-English one needs `l10n/bundle.l10n.<lang>.json`. */
const CHOICES = ["en", "vi"] as const;
type Choice = (typeof CHOICES)[number];

function chosen(): Choice | undefined {
  const v = vscode.workspace.getConfiguration("codemcp").get<string>("language", "auto");
  return CHOICES.find((c) => c === v);
}

/** Language tag for `<html lang>` and the like: the chosen one, else the editor's. */
export function displayLanguage(): string {
  return chosen() ?? vscode.env.language;
}

function loadTable(extensionPath: string, lang: Choice): Record<string, string> {
  if (lang === "en") return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(extensionPath, "l10n", `bundle.l10n.${lang}.json`), "utf8"));
    if (typeof parsed !== "object" || parsed === null) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

/** Installs the translator for the current setting. Call at activation and again when `codemcp.language` changes. */
export function applyLanguage(extensionPath: string): void {
  const lang = chosen();
  if (lang === undefined) {
    installL10n((m, ...a) => vscode.l10n.t(m, ...a), vscode.l10n.bundle);
    return;
  }
  const table = loadTable(extensionPath, lang);
  installL10n((m, ...a) => format(table[m] ?? m, a), table);
}
