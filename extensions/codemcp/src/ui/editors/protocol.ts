// What a form-editor tab and the extension host say to each other. Types and the strict decoder only, so the page bundle and the
// host share one definition. A draft is plain non-secret data: secrets are asked in a dialog at the moment they are used and
// never travel in a draft, a state or an error.
import { decodeDialogAnswer, type DialogAnswer, type DialogHostMessage } from "../dialog-types.js";

export const EDITOR_KINDS = ["bearer", "profile", "gateway", "model", "routing", "named", "oauth-client", "mcp-server"] as const;
export type EditorKind = (typeof EDITOR_KINDS)[number];
export const isEditorKind = (v: unknown): v is EditorKind => EDITOR_KINDS.includes(v as EditorKind);

export const EDITOR_VIEW_TYPE = "codemcp.formEditor";

/** What a tab edits. `id` is the stable identity of the object; absent, the tab creates one. */
export interface EditorTarget {
  id?: string;
  /** The configuration source or workload the object belongs to. */
  scope?: string;
  /** Workspace root URI string, when the object belongs to one root. */
  root?: string;
  /** The field to focus when the tab opens (a deep link from search). */
  field?: string;
}

export type EditorTone = "ok" | "warn" | "error" | "neutral";
export interface EditorBanner { tone: EditorTone; title: string; text?: string }

/** One property of a comparison: what is in use and what the draft would make of it. */
export interface ReviewRow { label: string; current: string; proposed: string; changed?: boolean }

export interface ReviewModel {
  title: string;
  note?: string;
  rows: ReviewRow[];
  warnings?: EditorBanner[];
  /** A real, already sanitized text diff shown as preformatted text. */
  pre?: string;
  confirmLabel: string;
}

/** `failed`: the first read did not succeed; nothing is shown to edit until a retry does. `gone`: the target will not come back. */
export type EditorStatus = "loading" | "failed" | "editing" | "review" | "busy" | "conflict" | "gone";

export interface EditorState {
  kind: EditorKind;
  title: string;
  /** Where the object lives, shown above the title. */
  crumb: string;
  status: EditorStatus;
  /** Increments when the host replaced the draft: the page then takes `draft` instead of its own. */
  rev: number;
  draft: unknown;
  /** The per-kind view model the adapter loaded (choices, limits, facts). Never a secret. */
  data: unknown;
  /** The draft differs from what was loaded: nothing has been applied. */
  pending: boolean;
  errors: Record<string, string>;
  banner?: EditorBanner;
  /** Set in `review`; confirming needs this token, which dies with any change to the draft. */
  review?: ReviewModel & { token: number };
  conflict?: { rows: ReviewRow[]; note?: string };
  primary: { label: string; disabled: boolean };
  footnote?: string;
  focus?: string;
  /** Counts the requests for `focus`, so asking for one field twice focuses it twice. */
  focusSeq?: number;
  /** Counts the refused saves that marked a field: the page moves to the first one each time it grows. */
  jump?: number;
}

export type EditorHostMessage = { type: "editor.state"; state: EditorState } | DialogHostMessage;

export type EditorPageMessage =
  | { type: "editor.ready" }
  /** Every change, in order: the host keeps the latest one so a closed tab loses nothing it received. `rev` is the state it was typed into. */
  | { type: "editor.draft"; seq: number; rev: number; draft: unknown; /** Set by the decoder only: the draft was over `DRAFT_LIMIT` and was left out. */ tooLarge?: true }
  | { type: "editor.submit" }
  | { type: "editor.confirm"; token: number }
  /** Leaves the review or comparison and goes back to the fields. */
  | { type: "editor.back" }
  /** After a conflict: take what is saved now, or keep the draft on top of it. */
  | { type: "editor.resolve"; how: "reload" | "rebase" }
  | { type: "editor.discard" }
  | { type: "editor.close" }
  /** Reads the target again after the first read failed. */
  | { type: "editor.retry" }
  /** A command of one kind of editor (open a source, refresh a catalogue, pick a file); the adapter decides what it means. */
  | { type: "editor.action"; id: string; arg?: string }
  | DialogAnswer;

/** The largest draft the host accepts, as JSON text. */
export const DRAFT_LIMIT = 64 * 1024;
const ACTION = /^[a-z][a-zA-Z0-9._-]{0,63}$/;
const only = (o: object, keys: string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** The exact shape or nothing. The draft itself is checked again by the adapter of its kind. */
export function decodeEditorMessage(raw: unknown): EditorPageMessage | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const type: unknown = Reflect.get(raw, "type");
  if (typeof type !== "string") return undefined;
  if (type.startsWith("dialog.")) return decodeDialogAnswer(raw);
  switch (type) {
    case "editor.ready":
    case "editor.submit":
    case "editor.back":
    case "editor.discard":
    case "editor.close":
    case "editor.retry":
      return only(raw, ["type"]) ? { type } : undefined;
    case "editor.draft": {
      const seq: unknown = Reflect.get(raw, "seq");
      const rev: unknown = Reflect.get(raw, "rev");
      const draft: unknown = Reflect.get(raw, "draft");
      if (!only(raw, ["type", "seq", "rev", "draft"]) || !count(seq) || !count(rev) || typeof draft !== "object" || draft === null) return undefined;
      // Not dropped: the page shows this change, so the person has to be told that it is not kept.
      return JSON.stringify(draft).length <= DRAFT_LIMIT ? { type, seq, rev, draft } : { type, seq, rev, draft: null, tooLarge: true };
    }
    case "editor.confirm": {
      const token: unknown = Reflect.get(raw, "token");
      return only(raw, ["type", "token"]) && count(token) ? { type, token } : undefined;
    }
    case "editor.resolve": {
      const how: unknown = Reflect.get(raw, "how");
      return only(raw, ["type", "how"]) && (how === "reload" || how === "rebase") ? { type, how } : undefined;
    }
    case "editor.action": {
      const id: unknown = Reflect.get(raw, "id");
      const arg: unknown = Reflect.get(raw, "arg");
      if (!only(raw, ["type", "id", "arg"]) || typeof id !== "string" || !ACTION.test(id)) return undefined;
      if (arg === undefined) return { type, id };
      return typeof arg === "string" && arg.length <= 2048 ? { type, id, arg } : undefined;
    }
    default:
      return undefined;
  }
}
