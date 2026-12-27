// The editor's side of the form editors: a CustomEditorProvider over virtual `codemcp://forms/<kind>/<id>.cmform` documents.
// Deliberately manual: no change event is ever fired, so the document is never dirty and Auto Save, Save and Save All apply
// nothing; the save callbacks do nothing either. The URI is only a handle to a draft this window holds; it authorizes nothing.
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { t } from "../../i18n.js";
import { escapeHtml } from "../approval-detail.js";
import { brandTabIcon } from "../branding.js";
import { nativeDialogs } from "../flow-vscode.js";
import { displayLanguage } from "../language.js";
import { currentSurface, PageDialogs } from "../page-dialogs.js";
import type { Route } from "../presentation/actions.js";
import { devPageHtml, webviewDevOrigin } from "../webview-dev.js";
import { EditorService } from "./service.js";
import type { EditorSession } from "./session.js";
import { decodeEditorMessage, EDITOR_VIEW_TYPE, type EditorHostMessage, type EditorKind, type EditorState } from "./protocol.js";

/** How long the editor has to hand a tab left from before this activation back to us. */
export const REVIVE_MS = 3000;

const PATH = /^\/([a-z-]{1,24})\/([0-9a-f]{24})\.cmform$/;

export const editorUri = (kind: EditorKind, id: string): vscode.Uri => vscode.Uri.from({ scheme: "codemcp", authority: "forms", path: `/${kind}/${id}.cmform` });

/** The kind and draft id of a form URI, or undefined for anything else. */
export function parseEditorUri(uri: { scheme: string; authority: string; path: string; query: string; fragment: string }): { kind: string; id: string } | undefined {
  if (uri.scheme !== "codemcp" || uri.authority !== "forms" || uri.query !== "" || uri.fragment !== "") return undefined;
  const m = PATH.exec(uri.path);
  return m ? { kind: m[1] as string, id: m[2] as string } : undefined;
}

export function editorPageHtml(webview: Pick<vscode.Webview, "cspSource" | "asWebviewUri">, uri: (...p: string[]) => vscode.Uri, nonce: string, lang: string): string {
  const title = escapeHtml(t("editor.shell.untitled"));
  const body = `<div id="app" aria-busy="true"><p>${escapeHtml(t("common.loading"))}</p></div>`;
  const dev = webviewDevOrigin();
  if (dev !== undefined) return devPageHtml({ origin: dev, nonce, lang, title: t("editor.shell.untitled"), entry: "/src/webview/form-editor.tsx", body });
  const css = webview.asWebviewUri(uri("dist", "app", "assets", "form-editor.css"));
  const js = webview.asWebviewUri(uri("dist", "app", "form-editor.js"));
  const csp = [`default-src 'none'`, `style-src ${webview.cspSource} 'nonce-${nonce}'`, `font-src ${webview.cspSource}`, `script-src 'nonce-${nonce}'`, `img-src ${webview.cspSource} data:`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  return `<!doctype html>
<html lang="${escapeHtml(lang)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><link rel="stylesheet" href="${css}"></head>
<body>${body}<script nonce="${nonce}" type="module" src="${js}"></script></body></html>`;
}

export interface FormEditorsDeps {
  extensionUri: vscode.Uri;
  log(line: string): void;
  reveal(route: Route, tab?: string, id?: string): void;
  changed(): void;
}

/** Registers the provider and the two shortcut commands; returns the service every entry point opens forms through. */
export function registerFormEditors(d: FormEditorsDeps): { service: EditorService; disposable: vscode.Disposable } {
  const service = new EditorService({
    show: async (kind, id) => { await vscode.commands.executeCommand("vscode.openWith", editorUri(kind, id), EDITOR_VIEW_TYPE, { preview: false }); },
    ask: () => currentSurface() ?? nativeDialogs,
    reveal: d.reveal,
    changed: d.changed,
    newId: () => randomBytes(12).toString("hex"),
    log: d.log,
  });
  /** The focused form tab; one without a session (expired) can still be closed by the shortcut. */
  let active: { session: EditorSession | undefined; close(): void } | undefined;
  const resolved = new Set<string>();

  const changes = new vscode.EventEmitter<vscode.CustomDocumentContentChangeEvent>();
  const provider: vscode.CustomEditorProvider = {
    onDidChangeCustomDocument: changes.event,
    openCustomDocument: (uri) => ({ uri, dispose: () => undefined }),
    saveCustomDocument: () => Promise.resolve(),
    saveCustomDocumentAs: () => Promise.reject(new Error(t("editor.shell.no_export"))),
    revertCustomDocument: () => Promise.resolve(),
    backupCustomDocument: (_document, context) => Promise.resolve({ id: context.destination.toString(), delete: () => undefined }),
    resolveCustomEditor(document, panel) {
      resolved.add(document.uri.toString());
      const address = parseEditorUri(document.uri);
      const webview = panel.webview;
      webview.options = { enableScripts: true, enableCommandUris: false, enableForms: false, localResourceRoots: [vscode.Uri.joinPath(d.extensionUri, "media"), vscode.Uri.joinPath(d.extensionUri, "dist", "app")] };
      const post = (m: EditorHostMessage): void => { try { void webview.postMessage(m); } catch { /* the tab was disposed under a running save */ } };
      let visible = panel.visible;
      let disposed = false;
      const dialogs = new PageDialogs({
        post,
        visible: () => !disposed && visible,
        native: nativeDialogs,
        copy: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
      });
      const show = (state: EditorState): void => {
        if (disposed) return;
        panel.title = state.title.slice(0, 80);
        post({ type: "editor.state", state });
      };
      const tab = { post: show, dialogs: dialogs.surface, close: () => { if (!disposed) panel.dispose(); } };
      const session = address ? service.attach(address.id, address.kind, tab) : undefined;
      // An unknown, expired or foreign address shows why and offers only Close; the page sends nothing else.
      const expired: EditorState = { kind: "bearer", title: t("editor.shell.untitled"), crumb: "", status: "gone", rev: 0, draft: null, data: null, pending: false, errors: {}, banner: { tone: "warn", title: t("editor.shell.expired") }, primary: { label: t("editor.shell.save"), disabled: true } };
      const focused = { session, close: tab.close };
      if (panel.active) active = focused;
      brandTabIcon(panel, d.extensionUri);
      const subs = [
        webview.onDidReceiveMessage((raw: unknown) => {
          const m = decodeEditorMessage(raw);
          if (!m) return;
          if (m.type === "dialog.confirm" || m.type === "dialog.input" || m.type === "dialog.fields" || m.type === "dialog.edit" || m.type === "dialog.pick" || m.type === "dialog.copy") { dialogs.answer(m); return; }
          if (session) void session.handle(m);
          else if (m.type === "editor.ready") show(expired);
          else if (m.type === "editor.close" || m.type === "editor.discard") panel.dispose();
        }),
        panel.onDidChangeViewState(() => {
          visible = panel.visible;
          if (!panel.visible) dialogs.closeAll();
          if (panel.active) active = focused;
          else if (active === focused) active = undefined;
        }),
      ];
      panel.onDidDispose(() => {
        disposed = true;
        dialogs.closeAll();
        for (const s of subs) s.dispose();
        if (active === focused) active = undefined;
        if (session && address) service.detach(address.id, session, tab);
      });
      webview.html = editorPageHtml(webview, (...p) => vscode.Uri.joinPath(d.extensionUri, ...p), randomBytes(16).toString("base64"), displayLanguage());
    },
  };

  // After an extension host restart the editor keeps the old tab and never asks for it again: its page talks to nothing. Drafts
  // did not survive either, so such a tab is closed and the loss is said.
  const revive = setTimeout(() => {
    const dead = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((tab) => tab.input instanceof vscode.TabInputCustom && tab.input.viewType === EDITOR_VIEW_TYPE && !resolved.has(tab.input.uri.toString()));
    if (dead.length === 0) return;
    void vscode.window.tabGroups.close(dead);
    void vscode.window.showInformationMessage(t("editor.shell.lost"));
  }, REVIVE_MS);

  const disposable = vscode.Disposable.from(
    { dispose: () => clearTimeout(revive) },
    changes,
    vscode.window.registerCustomEditorProvider(EDITOR_VIEW_TYPE, provider, { supportsMultipleEditorsPerDocument: false, webviewOptions: { retainContextWhenHidden: false } }),
    vscode.commands.registerCommand("codemcp.form.submit", () => active?.session?.submit(false)),
    vscode.commands.registerCommand("codemcp.form.close", () => (active?.session ? active.session.requestClose() : active?.close())),
    vscode.workspace.onDidChangeWorkspaceFolders((e) => {
      const gone = new Set(e.removed.map((f) => f.uri.toString()));
      if (gone.size > 0) service.drop((target) => target.root !== undefined && gone.has(target.root));
    }),
    { dispose: () => service.dispose() },
  );
  return { service, disposable };
}
