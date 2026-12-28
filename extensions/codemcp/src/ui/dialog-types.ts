// The messages of the dialogs the Control Center page shows on the host's behalf (type-only; the page imports it too). The host
// asks, the page shows a modal dialog and answers with the id it was given. A dialog never carries a command, a path or a URL.

/** One line of a choice: information (`separator`) or something to pick (`selected` marks the current one). The page answers with the line's index only. */
export interface DialogLine { label: string; description?: string; detail?: string; separator?: true; selected?: true }

export type DialogOpen =
  | { type: "dialog.open"; id: string; kind: "confirm"; title: string; detail: string; button: string; danger: boolean }
  /** `keep`: the page reports what is typed, so the host can show it again after the page was hidden. Never set for a secret. */
  | { type: "dialog.open"; id: string; kind: "input"; title: string; prompt: string; value: string; password: boolean; multiline: boolean; submit?: string; keep?: true }
  /** Several ordinary fields as one question; never used for a secret. */
  | { type: "dialog.open"; id: string; kind: "fields"; title: string; prompt: string; fields: { label: string; value: string }[]; keep?: true }
  | { type: "dialog.open"; id: string; kind: "choose"; title: string; note: string; items: DialogLine[]; button?: string }
  /** Values to copy once (a client secret): the page shows the label and the text and asks the host to copy by index. */
  | { type: "dialog.open"; id: string; kind: "reveal"; title: string; note: string; items: { label: string; text: string }[] };
/** The host rejected a typed value; the dialog stays open and shows `text`. */
export interface DialogInvalid { type: "dialog.invalid"; id: string; text: string }
/** How the copy of one value of a `reveal` dialog ended; the value itself is never in the message. */
export interface DialogCopied { type: "dialog.copied"; id: string; index: number; ok: boolean }
/** The host settled the dialog (answered, cancelled, page hidden): the page removes it. */
export interface DialogClose { type: "dialog.close"; id: string }

export interface DialogConfirm { type: "dialog.confirm"; id: string; accepted: boolean }
/** `value: null` is Cancel or Escape. */
export interface DialogInput { type: "dialog.input"; id: string; value: string | null }
/** The values of a `fields` dialog in order; `null` is Cancel or Escape. */
export interface DialogFields { type: "dialog.fields"; id: string; values: string[] | null }
/** What is in a `keep` input (or the `field` of a `keep` fields dialog) right now; it decides nothing. */
export interface DialogEdit { type: "dialog.edit"; id: string; value: string; field?: number }
/** A choice: the picked line's index, or `null` for Cancel, Escape or Close. */
export interface DialogPick { type: "dialog.pick"; id: string; index: number | null }
/** Copy one value of a `reveal` dialog; the host writes the clipboard, the page never does. */
export interface DialogCopy { type: "dialog.copy"; id: string; index: number }

export type DialogHostMessage = DialogOpen | DialogInvalid | DialogCopied | DialogClose;
export type DialogAnswer = DialogConfirm | DialogInput | DialogFields | DialogEdit | DialogPick | DialogCopy;

/** The longest text of a one-line input dialog. */
export const DIALOG_INPUT_LIMIT = 4096;
/** The longest text of a multiline input dialog (a pasted reply): what the gateway stores for a task result. */
export const DIALOG_TEXT_LIMIT = 64 * 1024;
const ID = /^d[0-9]{1,9}$/;
const only = (o: object, keys: string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const index = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1000;

/** Strict decoder of what the page may answer: the exact shape or nothing. */
export function decodeDialogAnswer(raw: object): DialogAnswer | undefined {
  const type: unknown = Reflect.get(raw, "type");
  const id: unknown = Reflect.get(raw, "id");
  if (typeof id !== "string" || !ID.test(id)) return undefined;
  if (type === "dialog.confirm") {
    const accepted: unknown = Reflect.get(raw, "accepted");
    return only(raw, ["type", "id", "accepted"]) && typeof accepted === "boolean" ? { type, id, accepted } : undefined;
  }
  if (type === "dialog.edit") {
    const value: unknown = Reflect.get(raw, "value");
    const field: unknown = Reflect.get(raw, "field");
    if (!only(raw, ["type", "id", "value", "field"]) || typeof value !== "string" || value.length > DIALOG_TEXT_LIMIT) return undefined;
    if (field === undefined) return { type, id, value };
    return index(field) ? { type, id, value, field } : undefined;
  }
  if (type === "dialog.input") {
    const value: unknown = Reflect.get(raw, "value");
    if (!only(raw, ["type", "id", "value"])) return undefined;
    if (value === null) return { type, id, value: null };
    return typeof value === "string" && value.length <= DIALOG_TEXT_LIMIT ? { type, id, value } : undefined;
  }
  if (type === "dialog.fields") {
    const values: unknown = Reflect.get(raw, "values");
    if (!only(raw, ["type", "id", "values"])) return undefined;
    if (values === null) return { type, id, values: null };
    return Array.isArray(values) && values.length <= 8 && values.every((v): v is string => typeof v === "string" && v.length <= DIALOG_INPUT_LIMIT) ? { type, id, values } : undefined;
  }
  if (type === "dialog.pick") {
    const i: unknown = Reflect.get(raw, "index");
    return only(raw, ["type", "id", "index"]) && (i === null || index(i)) ? { type, id, index: i } : undefined;
  }
  if (type === "dialog.copy") {
    const i: unknown = Reflect.get(raw, "index");
    return only(raw, ["type", "id", "index"]) && index(i) ? { type, id, index: i } : undefined;
  }
  return undefined;
}
