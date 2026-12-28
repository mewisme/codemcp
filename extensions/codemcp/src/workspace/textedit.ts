import { ProtocolError } from "@codemcp/protocol";

export interface TextEdit {
  oldText: string;
  newText: string;
  replaceAll?: boolean | undefined;
}

export interface Replacement {
  /** UTF-16 offsets into the original text (VS Code positions are UTF-16 based). */
  start: number;
  end: number;
  newText: string;
}

/** Where `needle` occurs; the search goes on `step` after each match, so a step of 1 also finds matches that overlap. */
function occurrences(haystack: string, needle: string, step: number): number[] {
  const out: number[] = [];
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + step)) out.push(i);
  return out;
}

/**
 * Turns exact-match edits into non-overlapping replacements against the ORIGINAL text. Every `oldText` must match
 * exactly once unless `replaceAll` is set; a missing or ambiguous match is a conflict, never a guess. Ranges that
 * overlap are refused so the outcome never depends on application order.
 */
export function planEdits(text: string, edits: TextEdit[]): Replacement[] {
  const plan: Replacement[] = [];
  edits.forEach((e, i) => {
    if (e.oldText.length === 0) throw new ProtocolError("InvalidRequest", `edit ${i + 1}: oldText must not be empty`);
    const hits = occurrences(text, e.oldText, e.replaceAll === true ? e.oldText.length : 1);
    if (hits.length === 0) throw new ProtocolError("Conflict", `edit ${i + 1}: oldText was not found (the file may have changed)`);
    if (hits.length > 1 && e.replaceAll !== true) throw new ProtocolError("Conflict", `edit ${i + 1}: oldText matches ${hits.length} places; add context or set replaceAll`);
    for (const h of hits) plan.push({ start: h, end: h + e.oldText.length, newText: e.newText });
  });
  plan.sort((a, b) => a.start - b.start);
  for (let i = 1; i < plan.length; i++) {
    if (plan[i]!.start < plan[i - 1]!.end) throw new ProtocolError("InvalidRequest", "edits overlap");
  }
  return plan;
}

/** Applies a plan produced by {@link planEdits}. */
export function applyPlan(text: string, plan: Replacement[]): string {
  let out = "";
  let at = 0;
  for (const r of plan) {
    out += text.slice(at, r.start) + r.newText;
    at = r.end;
  }
  return out + text.slice(at);
}
