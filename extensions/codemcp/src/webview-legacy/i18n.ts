// The page's translator. The extension host embeds the translation table of the editor's display language as JSON in the page
// (`<script type="application/json" id="l10n">`); a message without an entry is shown in English, which is also the message key.
let table: Record<string, string> = {};
try {
  const raw = document.getElementById("l10n")?.textContent;
  if (raw) table = JSON.parse(raw) as Record<string, string>;
} catch { /* a damaged table only means English */ }

/** Translates an English message; `{0}`, `{1}` are replaced by the arguments. The message must be a plain string literal. */
export function tr(message: string, ...args: (string | number | boolean)[]): string {
  const m = Object.prototype.hasOwnProperty.call(table, message) ? table[message]! : message;
  return args.length === 0 ? m : m.replace(/\{(\d+)\}/g, (x, i: string) => (Number(i) < args.length ? String(args[Number(i)]) : x));
}
