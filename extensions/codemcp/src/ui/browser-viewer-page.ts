// The shell of the viewer tab. The host builds the HTML; the React page (src/webview/browser-viewer.tsx) draws the frames the host
// sends and posts the few message shapes decoded in browser-viewer.ts. Free of `vscode`, so it is testable.
//   - the CSP allows our one nonce module script, local styles and fonts, and `data:` images (a frame is a data URL); no eval, no
//     network, no forms, no inline script;
//   - the session id travels in the shell only as an escaped title, never as markup.
import { escapeHtml, visible } from "./escape.js";
import { devPageHtml, webviewDevOrigin } from "./webview-dev.js";
import { t } from "../i18n.js";

export interface ViewerPageContext {
  cspSource: string;
  /** The stylesheet of the page (`dist/app/assets/browser-viewer.css`). */
  css: string;
  /** The editor's codicon stylesheet. */
  icons: string;
  /** The page script (`dist/app/browser-viewer.js`), loaded as a module. */
  js: string;
  nonce: string;
  lang?: string;
}

export const viewerTitle = (sessionId: string): string => visible(t("ui.browser_viewer.watching_session", { id: sessionId }));

export function viewerHtml(ctx: ViewerPageContext, sessionId: string): string {
  const title = viewerTitle(sessionId);
  const dev = webviewDevOrigin();
  const body = `<div id="app" aria-busy="true"><p>${escapeHtml(t("common.loading"))}</p></div>`;
  if (dev !== undefined) return devPageHtml({ origin: dev, nonce: ctx.nonce, lang: ctx.lang ?? "en", title, entry: "/src/webview/browser-viewer.tsx", body });
  const csp = [`default-src 'none'`, `style-src ${ctx.cspSource} 'nonce-${ctx.nonce}'`, `font-src ${ctx.cspSource}`, `script-src 'nonce-${ctx.nonce}'`, `img-src data:`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  return `<!doctype html>
<html lang="${escapeHtml(ctx.lang ?? "en")}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><link rel="stylesheet" href="${ctx.icons}"><link rel="stylesheet" href="${ctx.css}"></head>
<body>${body}
<script nonce="${ctx.nonce}" type="module" src="${ctx.js}"></script></body></html>`;
}
