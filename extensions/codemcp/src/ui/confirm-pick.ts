// The vscode-free shape of a Quick Pick with several named answers: what is shown. There is no Cancel line: Escape and a
// dismissed picker resolve to nothing.
import type { Choice } from "./operations-flow.js";

/** The sentences of a detail text, one information line each, so nothing is cut off at the end of one long line. */
export function detailSentences(detail: string): string[] {
  return detail.split(/\n+|(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length > 0);
}

/** Several named answers, the detail shown above them as information lines. */
export function choiceLines(detail: string, buttons: readonly string[]): Choice<string>[] {
  return [
    ...detailSentences(detail).map((label): Choice<string> => ({ label, separator: true })),
    ...buttons.map((b): Choice<string> => ({ label: b, value: b })),
  ];
}
