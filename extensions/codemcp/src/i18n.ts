// Localization of everything the extension shows. English is the source language: the English sentence IS the message key,
// so a missing translation falls back to readable English and `tr("...")` reads the same in code, tests and logs.
// VS Code picks the language (Configure Display Language); `l10n/bundle.l10n.<lang>.json` holds the translations and
// `package.nls.<lang>.json` the manifest strings (commands, views, settings). This module never imports `vscode`, so it also
// runs in unit tests (where no translator is installed and English is returned).
export type Arg = string | number | boolean;
type Translator = (message: string, ...args: Arg[]) => string;

let translator: Translator | undefined;
let bundle: Readonly<Record<string, string>> = {};

/** Installs VS Code's translator and the loaded bundle (empty for English). Called once from `activate`. */
export function installL10n(t: Translator, loaded: Readonly<Record<string, string>> | undefined): void {
  translator = t;
  bundle = loaded ?? {};
}

/** Test hook: back to plain English. */
export function resetL10n(): void {
  translator = undefined;
  bundle = {};
}

/** Replaces `{0}`, `{1}` … by the arguments; an unknown index is left as written. */
export function format(message: string, args: readonly Arg[]): string {
  return args.length === 0 ? message : message.replace(/\{(\d+)\}/g, (m, i: string) => (Number(i) < args.length ? String(args[Number(i)]) : m));
}

/** Translates an English message. Placeholders are `{0}`, `{1}`; the message must be a plain string literal (checked by the l10n test). */
export function tr(message: string, ...args: Arg[]): string {
  return translator !== undefined ? translator(message, ...args) : format(message, args);
}

/** The translation table of the current language as JSON that is safe inside a `<script>` element (no `<`, so no `</script>`). */
export function bundleJson(): string {
  return JSON.stringify(bundle).replace(/</g, "\\u003c");
}
