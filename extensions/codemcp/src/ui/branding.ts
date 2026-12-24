// CodeMCP Monogram 06 on native surfaces. The files are copies of assets/branding (scripts/bundle.mjs stages them into
// media/branding); the rules for choosing a variant are in assets/branding/README.md.
import * as vscode from "vscode";

/**
 * Gives a panel the Outline tab icon, or the High Contrast one under a high-contrast theme. A tab icon is a plain image (no
 * currentColor) and VS Code only picks between `light` and `dark`, so the pair is chosen again on every theme change.
 */
export function brandTabIcon(panel: vscode.WebviewPanel, extensionUri: vscode.Uri): void {
  const apply = (): void => {
    const kind = vscode.window.activeColorTheme.kind;
    const variant = kind === vscode.ColorThemeKind.HighContrast || kind === vscode.ColorThemeKind.HighContrastLight ? "high-contrast" : "outline";
    const uri = (surface: "light" | "dark"): vscode.Uri => vscode.Uri.joinPath(extensionUri, "media", "branding", `codemcp-${variant}-${surface}.svg`);
    panel.iconPath = { light: uri("light"), dark: uri("dark") };
  };
  apply();
  const sub = vscode.window.onDidChangeActiveColorTheme(apply);
  panel.onDidDispose(() => sub.dispose());
}
