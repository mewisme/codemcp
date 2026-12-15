
import { t } from "../i18n.js";// The vscode-free shape of a Quick Pick confirmation: what is shown and which line means "do nothing".
// Cancel, Escape and a dismissed picker all resolve to nothing; the confirming line is never the default of a yes/no question.

export const CANCEL_LABEL = "Cancel";

/** One line of a confirmation picker. A separator or a line without `value` is information and never confirms. */
export interface PickLine { label: string; description?: string; detail?: string; value?: string; separator?: boolean }

/** The sentences of a detail text, one information line each, so nothing is cut off at the end of one long line. */
export function detailSentences(detail: string): string[] {
  return detail.split(/\n+|(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length > 0);
}

const cancelLine = (): PickLine => ({ label: t("ui.confirm_pick.cancel"), description: t("ui.confirm_pick.do_nothing"), detail: t("ui.confirm_pick.nothing_changes"), value: CANCEL_LABEL });

/** Yes/no: Cancel first (the default), then the one confirming button. */
export function confirmLines(detail: string, button: string): PickLine[] {
  return [
    ...detailSentences(detail).map((label): PickLine => ({ label, separator: true })),
    cancelLine(),
    { label: button, ...(detail !== "" ? { detail } : {}), value: button },
  ];
}

/** Several named answers: the first button is the default; Cancel is always last. */
export function choiceLines(detail: string, buttons: readonly string[]): PickLine[] {
  return [
    ...detailSentences(detail).map((label): PickLine => ({ label, separator: true })),
    ...buttons.map((b): PickLine => ({ label: b, value: b })),
    cancelLine(),
  ];
}

/** The answer of a picker: the chosen button, or `undefined` for Cancel and dismissal. */
export function answerOf(chosen: string | undefined): string | undefined {
  return chosen === undefined || chosen === CANCEL_LABEL ? undefined : chosen;
}
