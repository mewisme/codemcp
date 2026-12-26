// The update notification and the commands behind the What's New page.
import * as vscode from "vscode";
import { t } from "../i18n.js";
import type { WhatsNew } from "./whats-new.js";

export interface WhatsNewCommandDeps {
  whatsNew: WhatsNew;
  version: string;
  repository: string;
  /** Marks the current tool list as handled for a stale client. */
  dismissClient(principal: string): Promise<void>;
  log(line: string): void;
}

export function registerWhatsNew(d: WhatsNewCommandDeps): vscode.Disposable[] {
  const open = (): Thenable<unknown> => vscode.commands.executeCommand("codemcp.controlCenter.open", "whatsNew");
  void d.whatsNew.start().then(async (updated) => {
    if (!updated) return;
    const show = t("ui.whats_new.see_what_is_new");
    if (await vscode.window.showInformationMessage(t("ui.whats_new.codemcp_was_updated", { version: d.version }), show) === show) await open();
  }).catch((err: unknown) => d.log(`release notes were not shown: ${err instanceof Error ? err.message : "error"}`));

  return [
    vscode.commands.registerCommand("codemcp.whatsNew", open),
    vscode.commands.registerCommand("codemcp.release.run", async (ref: unknown) => {
      const found = typeof ref === "string" ? d.whatsNew.find(ref) : undefined;
      if (found?.action.type === "openSetting") await vscode.commands.executeCommand("workbench.action.openSettings", found.action.params.setting);
      else if (found?.action.type === "openDoc") await vscode.env.openExternal(vscode.Uri.parse(`${d.repository}/blob/v${found.release.version}-vsc/${found.action.params.path}`));
    }),
    vscode.commands.registerCommand("codemcp.release.done", async (ref: unknown) => { if (typeof ref === "string") await d.whatsNew.markDone(ref); }),
    vscode.commands.registerCommand("codemcp.release.undo", async (ref: unknown) => { if (typeof ref === "string") await d.whatsNew.undoDone(ref); }),
    vscode.commands.registerCommand("codemcp.mcp.dismissClient", async (principal: unknown) => { if (typeof principal === "string") await d.dismissClient(principal); }),
  ];
}
