// The legacy decision pages (approval, OAuth consent, OAuth rebind, Telegram pairing review): the previous hand-written markup that
// src/webview-legacy/approval-detail.ts drives. Built only into a `bundle.mjs --legacy` package, as a rollback for the React page.
// It renders the same model the React page does, so the facts, texts and gates are identical.
import type { DecisionView, FactView, SectionView } from "../../ui/decision-model.js";
import type { PageContext } from "../../ui/decision-page.js";
import { escapeHtml, visible } from "../../ui/escape.js";

const e = (s: string): string => escapeHtml(visible(s));

const dl = (facts: FactView[]): string => `<dl>${facts.map((f) => `<dt>${e(f.label)}</dt><dd>${f.strong === true ? `<strong>${e(f.value)}</strong>` : e(f.value)}</dd>`).join("")}</dl>`;

const diff = (t: string): string =>
  t.split("\n").map((l) => `<span class="${l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : ""}">${e(l)}</span>`).join("\n");

function section(s: SectionView, v: DecisionView): string {
  switch (s.kind) {
    case "alert": return `<p class="warn" role="${s.role}">${e(s.text)}</p>`;
    case "facts": return dl(s.facts);
    case "text": return `<p style="white-space:pre-wrap">${e(s.text)}</p>`;
    case "managed": return `<section class="managed" aria-labelledby="managed-h"><h2 id="managed-h">${e(s.heading)}</h2><p class="warn">${e(s.warning)}</p>${dl(s.facts)}</section>`;
    case "code": return `<h2>${e(s.heading)}</h2>${s.alert !== undefined ? `<p class="warn" role="alert">${e(s.alert)}</p>` : ""}<pre class="body" tabindex="0">${s.diff ? diff(s.text) : e(s.text)}</pre>`;
    case "previews": return `<section aria-labelledby="preview-h"><h2 id="preview-h">${e(s.heading)}</h2><div class="actions">${s.links.map((p) => `<button type="button" class="secondary" data-preview="${escapeHtml(p.previewId)}">${e(p.label)}</button>`).join("")}</div>${s.notes.map((n) => `<p class="hint">${e(n)}</p>`).join("")}</section>`;
    case "pick": return `<fieldset><legend>${e(s.legend)}</legend>${s.rows.map((r, i) => `<div class="scope-row"><input type="checkbox" id="scope-${i}" data-scope="${escapeHtml(r.scope)}"${r.offered ? (r.checked ? " checked" : "") : " disabled"}><label for="scope-${i}"><strong>${e(r.word)}</strong>${r.high ? ` <span class="high">${e(v.labels.highRisk)}</span>` : ""} — ${e(r.help)}${r.requested ? ` <span class="scope">${e(v.labels.askedFor)}</span>` : ""}</label></div>`).join("")}<p class="hint">${e(s.hint)}</p></fieldset>`;
    case "markdown": return `<h2>${e(s.heading)}</h2><pre class="body" tabindex="0">${e(s.text)}</pre>`;
    case "list": return `<fieldset><legend>${e(s.legend)}</legend><ul>${s.rows.map((r) => `<li><strong>${e(r.word)}</strong>${r.high ? ` <span class="high">${e(v.labels.highRisk)}</span>` : ""} — ${e(r.help)}</li>`).join("")}</ul></fieldset>`;
  }
}

/** The page. Nothing is interpolated unescaped; the CSP forbids everything except our one nonce script and local styles. */
export function legacyDecisionHtml(ctx: PageContext, v: DecisionView): string {
  const csp = [`default-src 'none'`, `style-src ${ctx.cspSource}`, `script-src 'nonce-${ctx.nonce}'`, `form-action 'none'`, `base-uri 'none'`].join("; ");
  const a = v.actions;
  const positive = v.page === "approval" ? "allowOnce" : "approve";
  const buttons = [
    a.positive !== undefined ? `<button type="button" data-choice="${positive}"${positive === "approve" ? ` id="approve"` : ""}>${e(a.positive.label)}</button>` : "",
    a.session !== undefined ? `<button type="button" class="secondary" data-choice="allowSession">${e(a.session.label)}</button><span class="scope">${e(a.session.scope)}</span>` : "",
    `<button type="button" class="secondary" data-choice="deny" autofocus>${e(a.deny.label)}</button>`,
  ].join("");
  return `<!doctype html>
<html lang="${escapeHtml(ctx.lang ?? "en")}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(v.title)}</title><link rel="stylesheet" href="${ctx.css}"></head>
<body data-page="${escapeHtml(v.page)}"><main><h1>${e(v.title)}</h1>${v.lead !== undefined ? `<p class="lead">${e(v.lead)}</p>` : ""}${v.sections.map((s) => section(s, v)).join("")}
${v.countdown !== undefined ? `<p class="hint">${e(v.countdown.before)}<span id="countdown" data-expires="${Math.trunc(v.countdown.expiresAtUnixMs)}">${e(v.countdown.initial)}</span>${e(v.countdown.after)}</p>` : ""}
<div class="actions">${buttons}</div>
<p class="hint">${e(v.footer)}</p></main>
<script nonce="${ctx.nonce}" src="${ctx.js}"></script></body></html>`;
}
