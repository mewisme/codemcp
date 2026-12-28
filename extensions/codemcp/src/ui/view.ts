import * as vscode from "vscode";
import { computeOverall, updateNeeded, type Snapshot } from "./status.js";
import { t } from "../i18n.js";

/** Status bar item reflecting the real overall state. */
export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);

  constructor() {
    this.item.name = "CodeMCP";
    this.item.show();
  }

  /** `lines` are extra facts for the tooltip (permission mode, running operations, approvals waiting). */
  update(s: Snapshot, lines: readonly string[] = []): void {
    const o = computeOverall(s);
    const state = o.severity === "ok" ? "" : o.severity === "pending" ? "$(sync~spin) " : o.severity === "warn" ? "$(warning) " : "$(error) ";
    // The brand glyph is contributed by the manifest (contributes.icons); the name stays as text, so the item reads without it.
    this.item.text = `$(codemcp-brand) ${t("common.codemcp_codemcp", { codemcp: `${state}${o.label}` })}`;
    this.item.tooltip = [o.detail, ...lines].join("\n");
    this.item.command = updateNeeded(s)
      ? { command: "codemcp.controlCenter.open", title: t("common.open_diagnostics"), arguments: ["diagnostics"] }
      : "codemcp.controlCenter.open";
    this.item.backgroundColor =
      o.severity === "error" ? new vscode.ThemeColor("statusBarItem.errorBackground")
      : o.severity === "warn" ? new vscode.ThemeColor("statusBarItem.warningBackground")
      : undefined;
    this.item.accessibilityInformation = { label: t("ui.view.codemcp_label", { label: o.label }), role: "button" };
  }

  dispose(): void {
    this.item.dispose();
  }
}
