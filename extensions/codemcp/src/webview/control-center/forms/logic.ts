// The form drafts, without any React or DOM: what the person typed, which fields are dirty or in conflict, the message a
// save sends and what is safe to keep in the page's saved state. The host describes a form; this module only answers with
// ids the host listed and values of the kind the host declared. It never names a setting, a secret key, a command or a method.
//
// Draft rules: a field is dirty once it differs from the value the host last showed. A refresh updates clean fields, leaves
// dirty fields alone, and flags a dirty field whose value changed elsewhere as a conflict (never overwritten silently).
// Nothing is saved on typing: Save sends the dirty fields, and success is shown only after the host's answer. A secret the
// person typed lives only in this store's memory (never in the saved page state, never drawn back as text) and is dropped on
// save, cancel, leaving the section and closing the page.
import { NUMBER_LIMIT, type FieldValue, type FormResult, type FormSubmit, type ResolvedField, type ResolvedForm } from "../../../ui/forms/types";
import { t } from "../../../lib/i18n";

export interface Draft {
  server: ResolvedForm | undefined;
  /** The revision of each field when its current draft started. */
  base: Record<string, string>;
  values: Record<string, FieldValue>;
  /** What was typed in a text-like control, kept as typed (a half-typed number is not a value yet). */
  raw: Record<string, string>;
  bad: Set<string>;
  conflicts: Set<string>;
  errors: Record<string, string>;
  formError: string | undefined;
  status: { ok: boolean; text: string } | undefined;
  pending: boolean;
  /** The field whose stored value is being reset, while that one-field save is in flight. */
  repairing?: string | undefined;
  /** Counts the failed saves that left a marked field: the page moves to the first one each time it grows. */
  jump: number;
}

export type SavedDrafts = Record<string, { values: Record<string, FieldValue>; base: Record<string, string> }>;

export type SubmitOutcome =
  | { kind: "idle" }
  | { kind: "blocked" }
  | { kind: "submit"; message: FormSubmit };

const REV = /^[a-f0-9]{16}$/;

export const sameValue = (a: FieldValue | undefined, b: FieldValue | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);

function validValue(v: unknown): v is FieldValue {
  return typeof v === "string" ? v.length <= 4096 : typeof v === "number" ? Number.isFinite(v) : typeof v === "boolean" ? true : Array.isArray(v) && v.length <= 100 && v.every((x) => typeof x === "string" && x.length <= 4096);
}

export const fieldText = (v: FieldValue | undefined): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : Array.isArray(v) ? v.join("\n") : "");

export const shownValue = (v: FieldValue | undefined): string =>
  v === undefined || v === "" || (Array.isArray(v) && v.length === 0) ? t("web.legacy.forms.none") : typeof v === "boolean" ? (v ? t("web.legacy.forms.on") : t("web.legacy.forms.off")) : Array.isArray(v) ? v.join(", ") : String(v);

export const impactText = (i: ResolvedField["impact"]): string =>
  i === "live" ? t("web.legacy.forms.applies_at_once") : i === "reconnect" ? t("web.legacy.forms.reconnects_the_connection") : t("web.legacy.forms.applies_when_the_gateway_next_starts");

/** What is wrong with a number the host would refuse, or nothing. */
function numberProblem(f: ResolvedField, v: FieldValue | undefined): string | undefined {
  if (f.kind !== "number" || typeof v !== "number") return undefined;
  const from = f.min ?? -NUMBER_LIMIT;
  const to = f.max ?? NUMBER_LIMIT;
  if (v >= from && v <= to && (f.integer !== true || Number.isInteger(v))) return undefined;
  return f.integer === true ? t("web.forms.fields.whole_number_range", { from, to }) : t("web.forms.fields.number_range", { from, to });
}

export class FormsStore {
  private readonly drafts = new Map<string, Draft>();
  private readonly listeners = new Set<() => void>();
  private readonly persistListeners = new Set<() => void>();
  private ticks = 0;

  // -- subscription (React reads `version` through useSyncExternalStore) --
  subscribe = (l: () => void): (() => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  version = (): number => this.ticks;
  /** Called when the drafts changed: the page may store them. */
  onPersist(l: () => void): () => void { this.persistListeners.add(l); return () => { this.persistListeners.delete(l); }; }
  private emit(persist = true): void {
    this.ticks++;
    for (const l of [...this.listeners]) l();
    if (persist) for (const l of [...this.persistListeners]) l();
  }

  draftOf(formId: string): Draft {
    let d = this.drafts.get(formId);
    if (!d) { d = { server: undefined, base: {}, values: {}, raw: {}, bad: new Set(), conflicts: new Set(), errors: {}, formError: undefined, status: undefined, pending: false, jump: 0 }; this.drafts.set(formId, d); }
    return d;
  }

  /**
   * Takes the host's current description of a form into the draft: clean fields follow it, dirty fields stay and may become
   * conflicts. Idempotent for an unchanged revision and silent (it is called while a form is drawn).
   */
  ingest(form: ResolvedForm): Draft {
    const d = this.draftOf(form.formId);
    if (d.server !== undefined && d.server.revision === form.revision) { d.server = form; return d; }
    d.server = form;
    const ids = new Set(form.fields.map((f) => f.id));
    for (const id of Object.keys(d.values)) if (!ids.has(id)) { delete d.values[id]; delete d.raw[id]; delete d.base[id]; d.bad.delete(id); d.conflicts.delete(id); }
    for (const f of form.fields) {
      const known = d.base[f.id];
      if (!this.dirtyField(form.formId, f)) { d.base[f.id] = f.rev; d.conflicts.delete(f.id); delete d.raw[f.id]; continue; }
      if (known === undefined) d.base[f.id] = f.rev;
      else if (known !== f.rev) {
        if (sameValue(d.values[f.id], f.value)) { delete d.values[f.id]; delete d.raw[f.id]; delete d.errors[f.id]; d.bad.delete(f.id); d.base[f.id] = f.rev; d.conflicts.delete(f.id); }
        else d.conflicts.add(f.id);
      }
    }
    return d;
  }

  dirtyField(formId: string, f: ResolvedField): boolean {
    const d = this.drafts.get(formId);
    if (!d) return false;
    return f.id in d.values || d.bad.has(f.id);
  }

  dirtyIds(form: ResolvedForm): string[] { return form.fields.filter((f) => this.dirtyField(form.formId, f)).map((f) => f.id); }

  /** Whether any form holds edits that are not saved. */
  hasUnsavedEdits(): boolean {
    for (const d of this.drafts.values()) if (d.server && this.dirtyIds(d.server).length > 0) return true;
    return false;
  }

  current(d: Draft, f: ResolvedField): FieldValue | undefined { return d.values[f.id] ?? f.value; }

  visible(form: ResolvedForm, f: ResolvedField): boolean {
    if (!f.showWhen) return true;
    const c = form.fields.find((x) => x.id === f.showWhen?.field);
    if (!c) return true;
    return (this.drafts.get(form.formId)?.values[c.id] ?? c.value) === f.showWhen.equals;
  }

  /**
   * The fields to draw and to save. A search narrows them to its matches, but an edited field stays listed: an edit is never
   * out of sight, so a save sends exactly what is on screen. A match is listed even when the field that turns it on is not.
   */
  shown(form: ResolvedForm): ResolvedField[] {
    const matches = form.matches;
    if (matches === undefined) return form.fields.filter((f) => this.visible(form, f));
    return form.fields.filter((f) => {
      const match = matches.includes(f.id);
      if (!match && !this.dirtyField(form.formId, f)) return false;
      return this.visible(form, f) || (match && f.showWhen !== undefined && !matches.includes(f.showWhen.field));
    });
  }

  /** The edits a save would act on: listed, writable fields that differ (a half-typed one counts, its problem blocks the save). */
  savable(form: ResolvedForm): ResolvedField[] {
    return this.shown(form).filter((f) => f.kind !== "readonly" && f.readonlyReason === undefined && this.dirtyField(form.formId, f));
  }

  /** Whether a save would be refused here: a half-typed value or a number out of range. */
  blocked(form: ResolvedForm): boolean {
    const d = this.drafts.get(form.formId);
    return d !== undefined && this.savable(form).some((f) => d.bad.has(f.id) || numberProblem(f, d.values[f.id]) !== undefined);
  }

  /** What the page keeps in its saved state: the edited values and the revisions they started from. */
  snapshot(): SavedDrafts {
    const out: SavedDrafts = {};
    for (const [id, d] of this.drafts) {
      const ids = Object.keys(d.values);
      if (ids.length === 0) continue;
      out[id] = { values: { ...d.values }, base: Object.fromEntries(ids.flatMap((k) => (d.base[k] !== undefined ? [[k, d.base[k]]] : []))) };
    }
    return out;
  }

  /** Brings drafts back after the page was recreated (a hidden tab, a window reload). Anything of the wrong shape is ignored. */
  restore(saved: unknown): void {
    if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return;
    for (const [formId, entry] of Object.entries(saved).slice(0, 20)) {
      // The Named Tunnel is edited in its own tab now: a draft an older page saved is dropped, never applied.
      if (formId === "connection.named" || formId.length > 80 || typeof entry !== "object" || entry === null) continue;
      const values: unknown = Reflect.get(entry, "values");
      const base: unknown = Reflect.get(entry, "base");
      if (typeof values !== "object" || values === null || typeof base !== "object" || base === null) continue;
      const d = this.draftOf(formId);
      for (const [k, v] of Object.entries(values).slice(0, 60)) {
        const b: unknown = Reflect.get(base, k);
        if (k.length <= 120 && validValue(v) && typeof b === "string" && REV.test(b)) { d.values[k] = v; d.base[k] = b; }
      }
    }
  }

  // -- edits --
  /** A value the person chose. `raw` is the text as typed, kept so a half-typed entry is not rewritten under the caret. */
  setValue(formId: string, f: ResolvedField, v: FieldValue, raw?: string): void {
    const d = this.draftOf(formId);
    if (raw !== undefined) d.raw[f.id] = raw; else delete d.raw[f.id];
    if (sameValue(v, f.value)) delete d.values[f.id]; else d.values[f.id] = v;
    d.bad.delete(f.id);
    const problem = f.id in d.values ? numberProblem(f, v) : undefined;
    if (problem !== undefined) d.errors[f.id] = problem; else delete d.errors[f.id];
    d.status = undefined;
    this.emit();
  }

  /** Text that is not a value yet (a number that does not parse, too many entries): the field is dirty and blocks a save. */
  setBad(formId: string, f: ResolvedField, raw: string, message: string): void {
    const d = this.draftOf(formId);
    d.raw[f.id] = raw;
    delete d.values[f.id];
    d.bad.add(f.id);
    d.errors[f.id] = message;
    d.status = undefined;
    this.emit();
  }

  resetToDefault(formId: string, f: ResolvedField): void {
    if (f.defaultValue === undefined) return;
    this.draftOf(formId).bad.delete(f.id);
    this.setValue(formId, f, f.defaultValue);
  }

  /** Drops the person's change to a field that changed elsewhere and takes the new value. */
  useNewValue(formId: string, f: ResolvedField): void {
    const d = this.draftOf(formId);
    delete d.values[f.id]; delete d.raw[f.id]; d.bad.delete(f.id);
    d.base[f.id] = f.rev;
    d.conflicts.delete(f.id);
    delete d.errors[f.id];
    this.emit();
  }

  /** Keeps the person's change and rebases it on the value the host has now. */
  keepMine(formId: string, f: ResolvedField): void {
    const d = this.draftOf(formId);
    d.base[f.id] = f.rev;
    d.conflicts.delete(f.id);
    this.emit(false);
  }

  cancel(formId: string): boolean {
    const d = this.drafts.get(formId);
    if (!d?.server) return false;
    d.values = {}; d.raw = {}; d.bad.clear(); d.conflicts.clear(); d.errors = {}; d.formError = undefined; d.status = undefined;
    for (const f of d.server.fields) d.base[f.id] = f.rev;
    this.emit();
    return true;
  }

  // -- saving --
  /**
   * The message a save sends: only the visible, editable fields that differ, each with the revision its draft started from.
   * Marks the form as pending when there is something to send. A half-typed value blocks the save with a message.
   */
  prepareSubmit(formId: string, mode: "all" | "nonConflicting"): SubmitOutcome {
    const d = this.drafts.get(formId);
    const form = d?.server;
    if (!d || !form || d.pending || !form.canSave) return { kind: "idle" };
    const edited = this.savable(form);
    for (const f of edited) { const problem = numberProblem(f, d.values[f.id]); if (problem !== undefined) { d.bad.add(f.id); d.errors[f.id] = problem; } }
    if (edited.some((f) => d.bad.has(f.id))) { d.jump++; this.emit(false); return { kind: "blocked" }; }
    const changes: FormSubmit["changes"] = {};
    for (const f of edited) {
      const v = d.values[f.id];
      if (v !== undefined) changes[f.id] = { base: d.base[f.id] ?? f.rev, value: v };
    }
    if (Object.keys(changes).length === 0) return { kind: "idle" };
    d.pending = true; d.errors = {}; d.formError = undefined; d.status = undefined;
    this.emit(false);
    return { kind: "submit", message: { type: "form.submit", formId, schemaVersion: form.schemaVersion, revision: form.revision, mode, changes } };
  }

  /** The message that replaces a stored value the host marked unusable with the default: that field only. */
  prepareRepair(formId: string, fieldId: string): SubmitOutcome {
    const d = this.drafts.get(formId);
    const form = d?.server;
    const f = form?.fields.find((x) => x.id === fieldId);
    if (!d || !form || d.pending || !form.canSave || f?.invalid === undefined || f.defaultValue === undefined) return { kind: "idle" };
    // Only this field is sent, so the marks on the other unsaved fields stay.
    d.pending = true; delete d.errors[f.id]; d.formError = undefined; d.status = undefined;
    d.repairing = f.id;
    this.emit(false);
    return { kind: "submit", message: { type: "form.submit", formId, schemaVersion: form.schemaVersion, revision: form.revision, mode: "all", changes: { [f.id]: { base: f.rev, value: f.defaultValue } } } };
  }

  /** The host's answer to a save. Returns the notice to announce. */
  applyResult(r: FormResult): { level: "info" | "error"; text: string } | undefined {
    const d = this.drafts.get(r.formId);
    if (!d) return undefined;
    d.pending = false;
    const kept = d.repairing === undefined ? {} : d.errors;
    d.repairing = undefined;
    d.errors = { ...kept, ...r.fieldErrors, ...r.failed };
    d.formError = d.errors["form"];
    delete d.errors["form"];
    for (const id of r.applied) {
      delete d.values[id]; delete d.raw[id]; d.bad.delete(id); d.conflicts.delete(id);
    }
    for (const id of r.conflicts) d.conflicts.add(id);
    // A save that worked says nothing: the draft clears and the field shows the stored value. Only a failure is announced.
    d.status = r.ok ? undefined : { ok: false, text: r.message };
    if (Object.keys(d.errors).length > 0) d.jump++;
    this.emit();
    return r.ok ? undefined : { level: "error", text: r.message };
  }

  setFormError(formId: string, text: string | undefined): void {
    this.draftOf(formId).formError = text;
    this.emit(false);
  }
}

/** Splits pasted or typed tag text into trimmed non-empty entries (one per line). */
export const splitEntries = (text: string): string[] => text.split(/\r?\n/).map((s) => s.trim()).filter((s) => s !== "");
