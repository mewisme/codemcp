import * as vscode from "vscode";
import { t } from "../i18n.js";

interface GitApi {
  toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
}

/**
 * Shows one changed file in the editor's own diff view: HEAD on the left, the working file on the right. This only opens editors;
 * it reads nothing the user's editor could not show, and stages, commits and edits nothing. `ref` is `<root index>:<path>` and has
 * already been checked against the recorded changes by the caller.
 */
export async function openChangeDiff(ref: string): Promise<void> {
  const m = /^(\d{1,2}):(.{1,4096})$/.exec(ref);
  const segs = m?.[2]?.split("/") ?? [];
  if (!m || segs.some((s) => s === "" || s === "." || s === ".." || s.includes("\\"))) throw new Error(t("ui.change_diff.that_is_not_a_path_in"));
  const folder = vscode.workspace.workspaceFolders?.[Number(m[1])];
  if (!folder) throw new Error(t("ui.change_diff.that_workspace_folder_is_no_longer"));
  const file = vscode.Uri.joinPath(folder.uri, ...segs);
  let api: GitApi | undefined;
  try {
    const ext = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>("vscode.git");
    api = (await ext?.activate())?.getAPI(1);
  } catch {
    api = undefined;
  }
  if (!api) {
    void vscode.window.showInformationMessage(t("ui.change_diff.codemcp_the_built_in_git_extension"));
    await vscode.window.showTextDocument(file, { preview: true });
    return;
  }
  await vscode.commands.executeCommand("vscode.diff", api.toGitUri(file, "HEAD"), file, t("ui.change_diff.head_working_tree", { value: segs[segs.length - 1] ?? "" }));
}
