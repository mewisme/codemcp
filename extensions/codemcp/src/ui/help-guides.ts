// Read-only help: opens a shipped guide (prompts/guides) in an editor tab. The guide is looked up by catalogue id, never by
// path; the document lives in a `codemcp-help:` virtual provider, so nothing is written to disk, the workspace is not touched
// and opening a guide grants, downloads and starts nothing. Guides are model-facing text and stay English.
import * as vscode from "vscode";
import { t } from "../i18n.js";
import { helpGuide, helpGuides } from "../workspace/help.js";

export const HELP_SCHEME = "codemcp-help";

/** Guides a person can open: the verbatim ones. The status page is rendered by the workspace host for a model, so it is not listed. */
export const openableGuides = (): ReturnType<typeof helpGuides> => helpGuides().filter((g) => !g.template);

const idOf = (uri: vscode.Uri): string => uri.path.replace(/^\//, "").replace(/\.md$/, "");

/** Registers the virtual document provider and the `codemcp.help.openGuide` command (argument: a guide id; none opens a picker). */
export function registerHelpGuides(): vscode.Disposable {
  const provider = vscode.workspace.registerTextDocumentContentProvider(HELP_SCHEME, {
    provideTextDocumentContent: (uri) => openableGuides().find((g) => g.id === idOf(uri))?.body ?? t("ui.help_guides.this_help_guide_does_not_exist"),
  });
  const command = vscode.commands.registerCommand("codemcp.help.openGuide", async (id?: unknown) => {
    let chosen: string | undefined;
    if (typeof id === "string") {
      chosen = openableGuides().find((g) => g.id === id)?.id;
      if (chosen === undefined) {
        void vscode.window.showErrorMessage(t("ui.help_guides.codemcp_there_is_no_help_guide"));
        return;
      }
    } else {
      const pick = await vscode.window.showQuickPick(
        openableGuides().map((g) => ({ label: g.title, description: g.id, detail: g.summary, id: g.id })),
        { title: t("ui.help_guides.codemcp_help_guides"), placeHolder: t("ui.help_guides.open_a_guide_read_only_text"), matchOnDescription: true, matchOnDetail: true },
      );
      chosen = pick?.id;
    }
    if (chosen === undefined || helpGuide(chosen) === undefined) return;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: HELP_SCHEME, path: `/${chosen}.md` }));
    await vscode.window.showTextDocument(await vscode.languages.setTextDocumentLanguage(doc, "markdown"), { preview: false });
  });
  return vscode.Disposable.from(provider, command);
}
