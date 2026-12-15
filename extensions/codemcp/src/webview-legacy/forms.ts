// Editable forms in the Control Center page. The host describes a form; this module draws it from text nodes, keeps what the
// person typed (the draft) steady across the host's refreshes, and sends a save as one typed message that names only field ids
// the host listed. It never names a setting, a secret key, a command or a method.
//
// Draft rules: a field is dirty once it differs from the value the host last showed. A refresh updates clean fields, leaves dirty
// fields alone, and flags a dirty field whose value changed elsewhere as a conflict (never overwritten silently). Nothing is
// saved on typing: Save sends the dirty fields, and success is shown only after the host's answer. A secret the person typed
// lives only in this page's memory (never in the saved page state, never drawn back as text) and is dropped on save, cancel,
// leaving the section and closing the page.
import { h, icon } from "./dom.js";
import { choiceControl } from "./choice-control.js";
import { t } from "./i18n.js";
import type { FieldValue, FormResult, FormSubmit, ResolvedField, ResolvedForm } from "../ui/forms/types.js";

export interface FormsEnv {
  send(m: FormSubmit | { type: "form.cancel"; formId: string }): void;
  /** Draws the whole page again from the last host state (the drafts here are re-applied). */
  redraw(): void;
  announce(level: "info" | "error", text: string): void;
  /** The drafts changed: the page may store their non-secret part. */
  changed(): void;
}

interface Draft {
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

let env: FormsEnv | undefined;
const drafts = new Map<string, Draft>();
/** Typed secrets, by form and field. Memory only. */
const secretText = new Map<string, string>();
const skey = (formId: string, fieldId: string): string => `${formId}\u0000${fieldId}`;

export function configureForms(e: FormsEnv): void { env = e; }

const eq = (a: FieldValue | undefined, b: FieldValue | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);

function draftOf(formId: string): Draft {
  let d = drafts.get(formId);
  if (!d) { d = { server: undefined, base: {}, values: {}, raw: {}, bad: new Set(), removeSecret: new Set(), conflicts: new Set(), errors: {}, formError: undefined, status: undefined, pending: false }; drafts.set(formId, d); }
  return d;
}

/** Takes the host's current description of a form into the draft: clean fields follow it, dirty fields stay and may become conflicts. */
export function ingestForm(form: ResolvedForm): void {
  const d = draftOf(form.formId);
  d.server = form;
  const ids = new Set(form.fields.map((f) => f.id));
  for (const id of Object.keys(d.values)) if (!ids.has(id)) { delete d.values[id]; delete d.raw[id]; delete d.base[id]; d.bad.delete(id); d.conflicts.delete(id); }
  for (const f of form.fields) {
    const known = d.base[f.id];
    const dirty = dirtyField(d, form.formId, f);
    if (!dirty) { d.base[f.id] = f.rev; d.conflicts.delete(f.id); continue; }
    if (known === undefined) d.base[f.id] = f.rev;
    else if (known !== f.rev) {
      if (f.kind !== "secret" && eq(d.values[f.id], f.value)) { delete d.values[f.id]; delete d.raw[f.id]; d.bad.delete(f.id); d.base[f.id] = f.rev; d.conflicts.delete(f.id); }
      else d.conflicts.add(f.id);
    }
  }
}

function dirtyField(d: Draft, formId: string, f: ResolvedField): boolean {
  if (f.kind === "secret") return secretText.has(skey(formId, f.id)) || d.removeSecret.has(f.id);
  return f.id in d.values || d.bad.has(f.id);
}

const dirtyIds = (d: Draft, form: ResolvedForm): string[] => form.fields.filter((f) => dirtyField(d, form.formId, f)).map((f) => f.id);

/** Drops every typed secret (leaving a section, closing the page). */
export function purgeSecrets(): void {
  secretText.clear();
  for (const d of drafts.values()) d.removeSecret.clear();
}

/** The part of the drafts that is safe to keep in the page's saved state: non-secret values and the revisions they started from. */
export function snapshotDrafts(): Record<string, { values: Record<string, FieldValue>; base: Record<string, string> }> {
  const out: Record<string, { values: Record<string, FieldValue>; base: Record<string, string> }> = {};
  for (const [id, d] of drafts) {
    const ids = Object.keys(d.values);
    if (ids.length === 0) continue;
    out[id] = { values: d.values, base: Object.fromEntries(ids.flatMap((k) => (d.base[k] !== undefined ? [[k, d.base[k]]] : []))) };
  }
  return out;
}

const REV = /^[a-f0-9]{16}$/;
function validValue(v: unknown): v is FieldValue {
  return typeof v === "string" ? v.length <= 4096 : typeof v === "number" ? Number.isFinite(v) : typeof v === "boolean" ? true : Array.isArray(v) && v.length <= 100 && v.every((x) => typeof x === "string" && x.length <= 4096);
}

/** Brings drafts back after the page was recreated (a hidden tab, a window reload). Anything of the wrong shape is ignored. */
export function restoreDrafts(saved: unknown): void {
  if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return;
  for (const [formId, entry] of Object.entries(saved).slice(0, 20)) {
    if (formId.length > 80 || typeof entry !== "object" || entry === null) continue;
    const values: unknown = Reflect.get(entry, "values");
    const base: unknown = Reflect.get(entry, "base");
    if (typeof values !== "object" || values === null || typeof base !== "object" || base === null) continue;
    const d = draftOf(formId);
    for (const [k, v] of Object.entries(values).slice(0, 60)) {
      const b: unknown = Reflect.get(base, k);
      if (k.length <= 120 && validValue(v) && typeof b === "string" && REV.test(b)) { d.values[k] = v; d.base[k] = b; }
    }
  }
}

/** The host's answer to a save. */
export function applyResult(r: FormResult): void {
  const d = drafts.get(r.formId);
  if (!d) return;
  d.pending = false;
  d.errors = { ...r.fieldErrors, ...r.failed };
  d.formError = d.errors["form"];
  delete d.errors["form"];
  for (const id of r.applied) {
    delete d.values[id]; delete d.raw[id]; d.bad.delete(id); d.conflicts.delete(id); d.removeSecret.delete(id);
    secretText.delete(skey(r.formId, id));
  }
  for (const id of r.conflicts) d.conflicts.add(id);
  d.status = { ok: r.ok, text: r.message };
  env?.announce(r.ok ? "info" : "error", r.message);
  env?.changed();
  env?.redraw();
}

function visible(d: Draft, form: ResolvedForm, f: ResolvedField): boolean {
  if (!f.showWhen) return true;
  const c = form.fields.find((x) => x.id === f.showWhen?.field);
  if (!c) return true;
  return (d.values[c.id] ?? c.value) === f.showWhen.equals;
}

function save(formId: string, mode: "all" | "nonConflicting"): void {
  const d = drafts.get(formId);
  const form = d?.server;
  if (!d || !form || d.pending || !form.canSave) return;
  const shown = form.fields.filter((f) => visible(d, form, f));
  if (shown.some((f) => d.bad.has(f.id))) { d.formError = t("web.legacy.forms.fix_the_marked_fields_first"); env?.redraw(); return; }
  const changes: FormSubmit["changes"] = {};
  const secrets: FormSubmit["secrets"] = {};
  for (const f of shown) {
    if (f.readonlyReason !== undefined) continue;
    const base = d.base[f.id] ?? f.rev;
    if (f.kind === "secret") {
      const typed = secretText.get(skey(formId, f.id));
      if (typed !== undefined && typed !== "") secrets[f.id] = { op: "replace", value: typed, base };
      else if (d.removeSecret.has(f.id)) secrets[f.id] = { op: "delete", base };
    } else if (f.kind !== "readonly") {
      const v = d.values[f.id];
      if (v !== undefined) changes[f.id] = { base, value: v };
    }
  }
  if (Object.keys(changes).length + Object.keys(secrets).length === 0) return;
  d.pending = true; d.errors = {}; d.formError = undefined; d.status = undefined;
  env?.send({ type: "form.submit", formId, schemaVersion: form.schemaVersion, revision: form.revision, mode, changes, secrets });
  env?.redraw();
}

function cancel(formId: string): void {
  const d = drafts.get(formId);
  if (!d?.server) return;
  d.values = {}; d.raw = {}; d.bad.clear(); d.removeSecret.clear(); d.conflicts.clear(); d.errors = {}; d.formError = undefined; d.status = undefined;
  for (const f of d.server.fields) { d.base[f.id] = f.rev; secretText.delete(skey(formId, f.id)); }
  env?.changed();
  env?.send({ type: "form.cancel", formId });
  env?.redraw();
}

function setValue(formId: string, f: ResolvedField, v: FieldValue, raw?: string): void {
  const d = draftOf(formId);
  if (raw !== undefined) d.raw[f.id] = raw;
  if (eq(v, f.value)) { delete d.values[f.id]; delete d.raw[f.id]; } else d.values[f.id] = v;
  d.bad.delete(f.id);
  delete d.errors[f.id];
  d.status = undefined;
  env?.changed();
}

const text = (v: FieldValue | undefined): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : Array.isArray(v) ? v.join("\n") : "");
const shownValue = (v: FieldValue | undefined): string => (v === undefined || v === "" || (Array.isArray(v) && v.length === 0) ? t("web.legacy.forms.none") : typeof v === "boolean" ? (v ? t("web.legacy.forms.on") : t("web.legacy.forms.off")) : Array.isArray(v) ? v.join(", ") : String(v));
const impactText = (i: ResolvedField["impact"]): string => (i === "live" ? t("web.legacy.forms.applies_at_once") : i === "reconnect" ? t("web.legacy.forms.reconnects_the_connection") : t("web.legacy.forms.applies_when_the_gateway_next_starts"));

function describedBy(ids: (string | undefined)[]): string | undefined {
  const kept = ids.filter((x): x is string => x !== undefined);
  return kept.length > 0 ? kept.join(" ") : undefined;
}

function control(form: ResolvedForm, d: Draft, f: ResolvedField, id: string, desc: string | undefined, onSave: () => void): HTMLElement {
  const formId = form.formId;
  const disabled = f.readonlyReason !== undefined || d.pending;
  const key = `field:${formId}:${f.id}`;
  const common = { id, "data-key": key, "aria-describedby": desc, ...(disabled ? { disabled: "" } : {}), ...(d.errors[f.id] !== undefined ? { "aria-invalid": "true" } : {}) };
  const current = d.values[f.id] ?? f.value;
  switch (f.kind) {
    case "boolean": {
      const el = h("input", { ...common, type: "checkbox", role: "switch" });
      el.checked = current === true;
      el.addEventListener("change", () => { setValue(formId, f, el.checked); env?.redraw(); });
      return el;
    }
    case "select": {
      if ((f.options?.length ?? 0) >= 2 && (f.options?.length ?? 0) <= 3) {
        return choiceControl(formId, f, id, typeof current === "string" ? current : "", disabled, desc, (value) => { setValue(formId, f, value); env?.redraw(); });
      }
      const el = h("select", common, ...(f.options ?? []).map((o) => h("option", { value: o.value }, o.label)));
      el.value = typeof current === "string" ? current : "";
      el.addEventListener("change", () => { setValue(formId, f, el.value); env?.redraw(); });
      return el;
    }
    case "multiselect": {
      const set = new Set(Array.isArray(current) ? current : []);
      const box = h("div", { class: "checks", role: "group", "aria-labelledby": `${id}-label`, "aria-describedby": desc });
      for (const o of f.options ?? []) {
        const cid = `${id}-${o.value}`;
        const el = h("input", { type: "checkbox", id: cid, "data-key": `${key}:${o.value}`, ...(disabled ? { disabled: "" } : {}) });
        el.checked = set.has(o.value);
        el.addEventListener("change", () => {
          const next = new Set(set);
          if (el.checked) next.add(o.value); else next.delete(o.value);
          setValue(formId, f, (f.options ?? []).map((x) => x.value).filter((v) => next.has(v)));
          env?.redraw();
        });
        box.append(h("span", { class: "check" }, el, h("label", { for: cid }, o.label)));
      }
      return box;
    }
    case "number": {
      const el = h("input", { ...common, type: "number", inputmode: "numeric", ...(f.min !== undefined ? { min: String(f.min) } : {}), ...(f.max !== undefined ? { max: String(f.max) } : {}), step: f.integer === true ? "1" : "any" });
      el.value = d.raw[f.id] ?? text(current);
      el.addEventListener("input", () => {
        const was = dirtyField(d, formId, f);
        const n = el.valueAsNumber;
        if (el.value.trim() === "" || !Number.isFinite(n)) { d.raw[f.id] = el.value; delete d.values[f.id]; d.bad.add(f.id); d.errors[f.id] = t("web.legacy.forms.enter_a_number"); env?.changed(); }
        else setValue(formId, f, n, el.value);
        if (dirtyField(d, formId, f) !== was) env?.redraw();
      });
      el.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); onSave(); } });
      return el;
    }
    case "tags": case "textarea": {
      const el = h("textarea", { ...common, rows: f.kind === "tags" ? "3" : "4", spellcheck: "false", ...(f.maxLength !== undefined && f.kind === "textarea" ? { maxlength: String(f.maxLength) } : {}) });
      el.value = d.raw[f.id] ?? text(current);
      el.addEventListener("input", () => {
        const was = dirtyField(d, formId, f);
        const items = el.value.split(/\r?\n/).map((s) => s.trim()).filter((s) => s !== "");
        if (f.kind === "textarea") setValue(formId, f, el.value, el.value);
        else if (items.length > (f.maxItems ?? 100)) { d.raw[f.id] = el.value; d.bad.add(f.id); d.errors[f.id] = t("web.legacy.forms.at_most_entries", { limit: f.maxItems ?? 100 }); env?.changed(); }
        else setValue(formId, f, items, el.value);
        if (dirtyField(d, formId, f) !== was) env?.redraw();
      });
      return el;
    }
    case "secret": {
      const el = h("input", { ...common, type: "password", autocomplete: "new-password", spellcheck: "false", placeholder: f.secret?.configured === true ? t("web.legacy.forms.enter_a_new_value_to_replace") : t("web.legacy.forms.enter_the_value_to_store"), ...(f.maxLength !== undefined ? { maxlength: String(f.maxLength) } : {}) });
      el.value = secretText.get(skey(formId, f.id)) ?? "";
      el.addEventListener("input", () => {
        const was = dirtyField(d, formId, f);
        if (el.value === "") secretText.delete(skey(formId, f.id)); else { secretText.set(skey(formId, f.id), el.value); d.removeSecret.delete(f.id); }
        delete d.errors[f.id]; d.status = undefined;
        if (dirtyField(d, formId, f) !== was) env?.redraw();
      });
      el.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); onSave(); } });
      return el;
    }
    case "readonly": return h("span", { class: "readonly-value", id }, text(f.value) === "" ? t("web.legacy.forms.not_set") : text(f.value));
    case "text": case "url": {
      const el = h("input", { ...common, type: f.kind === "url" ? "url" : "text", autocomplete: "off", spellcheck: "false", ...(f.placeholder !== undefined ? { placeholder: f.placeholder } : {}), ...(f.maxLength !== undefined ? { maxlength: String(f.maxLength) } : {}) });
      el.value = d.raw[f.id] ?? text(current);
      el.addEventListener("input", () => {
        const was = dirtyField(d, formId, f);
        setValue(formId, f, el.value, el.value);
        if (dirtyField(d, formId, f) !== was) env?.redraw();
      });
      el.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); onSave(); } });
      return el;
    }
  }
}

function fieldNode(form: ResolvedForm, d: Draft, f: ResolvedField): HTMLElement {
  const formId = form.formId;
  const id = `ff-${formId}-${f.id}`.replace(/[^A-Za-z0-9_-]/g, "-");
  const err = d.errors[f.id];
  const helpId = f.help !== undefined ? `${id}-help` : undefined;
  const metaId = `${id}-meta`;
  const errId = err !== undefined ? `${id}-err` : undefined;
  const desc = describedBy([helpId, metaId, errId]);
  const onSave = (): void => save(formId, "all");
  const dirty = dirtyField(d, formId, f);
  const row = h("div", { class: `field${f.kind === "boolean" ? " field-switch" : ""}${f.showWhen ? " dependent" : ""}${dirty ? " dirty" : ""}${err !== undefined ? " invalid" : ""}`, "data-field": f.id });

  const fieldControl = h("div", { class: "field-control-row" });
  if (f.kind === "boolean") {
    const copy = h("div", { class: "switch-copy" }, h("label", { for: id }, f.label), f.help ? h("p", { class: "field-help", id: helpId }, f.help) : undefined);
    fieldControl.append(h("div", { class: "field-control-main" }, h("div", { class: "switch" }, copy, control(form, d, f, id, desc, onSave))));
  } else if (f.kind === "multiselect") {
    row.append(h("div", { class: "field-label", id: `${id}-label` }, f.label));
    fieldControl.append(h("div", { class: "field-control-main" }, control(form, d, f, id, desc, onSave)));
  } else {
    row.append(h("label", { for: f.kind === "readonly" || (f.kind === "select" && (f.options?.length ?? 0) >= 2 && (f.options?.length ?? 0) <= 3) ? undefined : id, id: `${id}-label` }, f.label, dirty ? h("span", { class: "dirty-mark" }, ` ${t("web.legacy.forms.edited")}`) : undefined));
    fieldControl.append(h("div", { class: "field-control-main" }, control(form, d, f, id, desc, onSave)));
  }
  row.append(fieldControl);
  if (f.kind === "secret") {
    const configured = f.secret?.configured === true;
    const pendingRemove = d.removeSecret.has(f.id);
    const line = h("div", { class: "secret-line" }, h("span", { class: `badge ${configured ? "ok" : "neutral"}` }, icon(configured ? "pass" : "circle-outline"), h("span", {}, configured ? t("web.legacy.forms.stored") : t("web.legacy.forms.not_stored"))));
    if (pendingRemove) line.append(h("span", { class: "text small" }, t("web.legacy.forms.it_will_be_removed_when_you")));
    if (configured && !d.pending) {
      const b = h("button", { type: "button", class: "btn danger", "data-key": `secret-remove:${formId}:${f.id}` }, icon(pendingRemove ? "discard" : "trash"), h("span", {}, pendingRemove ? t("web.legacy.forms.keep_the_stored_value") : t("web.legacy.forms.remove")));
      b.addEventListener("click", () => { if (pendingRemove) d.removeSecret.delete(f.id); else { d.removeSecret.add(f.id); secretText.delete(skey(formId, f.id)); } d.status = undefined; env?.changed(); env?.redraw(); });
      fieldControl.append(b);
    }
    row.append(line);
  }
  if (f.help !== undefined && f.kind !== "boolean") row.append(h("p", { class: "field-help", id: helpId }, f.help));
  const meta: string[] = [];
  if (f.kind !== "readonly" && f.kind !== "secret" && f.defaultValue !== undefined) meta.push(t("web.legacy.forms.default_default", { default: shownValue(f.defaultValue) }));
  if (f.origin !== undefined && f.kind !== "secret") meta.push(t("web.legacy.forms.set_in_origin", { origin: f.origin }));
  if (f.kind !== "readonly") meta.push(impactText(f.impact));
  row.append(h("p", { class: "field-meta", id: metaId }, meta.join(" · ")));
  if (f.invalid !== undefined) row.append(h("p", { class: "field-error", role: "alert" }, f.invalid));
  if (f.readonlyReason !== undefined) row.append(h("p", { class: "field-note" }, f.readonlyReason));
  if (err !== undefined) row.append(h("p", { class: "field-error", id: errId, role: "alert" }, icon("error"), h("span", {}, err)));
  if (d.conflicts.has(f.id)) {
    const secret = f.kind === "secret";
    const box = h("div", { class: "conflict", role: "group", "aria-label": t("web.legacy.forms.changed_elsewhere", { label: f.label }) },
      h("p", { class: "field-error" }, icon("warning"), h("span", {}, secret ? t("web.legacy.forms.the_stored_value_changed_elsewhere_since") : t("web.legacy.forms.this_changed_elsewhere_now", { now: shownValue(f.value) }))));
    const useNew = h("button", { type: "button", class: "btn", "data-key": `conflict-new:${formId}:${f.id}` }, secret ? t("web.legacy.forms.discard_my_change") : t("web.legacy.forms.use_the_new_value"));
    useNew.addEventListener("click", () => { delete d.values[f.id]; delete d.raw[f.id]; d.bad.delete(f.id); d.removeSecret.delete(f.id); secretText.delete(skey(formId, f.id)); d.base[f.id] = f.rev; d.conflicts.delete(f.id); env?.changed(); env?.redraw(); });
    const keep = h("button", { type: "button", class: "btn", "data-key": `conflict-keep:${formId}:${f.id}` }, t("web.legacy.forms.keep_mine"));
    keep.addEventListener("click", () => { d.base[f.id] = f.rev; d.conflicts.delete(f.id); env?.redraw(); });
    box.append(h("div", { class: "actions" }, useNew, keep));
    row.append(box);
  } else if (f.kind !== "readonly" && f.kind !== "secret" && f.readonlyReason === undefined && f.defaultValue !== undefined && !eq(d.values[f.id] ?? f.value, f.defaultValue) && !d.pending) {
    const reset = h("button", { type: "button", class: "btn field-reset", "data-key": `reset:${formId}:${f.id}` }, icon("discard"), h("span", {}, t("web.legacy.forms.reset_to_default")));
    reset.addEventListener("click", () => { delete d.raw[f.id]; d.bad.delete(f.id); const dv = f.defaultValue as FieldValue; setValue(formId, f, dv); env?.redraw(); });
    fieldControl.append(reset);
  }
  return row;
}

function formFields(form: ResolvedForm, d: Draft): HTMLElement {
  const root = h("div", { class: "form-fields" });
  const parents = new Map<string, HTMLElement>();
  for (const f of form.fields) {
    if (!visible(d, form, f)) continue;
    const parent = f.showWhen ? parents.get(f.showWhen.field) : undefined;
    if (parent) parent.append(fieldNode(form, d, f));
    else {
      const group = h("div", { class: "field-cluster" }, fieldNode(form, d, f));
      root.append(group);
      parents.set(f.id, group);
    }
  }
  return root;
}
/** One form: its fields, then Save and Cancel (always reachable, never inside a scroller of their own). */
export function renderForm(form: ResolvedForm): HTMLElement {
  const d = draftOf(form.formId);
  if (d.server?.revision !== form.revision || d.server === undefined) ingestForm(form);
  const fid = `form-${form.formId}`.replace(/[^A-Za-z0-9_-]/g, "-");
  const root = h("section", { class: `form ${form.formId.startsWith("settings.") ? "settings-form" : "configuration-form"}`, role: "group", "aria-labelledby": `${fid}-title`, "data-form": form.formId });
  root.append(h("h3", { id: `${fid}-title` }, form.title));
  if (form.description !== undefined) root.append(h("p", { class: "text small" }, form.description));
  if (form.blockedReason !== undefined) root.append(h("p", { class: "banner warn inline" }, icon("warning"), h("span", {}, form.blockedReason)));
  root.append(formFields(form, d));
  const dirty = dirtyIds(d, form).length > 0;
  const editable = form.fields.some((f) => f.kind !== "readonly" && f.readonlyReason === undefined);
  if (editable) {
    if (d.formError !== undefined) root.append(h("p", { class: "field-error", role: "alert" }, icon("error"), h("span", {}, d.formError)));
    const canSave = form.canSave && dirty && !d.pending;
    const saveBtn = h("button", { type: "button", class: "btn primary", "data-key": `save:${form.formId}`, "aria-disabled": canSave ? undefined : "true", title: !dirty && !d.pending ? t("web.legacy.forms.no_unsaved_changes") : undefined }, icon(d.pending ? "sync" : "save"), h("span", {}, d.pending ? t("web.legacy.forms.saving") : t("web.legacy.forms.save_changes")));
    saveBtn.addEventListener("click", () => { if (canSave) save(form.formId, "all"); });
    const cancelBtn = h("button", { type: "button", class: "btn", "data-key": `cancel:${form.formId}`, "aria-disabled": dirty && !d.pending ? undefined : "true" }, h("span", {}, t("web.legacy.forms.cancel")));
    cancelBtn.addEventListener("click", () => { if (dirty && !d.pending) cancel(form.formId); });
    const actions = h("div", { class: "actions form-actions" }, saveBtn, cancelBtn);
    if (d.conflicts.size > 0 && canSave) {
      const some = h("button", { type: "button", class: "btn", "data-key": `save-some:${form.formId}` }, h("span", {}, t("web.legacy.forms.save_only_the_fields_that_did")));
      some.addEventListener("click", () => save(form.formId, "nonConflicting"));
      actions.append(some);
    }
    if (d.status !== undefined) root.append(h("p", { class: `form-status ${d.status.ok ? "ok" : "error"}`, role: "status" }, icon(d.status.ok ? "pass" : "error"), h("span", {}, d.status.text)));
    root.append(actions);
  }
  return root;
}

/** Whether any form holds edits that are not saved (a warning before the page is left would use this). */
export function hasUnsavedEdits(): boolean {
  for (const [id, d] of drafts) if (d.server && dirtyIds(d, d.server).length > 0 && id !== "") return true;
  return false;
}
