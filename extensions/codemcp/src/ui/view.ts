import * as vscode from "vscode";
import { computeOverall, type Snapshot } from "./status.js";

/** Status bar item reflecting the real overall state. */
export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);

  constructor() {
    this.item.name = "CodeMCP";
    this.item.command = "codemcp.controlCenter.open";
    this.item.show();
  }

  update(s: Snapshot): void {
    const o = computeOverall(s);
    const icon = o.severity === "ok" ? "$(plug)" : o.severity === "pending" ? "$(sync~spin)" : o.severity === "warn" ? "$(warning)" : "$(error)";
    this.item.text = `${icon} CodeMCP: ${o.label}`;
    this.item.tooltip = o.detail;
    this.item.backgroundColor =
      o.severity === "error" ? new vscode.ThemeColor("statusBarItem.errorBackground")
      : o.severity === "warn" ? new vscode.ThemeColor("statusBarItem.warningBackground")
      : undefined;
    this.item.accessibilityInformation = { label: `CodeMCP ${o.label}`, role: "button" };
  }

  dispose(): void {
    this.item.dispose();
  }
}
