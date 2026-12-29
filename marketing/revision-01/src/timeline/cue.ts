/**
 * Sound cues. Each scene keeps its cues beside its picture (`scenes/<id>/cues.ts`) in scene-local frames,
 * so picture and sound move together. scripts/audio.ts renders them.
 */
export type CueKind =
  | "key" // one soft mechanical keystroke
  | "keyHeavy" // a big deliberate key slam (⌘C / Ctrl+V)
  | "typing" // a run of keystrokes; needs `dur`
  | "click" // mouse click
  | "tick" // tiny interface feedback
  | "pop" // item appears
  | "send" // message leaves
  | "whoosh" // spatial transition; `dur` sets length
  | "riser" // tension build; `dur` sets length
  | "impact" // soft low hit
  | "error" // muted negative tone
  | "success" // warm positive tone
  | "notify" // phone notification
  | "stamp" // commit sealed
  | "scan" // search sweep; `dur` sets length
  | "sonic"; // the CodeMCP signature motif

export interface Cue {
  /** Scene-local frame. */
  f: number;
  kind: CueKind;
  /** Linear gain multiplier, default 1. */
  gain?: number;
  /** -1 (left) … 1 (right). */
  pan?: number;
  /** Length in frames, for typing/whoosh/riser/scan. */
  dur?: number;
}
