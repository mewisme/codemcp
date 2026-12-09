// The host side of the forms: resolves what a form shows (values, where they come from, whether a secret is stored) and applies
// a decoded submit through the right authority: the user-level VS Code setting or the editor's secret storage, through ports
// the extension wires. Nothing here trusts the page: field ids are looked up in the registry, values are checked again,
// changes made elsewhere since the page loaded are detected, risky changes ask first, and a write is only reported as saved
// after it has been read back. VS Code settings and secret storage are separate stores, so a save is not atomic: it stops at
// the first failure and says which fields were applied and which were not.
import { createHash } from "node:crypto";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { checkSecret, FIELD_BY_ID, FIELDS, FORM_BY_ID, FORM_SCHEMA_VERSION, fieldsOf, type FieldDef, type FormDef, type ManagedKey, type SecretId } from "./registry.js";
import type { FieldValue, FormResult, FormSubmit, ResolvedField, ResolvedForm } from "./types.js";
import { tr } from "../../i18n.js";

export interface ConfigReading { default: unknown; global: unknown; workspace: unknown; folder: unknown; effective: unknown }

export interface ConfigPort {
  inspect(key: string): ConfigReading;
  /** Writes at the user level only; `undefined` removes the user's value (back to the default). */
  update(key: string, value: unknown): Promise<void>;
}

export interface SecretPort {
  configured(): Promise<boolean>;
  replace(value: string): Promise<void>;
  remove(): Promise<void>;
}

/** The managed agents settings as the gateway last reported them (`undefined`: not reported, so not editable now). */
export type ManagedSettings = Record<Exclude<ManagedKey, "maxAgents">, string> & { maxAgents: number };

export interface ManagedPort {
  read(): ManagedSettings | undefined;
  /** Sends one `managed.configure` with exactly these keys and then refreshes what `read` returns. A refusal throws. */
  apply(patch: Partial<Record<ManagedKey, string | number | null>>): Promise<void>;
}

export interface FormPorts {
  config: ConfigPort;
  managed: ManagedPort;
  secrets: Record<SecretId, SecretPort>;
  trusted(): boolean;
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  log(line: string): void;
}

const digest = (v: unknown): string => createHash("sha256").update(JSON.stringify(v) ?? "null").digest("hex").slice(0, 16);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const FORM_LEVEL = "form";
const untrusted = (): string => tr("Workspace Trust is off for this window, so CodeMCP settings cannot be changed from here.");

function origin(f: FieldDef, r: ConfigReading, machine: boolean): string {
  if (!machine && r.folder !== undefined) return tr("Workspace folder settings");
  if (!machine && r.workspace !== undefined) return tr("Workspace settings");
  return r.global !== undefined ? tr("User settings") : tr("Default");
}

/** The stored value coerced to what the field kind expects; `invalid` says why the stored value was not used. */
function coerce(f: FieldDef, raw: unknown, def: FieldValue): { value: FieldValue; invalid?: string } {
  const bad = (why: string): { value: FieldValue; invalid: string } => ({ value: def, invalid: why });
  switch (f.kind) {
    case "boolean": return typeof raw === "boolean" ? { value: raw } : bad(tr("The stored value is not true or false; the default is shown."));
    case "number": return typeof raw === "number" && Number.isFinite(raw) ? { value: raw } : bad(tr("The stored value is not a number; the default is shown."));
    case "select": return typeof raw === "string" && (f.options ?? []).some((o) => o.value === raw) ? { value: raw } : bad(tr("The stored value is not one of the choices; the default is shown."));
    case "multiselect": case "tags": return Array.isArray(raw) && raw.every((x) => typeof x === "string") ? { value: raw as string[] } : bad(tr("The stored value is not a list of text; the default is shown."));
    default: return typeof raw === "string" ? { value: raw.slice(0, f.maxLength ?? 2000) } : bad(tr("The stored value is not text; the default is shown."));
  }
}

/** Saved some fields, and `left` others changed elsewhere meanwhile and were left alone (four separate messages: the plural forms differ per language). */
function savedPartly(saved: number, left: number): string {
  if (saved === 1) return left === 1 ? tr("Saved 1 field. 1 changed elsewhere and was left alone.") : tr("Saved 1 field. {0} changed elsewhere and were left alone.", left);
  return left === 1 ? tr("Saved {0} fields. 1 changed elsewhere and was left alone.", saved) : tr("Saved {0} fields. {1} changed elsewhere and were left alone.", saved, left);
}

interface Current { value: FieldValue; invalid?: string; origin: string; rev: string; unavailable?: string }
const notReported = (): string => tr("The gateway has not reported these settings yet, so they cannot be changed right now.");

export class FormHost {
  private readonly versions = new Map<SecretId, number>();

  constructor(private readonly d: FormPorts) {}

  /** A secret changed (here or elsewhere): its revision moves, so an open page notices before it overwrites. */
  secretChanged(id: SecretId): void { this.versions.set(id, (this.versions.get(id) ?? 0) + 1); }

  private read(f: FieldDef): Current {
    if (f.storage.kind === "managed") {
      const m = this.d.managed.read();
      if (!m) return { value: f.storage.default, origin: tr("Not reported"), rev: digest("unavailable"), unavailable: notReported() };
      const v = m[f.storage.key];
      return { value: v, origin: tr("Gateway"), rev: digest(v) };
    }
    if (f.storage.kind !== "config") throw new Error("not a setting");
    const r = this.d.config.inspect(f.storage.key);
    if (f.legacy !== undefined) {
      const v = typeof r.global === "string" || typeof r.global === "number" ? String(r.global).slice(0, 200) : "";
      return { value: v, origin: v === "" ? tr("Not set") : tr("User settings"), rev: digest(v) };
    }
    const c = coerce(f, r.effective, f.storage.default);
    return { value: c.value, ...(c.invalid !== undefined ? { invalid: c.invalid } : {}), origin: origin(f, r, f.storage.machine), rev: digest(c.value) };
  }

  private async secretRev(id: SecretId): Promise<{ configured: boolean; rev: string }> {
    const configured = await this.d.secrets[id].configured();
    return { configured, rev: digest([configured, this.versions.get(id) ?? 0]) };
  }

  private async field(f: FieldDef, blocked: string | undefined): Promise<ResolvedField> {
    const base = { id: f.id, kind: f.kind, label: f.label, ...(f.help !== "" ? { help: f.help } : {}), impact: f.impact, ...(f.placeholder !== undefined ? { placeholder: f.placeholder } : {}), ...(f.options ? { options: f.options } : {}), ...(f.min !== undefined ? { min: f.min } : {}), ...(f.max !== undefined ? { max: f.max } : {}), ...(f.integer ? { integer: true } : {}), ...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {}), ...(f.maxItems !== undefined ? { maxItems: f.maxItems } : {}), ...(f.showWhen ? { showWhen: f.showWhen } : {}) };
    if (f.storage.kind === "secret") {
      const s = await this.secretRev(f.storage.secret);
      return { ...base, rev: s.rev, secret: { configured: s.configured }, ...(blocked !== undefined ? { readonlyReason: blocked } : {}) };
    }
    const cur = this.read(f);
    const reason = f.legacy ?? cur.unavailable ?? blocked;
    return { ...base, value: cur.value, rev: cur.rev, defaultValue: f.storage.default, origin: cur.origin, ...(cur.invalid !== undefined ? { invalid: cur.invalid } : {}), ...(reason !== undefined ? { readonlyReason: reason } : {}) };
  }

  /** What the form shows now. `query` keeps only fields whose label, help or id mention it (case-insensitive). */
  async resolve(id: string, query = ""): Promise<ResolvedForm | undefined> {
    const form = FORM_BY_ID.get(id);
    if (!form) return undefined;
    const q = query.trim().toLowerCase();
    const defs = fieldsOf(form).filter((f) => q === "" || `${f.label} ${f.help} ${f.id}`.toLowerCase().includes(q));
    const blocked = this.d.trusted() ? undefined : untrusted();
    const fields = await Promise.all(defs.map((f) => this.field(f, blocked)));
    const writable = fields.some((f) => f.kind !== "readonly" && f.readonlyReason === undefined);
    return {
      formId: form.id, schemaVersion: FORM_SCHEMA_VERSION, title: form.title, ...(form.description !== undefined ? { description: form.description } : {}),
      revision: digest(fields.map((f) => f.rev)), fields, canSave: blocked === undefined && writable, ...(blocked !== undefined ? { blockedReason: blocked } : {}),
    };
  }

  private refuse(formId: string, message: string, more: Partial<FormResult> = {}): FormResult {
    return { type: "form.result", formId, ok: false, message, applied: [], failed: {}, conflicts: [], fieldErrors: {}, ...more };
  }

  /** The semantic checks that need several fields at once; keyed by field id (or `form`). Empty when fine. */
  private async cross(form: FormDef, merged: Map<string, FieldValue>, secretsAfter: Map<SecretId, boolean>): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const has = (id: string): boolean => form.fields.includes(id);
    const put = (id: string, msg: string): void => { out[has(id) ? id : FORM_LEVEL] ??= msg; };
    const str = (id: string): string => { const v = merged.get(id); return typeof v === "string" ? v.trim() : ""; };
    const list = (id: string): string[] => { const v = merged.get(id); return Array.isArray(v) ? v : []; };
    const configured = async (s: SecretId): Promise<boolean> => secretsAfter.get(s) ?? (await this.d.secrets[s].configured());
    if (merged.get("cloudflare.named.enabled") === true) {
      if (!(await configured("cloudflare.named.token"))) put("cloudflare.named.token", tr("Store the tunnel token before turning the Named Tunnel on."));
      if (str("cloudflare.named.hostname") === "") put("cloudflare.named.hostname", tr("Enter the public hostname before turning the Named Tunnel on."));
      if (merged.get("cloudflare.named.authMode") !== "oauth") {
        if (str("cloudflare.named.teamDomain") === "") put("cloudflare.named.teamDomain", tr("Cloudflare Access needs the team domain."));
        if (str("cloudflare.named.audience") === "") put("cloudflare.named.audience", tr("Cloudflare Access needs the audience tag."));
        if (list("cloudflare.named.allowedCallers").length === 0) put("cloudflare.named.allowedCallers", tr("List at least one allowed caller: Access alone is not authorization."));
        if (list("cloudflare.named.scopes").length === 0) put("cloudflare.named.scopes", tr("Choose at least one tool category."));
      }
    }
    if (merged.get("openai.enabled") === true) {
      if (str("openai.tunnelId") === "") put("openai.tunnelId", tr("Enter the tunnel ID before connecting."));
      if (!(await configured("openai.apiKey"))) put("openai.apiKey", tr("Store the API key before connecting."));
    }
    return out;
  }

  /** Validates, asks where needed, applies in a fixed order and reads every write back. Never throws. */
  async submit(s: FormSubmit): Promise<FormResult> {
    const form = FORM_BY_ID.get(s.formId);
    if (!form) return this.refuse(s.formId, tr("That form no longer exists."));
    try { return await this.apply(form, s); } catch (e) {
      this.d.log(`form ${form.id} failed: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
      return this.refuse(form.id, tr("Could not save: something went wrong. Nothing was reported as saved; check the values and try again."));
    }
  }

  private async apply(form: FormDef, s: FormSubmit): Promise<FormResult> {
    if (!this.d.trusted()) return this.refuse(form.id, untrusted());
    if (s.schemaVersion !== FORM_SCHEMA_VERSION) return this.refuse(form.id, tr("This form is out of date. Reload it and try again."));
    const defs = fieldsOf(form);
    const writable = (f: FieldDef): boolean => f.legacy === undefined && f.kind !== "readonly";

    // 1. What changed elsewhere since the page loaded the form.
    const current = new Map<string, Current>();
    const conflicts: string[] = [];
    for (const [id, c] of Object.entries(s.changes)) {
      const f = defs.find((x) => x.id === id);
      if (!f || !writable(f)) return this.refuse(form.id, tr("That field cannot be changed."), { fieldErrors: { [id]: tr("This field cannot be changed.") } });
      const cur = this.read(f);
      if (cur.unavailable !== undefined) return this.refuse(form.id, cur.unavailable, { fieldErrors: { [id]: cur.unavailable } });
      current.set(id, cur);
      if (cur.rev !== c.base) conflicts.push(id);
    }
    const secretRevs = new Map<SecretId, { configured: boolean; rev: string }>();
    for (const [id, c] of Object.entries(s.secrets)) {
      const f = defs.find((x) => x.id === id);
      if (!f || f.storage.kind !== "secret") return this.refuse(form.id, tr("That field cannot be changed."));
      const cur = await this.secretRev(f.storage.secret);
      secretRevs.set(f.storage.secret, cur);
      if (cur.rev !== c.base) conflicts.push(id);
    }
    const skip = new Set(s.mode === "nonConflicting" ? conflicts : []);
    if (conflicts.length > 0 && s.mode === "all") {
      return this.refuse(form.id, tr("Some fields changed somewhere else since you opened this form. Nothing was saved: reload the form, or keep your edits for those fields."), { conflicts });
    }
    const changes = Object.entries(s.changes).filter(([id, c]) => !skip.has(id) && !same(current.get(id)?.value, c.value));
    const secretOps = Object.entries(s.secrets).filter(([id]) => !skip.has(id));

    // 2. Every value is checked before anything is written.
    const errors: Record<string, string> = {};
    for (const [id, c] of changes) {
      const f = FIELD_BY_ID.get(id);
      const bad = f?.check?.(c.value);
      if (f && bad !== undefined) errors[id] = bad;
      if (f?.kind === "number") {
        const n = c.value;
        if (typeof n !== "number" || (f.integer === true && !Number.isInteger(n)) || (f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) errors[id] = f.integer === true ? tr("Enter a whole number from {0} to {1}.", f.min ?? "-∞", f.max ?? "∞") : tr("Enter a number from {0} to {1}.", f.min ?? "-∞", f.max ?? "∞");
      }
    }
    const secretsAfter = new Map<SecretId, boolean>();
    for (const [id, c] of secretOps) {
      const f = FIELD_BY_ID.get(id);
      if (f?.storage.kind !== "secret") continue;
      if (c.op === "replace") { const bad = checkSecret(f.storage.secret, c.value); if (bad !== undefined) errors[id] = bad; }
      secretsAfter.set(f.storage.secret, c.op === "replace");
    }
    if (changes.length + secretOps.length === 0) return { ...this.refuse(form.id, tr("Nothing to change."), { conflicts }), ok: conflicts.length === 0 };
    const merged = new Map<string, FieldValue>();
    for (const f of FIELDS) if (f.storage.kind === "config" && f.legacy === undefined) merged.set(f.id, this.read(f).value);
    for (const [id, c] of changes) merged.set(id, c.value);
    if (Object.keys(errors).length === 0 && (changes.some(([id]) => id.startsWith("cloudflare.named.") || id.startsWith("openai.")) || secretOps.length > 0)) Object.assign(errors, await this.cross(form, merged, secretsAfter));
    if (Object.keys(errors).length > 0) return this.refuse(form.id, tr("Nothing was saved. Fix the marked fields and save again."), { fieldErrors: errors, conflicts });

    // 3. Risky changes ask first (Cancel is the safe default of the question).
    for (const rule of form.confirms) {
      const c = changes.find(([id]) => id === rule.field);
      if (c && rule.when(current.get(rule.field)?.value, c[1].value) && !(await this.d.confirm(rule.title, rule.detail(c[1].value), rule.button))) return this.refuse(form.id, tr("Nothing was changed: you did not confirm."), { conflicts });
    }
    for (const [id, c] of secretOps) {
      const f = FIELD_BY_ID.get(id);
      if (c.op === "delete" && !(await this.d.confirm(tr("Remove the stored {0}?", f?.label.toLowerCase() ?? tr("secret")), tr("The connection that uses it stops working until you store a new one. The value cannot be shown again."), tr("Remove")))) return this.refuse(form.id, tr("Nothing was changed: you did not confirm."), { conflicts });
    }

    // 4. Apply: secrets first, `enabled` switches last, so a connection is only turned on after what it needs is in place.
    const applied: string[] = [];
    const failed: Record<string, string> = {};
    const plan: { ids: string[]; run: () => Promise<void>; verify?: () => string | undefined }[] = [];
    for (const [id, c] of secretOps) {
      const f = FIELD_BY_ID.get(id);
      if (f?.storage.kind !== "secret") continue;
      const secret = f.storage.secret;
      const port = this.d.secrets[secret];
      plan.push({ ids: [id], run: async () => { if (c.op === "replace") await port.replace(c.value); else await port.remove(); this.secretChanged(secret); } });
    }
    const ordered = [...changes].sort(([a], [b]) => Number(a.endsWith(".enabled")) - Number(b.endsWith(".enabled")));
    for (const [id, c] of ordered) {
      const f = FIELD_BY_ID.get(id);
      if (f?.storage.kind !== "config") continue;
      const st = f.storage;
      plan.push({
        ids: [id],
        run: () => this.d.config.update(st.key, same(c.value, st.default) ? undefined : c.value),
        verify: () => (same(this.read(f).value, c.value) ? undefined : tr("Another settings level overrides this value, so the change did not take effect.")),
      });
    }
    // The gateway's own settings go in one `managed.configure` (the gateway checks the whole patch and applies it or refuses it).
    const managed = changes.flatMap(([id, c]) => { const f = FIELD_BY_ID.get(id); return f?.storage.kind === "managed" ? [{ id, key: f.storage.key, value: c.value, empty: f.storage.default === "" }] : []; });
    if (managed.length > 0) {
      plan.push({
        ids: managed.map((m) => m.id),
        run: () => this.d.managed.apply(Object.fromEntries(managed.map((m) => [m.key, typeof m.value === "string" && m.empty && m.value.trim() === "" ? null : typeof m.value === "string" ? m.value.trim() : m.value]))),
        verify: () => {
          const now = this.d.managed.read();
          return managed.every((m) => same(now?.[m.key], typeof m.value === "string" ? m.value.trim() : m.value)) ? undefined : tr("The gateway did not report the new value, so it was not confirmed.");
        },
      });
    }
    for (const [i, step] of plan.entries()) {
      const skipRest = (): void => { for (const rest of plan.slice(i + 1)) for (const id of rest.ids) failed[id] = tr("Not applied because an earlier change did not succeed."); };
      try {
        await step.run();
        const why = step.verify?.();
        if (why !== undefined) { for (const id of step.ids) failed[id] = why; skipRest(); break; }
        applied.push(...step.ids);
      } catch (e) {
        const why = sanitizeDiagnostic(e instanceof Error ? e.message : tr("The change was refused.")).slice(0, 200);
        for (const id of step.ids) failed[id] = why;
        skipRest();
        break;
      }
    }
    const ok = Object.keys(failed).length === 0 && conflicts.length === 0;
    const message = Object.keys(failed).length > 0
      ? tr("Saved {0} of {1} changes. The rest were not applied; this is not one all-or-nothing save, so check each field.", applied.length, applied.length + Object.keys(failed).length)
      : conflicts.length > 0 ? savedPartly(applied.length, conflicts.length) : tr("Saved.");
    return { type: "form.result", formId: form.id, ok, message, applied, failed, conflicts, fieldErrors: {} };
  }
}
