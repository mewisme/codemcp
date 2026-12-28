// The shapes the host and the Control Center page exchange for editable forms. Types only (no runtime imports), so the page
// bundle and the host share one definition. A form is described by the host; the page can only show it and answer with the
// ids of fields the host listed and values of the kind the host declared. It never names a setting key, a secret key, a
// command or a gateway method.

export type FieldValue = string | number | boolean | string[];

/** The largest number, either way, a form message may carry; the page refuses more before it sends. */
export const NUMBER_LIMIT = 1e9;

export type FieldKind = "text" | "url" | "number" | "boolean" | "select" | "multiselect" | "tags" | "textarea" | "readonly";

/** What saving a change does to the running product: nothing more (live), a reconnect of one transport, or it applies when the gateway next starts. */
export type Impact = "live" | "reconnect" | "restart";

export interface FieldOption { value: string; label: string }

export interface ResolvedField {
  id: string;
  kind: FieldKind;
  label: string;
  help?: string;
  /** The current value. */
  value?: FieldValue;
  /** Opaque revision of the current value, sent back on save so a change made elsewhere meanwhile is noticed. */
  rev: string;
  defaultValue?: FieldValue;
  /** Where the value comes from: `Default`, `User settings`, `Workspace settings`. */
  origin?: string;
  placeholder?: string;
  options?: FieldOption[];
  min?: number;
  max?: number;
  /** A text field that holds a path: the page offers a button that opens the editor's own dialog for it. */
  pick?: "file" | "folder";
  integer?: boolean;
  /** What the − / + buttons of a whole-number field add or remove. */
  step?: number;
  maxLength?: number;
  maxItems?: number;
  /** Shown only while another field of the same form has this value. */
  showWhen?: { field: string; equals: string | boolean };
  /** A field that exists but cannot be changed (legacy, or blocked now); the reason is shown as text. */
  readonlyReason?: string;
  /** What is wrong with the stored value, when it is not valid. */
  invalid?: string;
  impact: Impact;
}

export interface ResolvedForm {
  formId: string;
  schemaVersion: number;
  title: string;
  description?: string;
  /** Opaque revision of the whole form (changes when any field's revision changes). */
  revision: string;
  /** Every field of the form, also under a search: a draft is only ever compared with the whole form. */
  fields: ResolvedField[];
  /** Under a search, the ids of the fields it matches; absent when nothing is searched for. */
  matches?: string[];
  canSave: boolean;
  blockedReason?: string;
}

export interface FormChange { base: string; value: FieldValue }

export interface FormSubmit {
  type: "form.submit";
  formId: string;
  schemaVersion: number;
  revision: string;
  /** `all` refuses the whole save when any field changed elsewhere meanwhile; `nonConflicting` saves the others. */
  mode: "all" | "nonConflicting";
  changes: Record<string, FormChange>;
}

export interface FormCancel { type: "form.cancel"; formId: string }

/** The page asks the host to open a file or folder dialog for one path field. It names the field, never a path. */
export interface FormPick { type: "form.pick"; formId: string; fieldId: string }

/** The host's answer to a pick the person completed: the chosen path (a cancelled dialog sends nothing). */
export interface FormPicked { type: "form.picked"; formId: string; fieldId: string; value: string }

/** The host's answer to a submit. `ok` is true only when every requested change was applied and read back. */
export interface FormResult {
  type: "form.result";
  formId: string;
  ok: boolean;
  message: string;
  applied: string[];
  /** Per field: why it was not applied (a refused value, a failed write, an override). */
  failed: Record<string, string>;
  /** Fields that changed elsewhere since the page loaded them. */
  conflicts: string[];
  /** Validation problems found before anything was written. */
  fieldErrors: Record<string, string>;
}
