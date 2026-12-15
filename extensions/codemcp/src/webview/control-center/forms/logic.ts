// The form drafts, without any React or DOM: what the person typed, which fields are dirty or in conflict, the message a
// save sends and what is safe to keep in the page's saved state. The host describes a form; this module only answers with
// ids the host listed and values of the kind the host declared. It never names a setting, a secret key, a command or a method.
//
// Draft rules: a field is dirty once it differs from the value the host last showed. A refresh updates clean fields, leaves
// dirty fields alone, and flags a dirty field whose value changed elsewhere as a conflict (never overwritten silently).
// Nothing is saved on typing: Save sends the dirty fields, and success is shown only after the host's answer. A secret the
// person typed lives only in this store's memory (never in the saved page state, never drawn back as text) and is dropped on
// save, cancel, leaving the section and closing the page.
import type { FieldValue, FormResult, FormSubmit, ResolvedField, ResolvedForm } from "../../../ui/forms/types";
import { t } from "../../../lib/i18n";

export interface Draft {
  server: ResolvedForm | undefined;
  /** The revision of each field when its current draft started. */
  base: Record<string, string>;
  values: Record<string, FieldValue>;
  /** What was typed in a text-like control, kept as typed (a half-typed number is not a value yet). */
  raw: Record<string, string>;
  bad: Set<string>;
  removeSecret: Set<string>;
  conflicts: Set<string>;
  errors: Record<string, string>;
  formError: string | undefined;
  status: { ok: boolean; text: string } | undefined;
  pending: boolean;
}

export type SavedDrafts = Record<string, { values: Record<string, FieldValue>; base: Record<string, string> }>;

export type SubmitOutcome =
  | { kind: "idle" }
  | { kind: "blocked" }
  | { kind: "submit"; message: FormSubmit };

const REV = /^[a-f0-9]{16}$/;
const skey = (formId: string, fieldId: string): string => `${formId}\u0000${fieldId}`;

export const sameValue = (a: FieldValue | undefined, b: FieldValue | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);

function validValue(v: unknown): v is FieldValue {
  return typeof v === "string" ? v.length <= 4096 : typeof v === "number" ? Number.isFinite(v) : typeof v === "boolean" ? true : Array.isArray(v) && v.length <= 100 && v.every((x) => typeof x === "string" && x.length <= 4096);
}

export const fieldText = (v: FieldValue | undefined): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : Array.isArray(v) ? v.join("\n") : "");

export const shownValue = (v: FieldValue | undefined): string =>
  v === undefined || v === "" || (Array.isArray(v) && v.length === 0) ? t("web.legacy.forms.none") : typeof v === "boolean" ? (v ? t("web.legacy.forms.on") : t("web.legacy.forms.off")) : Array.isArray(v) ? v.join(", ") : String(v);

export const impactText = (i: ResolvedField["impact"]): string =>
  i === "live" ? t("web.legacy.forms.applies_at_once") : i === "reconnect" ? t("web.legacy.forms.reconnects_the_connection") : t("web.legacy.forms.applies_when_the_gateway_next_starts");

export class FormsStore {
  private readonly drafts = new Map<string, Draft>();
  /** Typed secrets, by form and field. Memory only. */
  private readonly secretText = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private readonly persistListeners = new Set<() => void>();
  private ticks = 0;

  // -- subscription (React reads `version` through useSyncExternalStore) --
  subscribe = (l: () => void): (() => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  version = (): number => this.ticks;
  /** Called when the non-secret drafts changed: the page may store them. */
  onPersist(l: () => void): () => void { this.persistListeners.add(l); return () => { this.persistListeners.delete(l); }; }
  private emit(persist = true): void {
    this.ticks++;
    for (const l of [...this.listeners]) l();
    if (persist) for (const l of [...this.persistListeners]) l();
  }

  draftOf(formId: string): Draft {
    let d = this.drafts.get(formId);
    if (!d) { d = { server: undefined, base: {}, values: {}, raw: {}, bad: new Set(), removeSecret: new Set(), conflicts: new Set(), errors: {}, formError: undefined, status: undefined, pending: false }; this.drafts.set(formId, d); }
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
        if (f.kind !== "secret" && sameValue(d.values[f.id], f.value)) { delete d.values[f.id]; delete d.raw[f.id]; d.bad.delete(f.id); d.base[f.id] = f.rev; d.conflicts.delete(f.id); }
        else d.conflicts.add(f.id);
      }
    }
    return d;
  }

  dirtyField(formId: string, f: ResolvedField): boolean {
    const d = this.drafts.get(formId);
    if (!d) return false;
    if (f.kind === "secret") return this.secretText.has(skey(formId, f.id)) || d.removeSecret.has(f.id);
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

  secretOf(formId: string, fieldId: string): string { return this.secretText.get(skey(formId, fieldId)) ?? ""; }

  /** Drops every typed secret (leaving a section, closing the page). */
  purgeSecrets(): void {
    const had = this.secretText.size > 0 || [...this.drafts.values()].some((d) => d.removeSecret.size > 0);
    this.secretText.clear();
    for (const d of this.drafts.values()) d.removeSecret.clear();
    if (had) this.emit(false);
  }

  /** The part of the drafts that is safe to keep in the page's saved state: non-secret values and the revisions they started from. */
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
      if (formId.length > 80 || typeof entry !== "object" || entry === null) continue;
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
    delete d.errors[f.id];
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

  setSecret(formId: string, f: ResolvedField, text: string): void {
    const d = this.draftOf(formId);
    if (text === "") this.secretText.delete(skey(formId, f.id)); else { this.secretText.set(skey(formId, f.id), text); d.removeSecret.delete(f.id); }
    delete d.errors[f.id];
    d.status = undefined;
    this.emit(false);
  }

  toggleRemoveSecret(formId: string, f: ResolvedField): void {
    const d = this.draftOf(formId);
    if (d.removeSecret.has(f.id)) d.removeSecret.delete(f.id);
    else { d.removeSecret.add(f.id); this.secretText.delete(skey(formId, f.id)); }
    d.status = undefined;
    this.emit(false);
  }

  resetToDefault(formId: string, f: ResolvedField): void {
    if (f.defaultValue === undefined) return;
    this.draftOf(formId).bad.delete(f.id);
    this.setValue(formId, f, f.defaultValue);
  }

  /** Drops the person's change to a field that changed elsewhere and takes the new value. */
  useNewValue(formId: string, f: ResolvedField): void {
    const d = this.draftOf(formId);
    delete d.values[f.id]; delete d.raw[f.id]; d.bad.delete(f.id); d.removeSecret.delete(f.id);
    this.secretText.delete(skey(formId, f.id));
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
    d.values = {}; d.raw = {}; d.bad.clear(); d.removeSecret.clear(); d.conflicts.clear(); d.errors = {}; d.formError = undefined; d.status = undefined;
    for (const f of d.server.fields) { d.base[f.id] = f.rev; this.secretText.delete(skey(formId, f.id)); }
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
    const shown = form.fields.filter((f) => this.visible(form, f));
    if (shown.some((f) => d.bad.has(f.id))) { d.formError = t("web.legacy.forms.fix_the_marked_fields_first"); this.emit(false); return { kind: "blocked" }; }
    const changes: FormSubmit["changes"] = {};
    const secrets: FormSubmit["secrets"] = {};
    for (const f of shown) {
      if (f.readonlyReason !== undefined) continue;
      const base = d.base[f.id] ?? f.rev;
      if (f.kind === "secret") {
        const typed = this.secretText.get(skey(formId, f.id));
        if (typed !== undefined && typed !== "") secrets[f.id] = { op: "replace", value: typed, base };
        else if (d.removeSecret.has(f.id)) secrets[f.id] = { op: "delete", base };
      } else if (f.kind !== "readonly") {
        const v = d.values[f.id];
        if (v !== undefined) changes[f.id] = { base, value: v };
      }
    }
    if (Object.keys(changes).length + Object.keys(secrets).length === 0) return { kind: "idle" };
    d.pending = true; d.errors = {}; d.formError = undefined; d.status = undefined;
    this.emit(false);
    return { kind: "submit", message: { type: "form.submit", formId, schemaVersion: form.schemaVersion, revision: form.revision, mode, changes, secrets } };
  }

  /** The host's answer to a save. Returns the notice to announce. */
  applyResult(r: FormResult): { level: "info" | "error"; text: string } | undefined {
    const d = this.drafts.get(r.formId);
    if (!d) return undefined;
    d.pending = false;
    d.errors = { ...r.fieldErrors, ...r.failed };
    d.formError = d.errors["form"];
    delete d.errors["form"];
    for (const id of r.applied) {
      delete d.values[id]; delete d.raw[id]; d.bad.delete(id); d.conflicts.delete(id); d.removeSecret.delete(id);
      this.secretText.delete(skey(r.formId, id));
    }
    for (const id of r.conflicts) d.conflicts.add(id);
    // A save that worked says nothing: the draft clears and the field shows the stored value. Only a failure is announced.
    d.status = r.ok ? undefined : { ok: false, text: r.message };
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
