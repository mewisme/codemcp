// Strict decoding of what the page may send about forms. Only shape and hard bounds are checked here (a hostile page gets no
// error text, the message is dropped); whether a value is acceptable (a hostname, a port) is decided by the host at save time
// with a message the person can read. Field ids must be listed by the form in the registry, with the declared kind.
import { FORM_BY_ID, fieldsOf, type FieldDef } from "./registry.js";
import type { FieldValue, FormCancel, FormChange, FormPick, FormSubmit, SecretChange } from "./types.js";

/** The most the page may send for one form message, serialised. */
export const MAX_FORM_BYTES = 64 * 1024;
const REV = /^[a-f0-9]{16}$/;
const only = (o: object, keys: string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** The value, if it has the shape the field kind declares and respects its bounds. */
export function shapedValue(f: FieldDef, v: unknown): FieldValue | undefined {
  const max = f.maxLength ?? 2000;
  switch (f.kind) {
    case "text": case "url": case "textarea": return typeof v === "string" && v.length <= max ? v : undefined;
    case "select": return typeof v === "string" && (f.options ?? []).some((o) => o.value === v) ? v : undefined;
    case "number": return typeof v === "number" && Number.isFinite(v) && v >= -1e9 && v <= 1e9 ? v : undefined;
    case "boolean": return typeof v === "boolean" ? v : undefined;
    case "tags": return Array.isArray(v) && v.length <= (f.maxItems ?? 100) && v.every((x) => typeof x === "string" && x.length <= max) ? (v as string[]) : undefined;
    case "multiselect": return Array.isArray(v) && v.length <= (f.options?.length ?? 0) && new Set(v).size === v.length && v.every((x) => typeof x === "string" && (f.options ?? []).some((o) => o.value === x)) ? (v as string[]) : undefined;
    case "secret": case "readonly": return undefined;
  }
}

export function decodeFormSubmit(raw: object): FormSubmit | undefined {
  try { if (JSON.stringify(raw).length > MAX_FORM_BYTES) return undefined; } catch { return undefined; }
  if (!only(raw, ["type", "formId", "schemaVersion", "revision", "mode", "changes", "secrets"])) return undefined;
  const formId: unknown = Reflect.get(raw, "formId");
  const form = typeof formId === "string" ? FORM_BY_ID.get(formId) : undefined;
  if (!form) return undefined;
  const schemaVersion: unknown = Reflect.get(raw, "schemaVersion");
  const revision: unknown = Reflect.get(raw, "revision");
  const mode: unknown = Reflect.get(raw, "mode");
  const changes: unknown = Reflect.get(raw, "changes");
  const secrets: unknown = Reflect.get(raw, "secrets");
  if (typeof schemaVersion !== "number" || !Number.isInteger(schemaVersion) || typeof revision !== "string" || revision.length === 0 || revision.length > 64) return undefined;
  if (mode !== "all" && mode !== "nonConflicting") return undefined;
  if (!isPlainObject(changes) || !isPlainObject(secrets)) return undefined;
  const fields = fieldsOf(form);
  const outChanges: Record<string, FormChange> = {};
  for (const [id, c] of Object.entries(changes)) {
    const f = fields.find((x) => x.id === id);
    if (!f || f.legacy !== undefined || f.kind === "secret" || f.kind === "readonly" || !isPlainObject(c) || !only(c, ["base", "value"])) return undefined;
    const base: unknown = c["base"];
    const value = shapedValue(f, c["value"]);
    if (typeof base !== "string" || !REV.test(base) || value === undefined) return undefined;
    outChanges[id] = { base, value };
  }
  const outSecrets: FormSubmit["secrets"] = {};
  for (const [id, c] of Object.entries(secrets)) {
    const f = fields.find((x) => x.id === id);
    if (!f || f.kind !== "secret" || !isPlainObject(c) || !only(c, ["op", "value", "base"])) return undefined;
    const base: unknown = c["base"];
    if (typeof base !== "string" || !REV.test(base)) return undefined;
    const op: unknown = c["op"];
    let change: SecretChange | undefined;
    if (op === "delete" && c["value"] === undefined) change = { op };
    else if (op === "replace" && typeof c["value"] === "string" && c["value"].length > 0 && c["value"].length <= (f.maxLength ?? 4096)) change = { op, value: c["value"] };
    if (!change) return undefined;
    outSecrets[id] = { ...change, base };
  }
  if (Object.keys(outChanges).length + Object.keys(outSecrets).length === 0) return undefined;
  return { type: "form.submit", formId: form.id, schemaVersion, revision, mode, changes: outChanges, secrets: outSecrets };
}

export function decodeFormCancel(raw: object): FormCancel | undefined {
  if (!only(raw, ["type", "formId"])) return undefined;
  const formId: unknown = Reflect.get(raw, "formId");
  return typeof formId === "string" && FORM_BY_ID.has(formId) ? { type: "form.cancel", formId } : undefined;
}


/** A pick request names a text field the registry marks as a path; anything else is dropped. */
export function decodeFormPick(raw: object): FormPick | undefined {
  if (!only(raw, ["type", "formId", "fieldId"])) return undefined;
  const formId: unknown = Reflect.get(raw, "formId");
  const fieldId: unknown = Reflect.get(raw, "fieldId");
  if (typeof formId !== "string" || typeof fieldId !== "string") return undefined;
  const form = FORM_BY_ID.get(formId);
  const f = form ? fieldsOf(form).find((x) => x.id === fieldId) : undefined;
  return f?.pick !== undefined && f.kind === "text" && f.legacy === undefined ? { type: "form.pick", formId, fieldId } : undefined;
}

/** What kind of path a field holds, when the registry says it holds one. */
export function pickKindOf(formId: string, fieldId: string): "file" | "folder" | undefined {
  const form = FORM_BY_ID.get(formId);
  return form ? fieldsOf(form).find((x) => x.id === fieldId)?.pick : undefined;
}
