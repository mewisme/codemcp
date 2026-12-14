// The legacy Control Center page shell: hand-written DOM renderer + plain CSS (built only by `bundle.mjs --legacy`). The default
// build uses the React/Vite page in ui/control-center.ts; this one exists so a package can be cut with `--legacy` as a rollback.
import type * as vscode from "vscode";
import { bundleJson, tr } from "../../i18n.js";
import { escapeHtml } from "../../ui/escape.js";

/** True only in a bundle built with `--legacy` (an esbuild define); source runs (tests) use the React page. */
declare const __WEBVIEW_LEGACY__: boolean | undefined;
export const legacyWebview = (): boolean => typeof __WEBVIEW_LEGACY__ !== "undefined" && __WEBVIEW_LEGACY__;

export function legacyPageHtml(webview: Pick<vscode.Webview, "cspSource" | "asWebviewUri">, uri: (...p: string[]) => vscode.Uri, nonce: string, lang: string): string {
  const css = webview.asWebviewUri(uri("dist", "webview", "control-center.css"));
  const unifiedCss = webview.asWebviewUri(uri("dist", "webview", "unified.css"));
  const actionLayoutCss = webview.asWebviewUri(uri("dist", "webview", "action-layout.css"));
  const icons = webview.asWebviewUri(uri("media", "codicons", "codicon.css"));
  const js = webview.asWebviewUri(uri("dist", "webview", "control-center.js"));
  const csp = [`default-src 'none'`, `style-src ${webview.cspSource}`, `font-src ${webview.cspSource}`, `script-src 'nonce-${nonce}'`, `img-src ${webview.cspSource} data:`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  return `<!doctype html>
<html lang="${escapeHtml(lang)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(tr("CodeMCP Control Center"))}</title><link rel="stylesheet" href="${icons}"><link rel="stylesheet" href="${css}"><link rel="stylesheet" href="${unifiedCss}"><link rel="stylesheet" href="${actionLayoutCss}"></head>
<body><div id="app" aria-busy="true"><p>${escapeHtml(tr("Loading…"))}</p></div><div id="live" class="live" role="status" aria-live="polite"></div>
<script nonce="${nonce}" type="application/json" id="l10n">${bundleJson()}</script>
<script nonce="${nonce}" src="${js}"></script></body></html>`;
}
