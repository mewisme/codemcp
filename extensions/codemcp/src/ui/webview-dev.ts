// Development only: the Webview pages loaded from the Vite dev server (`pnpm dev:webview`) instead of `dist/app`, so a saved edit
// hot-reloads inside the real editor, with the real host, data and theme. Free of `vscode` so the rules are testable.
//   - it is switched on by `CODEMCP_WEBVIEW_DEV=<origin>` and only when the extension is not a Production build (ui/activate.ts);
//   - the origin must be plain http on a loopback host with a port, nothing else: no credentials, path, query or other host;
//   - the CSP names that one origin (scripts, styles, fonts, images, one websocket) and keeps the page nonce for the inline
//     scripts; everything else stays as strict as in the shipped page (no eval, no forms, no base).
import { escapeHtml } from "./escape.js";

const ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/;
let active: string | undefined;

/** The validated origin, or undefined when `value` is not a plain loopback http origin with a port. */
export function parseDevOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const m = ORIGIN.exec(value);
  const port = m?.[2] === undefined ? 0 : Number(m[2]);
  return m !== null && port >= 1 && port <= 65535 ? value : undefined;
}

/** Called once at activation with the environment value and whether this is a non-Production extension. */
export function setWebviewDevOrigin(value: string | undefined, allowed: boolean): string | undefined {
  active = allowed ? parseDevOrigin(value) : undefined;
  return active;
}

/** The dev server origin while the dev mode is on. */
export const webviewDevOrigin = (): string | undefined => active;

export interface DevPage {
  origin: string;
  nonce: string;
  lang: string;
  title: string;
  /** The Vite-served entry module, e.g. `/src/webview/control-center.tsx`. */
  entry: string;
  /** Markup of the body before the scripts (already escaped by the caller). */
  body: string;
  /** Attributes of `<body>` (already escaped), e.g. ` data-page="approval"`. */
  bodyAttrs?: string;
}

/** The Content-Security-Policy of a dev page. */
export function devCsp(origin: string, nonce: string): string {
  const ws = origin.replace(/^http:/, "ws:");
  return [`default-src 'none'`, `style-src ${origin} 'nonce-${nonce}'`, `font-src ${origin}`, `script-src 'nonce-${nonce}' ${origin}`, `img-src ${origin} data:`, `connect-src ${origin} ${ws}`, `form-action 'none'`, `base-uri 'none'`].join("; ");
}

/** The page shell: React Fast Refresh preamble, the Vite client and the entry, all served by the dev server. */
export function devPageHtml(p: DevPage): string {
  const preamble = `import RefreshRuntime from "${p.origin}/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>(type)=>type;window.__vite_plugin_react_preamble_installed__=true;`;
  return `<!doctype html>
<html lang="${escapeHtml(p.lang)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${devCsp(p.origin, p.nonce)}"><meta property="csp-nonce" nonce="${p.nonce}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(p.title)}</title><link rel="stylesheet" href="${p.origin}/media/codicons/codicon.css"></head>
<body${p.bodyAttrs ?? ""}>${p.body}
<script nonce="${p.nonce}" type="module">${preamble}</script>
<script nonce="${p.nonce}" type="module" src="${p.origin}/@vite/client"></script>
<script nonce="${p.nonce}" type="module" src="${p.origin}${p.entry}"></script></body></html>`;
}
