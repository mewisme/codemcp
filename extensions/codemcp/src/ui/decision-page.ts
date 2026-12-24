// The shell of the isolated decision pages. The host builds the HTML shell and a JSON model of exactly what the page shows; the
// React page (src/webview/approval-detail.tsx) renders it. Free of `vscode` so it is testable.
//   - the CSP allows only our one nonce script (a module), local styles and local fonts: no inline script or style, no eval, no
//     network, no forms;
//   - every text of the model passes `visible` (control and bidirectional characters shown as escapes), every text of the shell
//     passes `escapeHtml`;
//   - the model travels as `<script type="application/json" id="model">` with `<` escaped, so no model text can end the element.
import type { DecisionView } from "./decision-model.js";
import { escapeHtml, visible } from "./escape.js";
import { legacyWebview } from "../webview-legacy/host/page.js";
import { legacyDecisionHtml } from "../webview-legacy/host/decision-page.js";
import { devPageHtml, webviewDevOrigin } from "./webview-dev.js";

export interface PageContext {
  cspSource: string;
  /** The stylesheet of the React pages (`dist/app/assets/approval-detail.css`). */
  css: string;
  /** The editor's codicon stylesheet. */
  icons: string;
  /** The page script (`dist/app/approval-detail.js`), loaded as a module. */
  js: string;
  nonce: string;
  /** Display language of the editor (`vscode.env.language`). */
  lang?: string;
}

/** Keys whose values are identifiers the page posts back verbatim; they are never rewritten. */
const IDENTIFIERS: ReadonlySet<string> = new Set(["previewId", "scope"]);

/** The model with every text made visible. Numbers, booleans and identifier fields are kept as they are. */
export function cleaned<T>(value: T, key = ""): T {
  if (typeof value === "string") return (IDENTIFIERS.has(key) ? value : visible(value)) as T;
  if (Array.isArray(value)) return value.map((v) => cleaned(v as unknown, key)) as T;
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleaned(v as unknown, k)])) as T;
  return value;
}

/** The model as JSON that is safe inside a `<script>` element (no `<`, so no `</script>` or `<!--`). */
export const modelJson = (v: DecisionView): string => JSON.stringify(cleaned(v)).replace(/</g, "\\u003c");

/** The page (the previous hand-written one in a `--legacy` bundle). Nothing is interpolated unescaped; the CSP forbids everything except our one nonce script and local styles. */
export function decisionHtml(ctx: PageContext, v: DecisionView): string {
  if (legacyWebview()) return legacyDecisionHtml(ctx, v);
  const dev = webviewDevOrigin();
  if (dev !== undefined) return devPageHtml({ origin: dev, nonce: ctx.nonce, lang: ctx.lang ?? "en", title: visible(v.title), entry: "/src/webview/approval-detail.tsx", bodyAttrs: ` data-page="${escapeHtml(v.page)}"`, body: `<div id="app"></div>\n<script nonce="${ctx.nonce}" type="application/json" id="model">${modelJson(v)}</script>` });
  const csp = [`default-src 'none'`, `style-src ${ctx.cspSource}`, `font-src ${ctx.cspSource}`, `script-src 'nonce-${ctx.nonce}'`, `img-src data:`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  return `<!doctype html>
<html lang="${escapeHtml(ctx.lang ?? "en")}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(visible(v.title))}</title><link rel="stylesheet" href="${ctx.icons}"><link rel="stylesheet" href="${ctx.css}"></head>
<body data-page="${escapeHtml(v.page)}"><div id="app"></div>
<script nonce="${ctx.nonce}" type="application/json" id="model">${modelJson(v)}</script>
<script nonce="${ctx.nonce}" type="module" src="${ctx.js}"></script></body></html>`;
}
