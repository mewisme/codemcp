// The editor side of approval previews (rules in approval-preview.ts): one read-only `codemcp-approval:` document provider over
// the host-owned snapshot registry, and opening a preview beside the approval page. Nothing is written to disk, no URI carries
// content, and a settled request's documents are emptied and their tabs closed.
import * as vscode from "vscode";
import { PREVIEW_SCHEME, snapshotIdOf, type PreviewTarget, type SnapshotRegistry } from "./approval-preview.js";
import { t } from "../i18n.js";

const uriOf = (registry: SnapshotRegistry, snapshot: string): vscode.Uri => {
  const path = registry.pathOf(snapshot);
  if (path === undefined) throw new Error("the preview is no longer available");
  return vscode.Uri.from({ scheme: PREVIEW_SCHEME, path });
};

/** Registers the provider; the returned disposable also revokes every snapshot (deactivation). */
export function registerApprovalPreviews(registry: SnapshotRegistry): vscode.Disposable {
  const changed = new vscode.EventEmitter<vscode.Uri>();
  const provider: vscode.TextDocumentContentProvider = {
    onDidChange: changed.event,
    provideTextDocumentContent(uri) {
      const id = snapshotIdOf(uri.path);
      return (id === undefined ? undefined : registry.text(id)) ?? t("ui.approval_preview_vscode.preview_expired_the_approval_request_it");
    },
  };
  const revoked = registry.onDidRevoke((ids) => {
    const dead = new Set(ids.map((i) => i.id));
    // Close the tabs of the settled request; anything already open elsewhere re-reads and shows the expiry text.
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((item) => {
      const input = item.input;
      const uris = input instanceof vscode.TabInputText ? [input.uri] : input instanceof vscode.TabInputTextDiff ? [input.original, input.modified] : [];
      return uris.some((u) => u.scheme === PREVIEW_SCHEME && dead.has(snapshotIdOf(u.path) ?? ""));
    });
    if (tabs.length > 0) void Promise.resolve(vscode.window.tabGroups.close(tabs)).catch(() => undefined);
    for (const i of ids) changed.fire(vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: `/${i.id}/${i.name}` }));
  });
  const reg = vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, provider);
  return new vscode.Disposable(() => { registry.clear(); revoked.dispose(); reg.dispose(); changed.dispose(); });
}

/** Opens a preview in the editor group beside the approval page, without taking focus from it. Read-only by construction. */
export async function showPreview(registry: SnapshotRegistry, target: PreviewTarget, page: vscode.WebviewPanel): Promise<void> {
  try { if (!page.active) page.reveal(page.viewColumn, false); } catch { return; } // the approval page is gone: nothing to show beside it
  const options = { viewColumn: vscode.ViewColumn.Beside, preview: false, preserveFocus: true };
  if (target.action === "diff") {
    await vscode.commands.executeCommand("vscode.diff", uriOf(registry, target.before), uriOf(registry, target.after), target.title, options);
    return;
  }
  const uri = uriOf(registry, target.snapshot);
  let doc = await vscode.workspace.openTextDocument(uri);
  const wanted = registry.info(target.snapshot)?.languageId;
  if (wanted !== undefined && doc.languageId !== wanted) {
    // A language the editor does not know (its extension is not installed) stays plain text.
    if ((await vscode.languages.getLanguages()).includes(wanted)) doc = await vscode.languages.setTextDocumentLanguage(doc, wanted);
  }
  await vscode.window.showTextDocument(doc, options);
}
