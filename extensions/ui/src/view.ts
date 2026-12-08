import * as vscode from "vscode";
import { computeOverall, toRows, type Severity, type Snapshot } from "./status.js";

const ICONS: Record<Severity, { id: string; color?: string }> = {
  ok: { id: "pass", color: "testing.iconPassed" },
  warn: { id: "warning", color: "list.warningForeground" },
  error: { id: "error", color: "list.errorForeground" },
  pending: { id: "sync" },
};

/** Tree view of the status rows. */
export class StatusView implements vscode.TreeDataProvider<string>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private rows = toRows;

  constructor(private readonly snapshot: () => Snapshot) {}

  refresh(): void {
    this.emitter.fire();
  }

  getChildren(): string[] {
    return this.rows(this.snapshot()).map((_, i) => String(i));
  }

  getTreeItem(key: string): vscode.TreeItem {
    const row = this.rows(this.snapshot())[Number(key)];
    if (!row) return new vscode.TreeItem("");
    const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.None);
    item.description = row.value;
    const icon = ICONS[row.severity];
    item.iconPath = new vscode.ThemeIcon(icon.id, icon.color ? new vscode.ThemeColor(icon.color) : undefined);
    item.tooltip = `${row.label}: ${row.value}`;
    return item;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** Status bar item reflecting the real overall state. */
export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);

  constructor() {
    this.item.name = "CodeMCP";
    this.item.command = "codemcp.showStatus";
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
