// The host side of the forms: resolves what a form shows (values and where they come from) and applies a decoded submit to
// the user-level VS Code settings, through ports the extension wires. Forms hold no secrets: keys and tokens are asked in
// masked dialogs by their own commands. Nothing here trusts the page: field ids are looked up in the registry, values are
// checked again, changes made elsewhere since the page loaded are detected, risky changes ask first, and a write is only
// reported as saved after it has been read back. A save of several settings is not atomic: it stops at the first failure and
// says which fields were applied and which were not.
import { createHash } from "node:crypto";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { FIELD_BY_ID, FIELDS, FORM_BY_ID, FORM_SCHEMA_VERSION, fieldsOf, type FieldDef, type FormDef } from "./registry.js";
import type { FieldValue, FormResult, FormSubmit, ResolvedField, ResolvedForm } from "./types.js";
import { t } from "../../i18n.js";

export interface ConfigReading { default: unknown; global: unknown; workspace: unknown; folder: unknown; effective: unknown }

export interface ConfigPort {
  inspect(key: string): ConfigReading;
  /** Writes at the user level only; `undefined` removes the user's value (back to the default). */
  update(key: string, value: unknown): Promise<void>;
}

export interface FormPorts {
  config: ConfigPort;
  /** Whether the OpenAI tunnel API key is stored; it is set and deleted by its own commands, never by a form. */
  openaiKeyStored(): Promise<boolean>;
  /** Whether the Named Tunnel token is stored; it is set and deleted by its own commands, never by a form. */
  namedTokenStored(): Promise<boolean>;
  trusted(): boolean;
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  log(line: string): void;
}

const digest = (v: unknown): string => createHash("sha256").update(JSON.stringify(v) ?? "null").digest("hex").slice(0, 16);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const FORM_LEVEL = "form";
const untrusted = (): string => t("forms.host.workspace_trust_is_off_for_this");

function origin(f: FieldDef, r: ConfigReading, machine: boolean): string {
  if (!machine && r.folder !== undefined) return t("forms.host.workspace_folder_settings");
  if (!machine && r.workspace !== undefined) return t("forms.host.workspace_settings");
  return r.global !== undefined ? t("forms.host.user_settings") : t("forms.host.default");
}

/** The stored value coerced to what the field kind expects; `invalid` says why the stored value was not used. */
function coerce(f: FieldDef, raw: unknown, def: FieldValue): { value: FieldValue; invalid?: string } {
  const using = (value: FieldValue): { value: FieldValue; invalid: string } => ({ value, invalid: inForce(f, value) });
  switch (f.kind) {
    // Every switch counts as off unless its value is exactly true, whatever its default is: the form shows what is in force.
    case "boolean": return typeof raw === "boolean" ? { value: raw } : using(false);
    case "number": return typeof raw === "number" && Number.isFinite(raw) ? { value: raw } : using(def);
    case "select": return typeof raw === "string" && (f.options ?? []).some((o) => o.value === raw) ? { value: raw } : using(def);
    case "multiselect": case "tags": {
      if (!Array.isArray(raw) || !raw.every((x) => typeof x === "string")) return using(def);
      // Only what `shapedValue` takes back from the page: one entry it refuses would refuse every change of the form.
      const stored = raw as string[];
      const usable = f.kind === "multiselect"
        ? [...new Set(stored)].filter((x) => (f.options ?? []).some((o) => o.value === x))
        : stored.filter((x) => x.length <= (f.maxLength ?? 2000)).slice(0, f.maxItems ?? 100);
      return usable.length === stored.length ? { value: stored } : using(usable);
    }
    default: return typeof raw === "string" ? { value: raw.slice(0, f.maxLength ?? 2000) } : using(def);
  }
}

/** The fallback in force for a stored value that was not used, in the words the control shows. */
function inForce(f: FieldDef, value: FieldValue): string {
  if (typeof value === "boolean") return value ? t("forms.host.using_on") : t("forms.host.using_off");
  const word = (v: string): string => f.options?.find((o) => o.value === v)?.label ?? v;
  const shown = Array.isArray(value) ? value.map(word).join(", ") : word(String(value));
  return shown === "" ? t("forms.host.using_nothing") : t("forms.host.using_value", { value: shown.slice(0, 200) });
}

/** Saved some fields, and `left` others changed elsewhere meanwhile and were left alone (four separate messages: the plural forms differ per language). */
function savedPartly(saved: number, left: number): string {
  if (saved === 1) return t("forms.host.saved_1_field_changed_elsewhere_and", { count: left });
  return left === 1 ? t("forms.host.saved_fields_1_changed_elsewhere_and", { saved }) : t("forms.host.saved_fields_changed_elsewhere_and_were", { saved, left });
}

interface Current { value: FieldValue; invalid?: string; origin: string; rev: string; unavailable?: string }

export class FormHost {
  constructor(private readonly d: FormPorts) {}

  /** Whether the Named Tunnel token is stored (never its value). */
  namedTokenStored(): Promise<boolean> { return this.d.namedTokenStored(); }

  private read(f: FieldDef): Current {
    const r = this.d.config.inspect(f.storage.key);
    if (f.legacy !== undefined) {
      const v = typeof r.global === "string" || typeof r.global === "number" ? String(r.global).slice(0, 200) : "";
      return { value: v, origin: v === "" ? t("common.not_set") : t("forms.host.user_settings"), rev: digest(v) };
    }
    const c = coerce(f, r.effective, f.storage.default);
    return { value: c.value, ...(c.invalid !== undefined ? { invalid: c.invalid } : {}), origin: origin(f, r, f.storage.machine), rev: digest(c.value) };
  }

  private async field(f: FieldDef, blocked: string | undefined): Promise<ResolvedField> {
    const base = { id: f.id, kind: f.kind, label: f.label, ...(f.help !== "" ? { help: f.help } : {}), impact: f.impact, ...(f.placeholder !== undefined ? { placeholder: f.placeholder } : {}), ...(f.options ? { options: f.options } : {}), ...(f.min !== undefined ? { min: f.min } : {}), ...(f.max !== undefined ? { max: f.max } : {}), ...(f.pick !== undefined ? { pick: f.pick } : {}), ...(f.integer ? { integer: true } : {}), ...(f.step !== undefined ? { step: f.step } : {}), ...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {}), ...(f.maxItems !== undefined ? { maxItems: f.maxItems } : {}), ...(f.showWhen ? { showWhen: f.showWhen } : {}) };
    const cur = this.read(f);
    const reason = f.legacy ?? cur.unavailable ?? blocked;
    return { ...base, value: cur.value, rev: cur.rev, defaultValue: f.storage.default, origin: cur.origin, ...(cur.invalid !== undefined ? { invalid: cur.invalid } : {}), ...(reason !== undefined ? { readonlyReason: reason } : {}) };
  }

  /** What the form shows now. `query` marks the fields whose label, help or id mention it (case-insensitive); the form stays whole. */
  async resolve(id: string, query = ""): Promise<ResolvedForm | undefined> {
    const form = FORM_BY_ID.get(id);
    if (!form) return undefined;
    const q = query.trim().toLowerCase();
    const defs = fieldsOf(form);
    const blocked = this.d.trusted() ? undefined : untrusted();
    const fields = await Promise.all(defs.map((f) => this.field(f, blocked)));
    const writable = fields.some((f) => f.kind !== "readonly" && f.readonlyReason === undefined);
    return {
      formId: form.id, schemaVersion: FORM_SCHEMA_VERSION, title: form.title, ...(form.description !== undefined ? { description: form.description } : {}),
      revision: digest(fields.map((f) => f.rev)), fields, ...(q !== "" ? { matches: defs.filter((f) => `${f.label} ${f.help} ${f.id}`.toLowerCase().includes(q)).map((f) => f.id) } : {}), canSave: blocked === undefined && writable, ...(blocked !== undefined ? { blockedReason: blocked } : {}),
    };
  }

  private refuse(formId: string, message: string, more: Partial<FormResult> = {}): FormResult {
    return { type: "form.result", formId, ok: false, message, applied: [], failed: {}, conflicts: [], fieldErrors: {}, ...more };
  }

  /** The semantic checks that need several fields at once; keyed by field id (or `form`). Empty when fine. */
  private async cross(form: FormDef, merged: Map<string, FieldValue>): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const has = (id: string): boolean => form.fields.includes(id);
    const put = (id: string, msg: string): void => { out[has(id) ? id : FORM_LEVEL] ??= msg; };
    const str = (id: string): string => { const v = merged.get(id); return typeof v === "string" ? v.trim() : ""; };
    const list = (id: string): string[] => { const v = merged.get(id); return Array.isArray(v) ? v : []; };
    if (merged.get("cloudflare.named.enabled") === true) {
      if (!(await this.d.namedTokenStored())) put("cloudflare.named.enabled", t("forms.host.store_the_tunnel_token_before_turning"));
      if (str("cloudflare.named.hostname") === "") put("cloudflare.named.hostname", t("forms.host.enter_the_public_hostname_before_turning"));
      if (merged.get("cloudflare.named.authMode") !== "oauth") {
        if (str("cloudflare.named.teamDomain") === "") put("cloudflare.named.teamDomain", t("forms.host.cloudflare_access_needs_the_team_domain"));
        if (str("cloudflare.named.audience") === "") put("cloudflare.named.audience", t("forms.host.cloudflare_access_needs_the_audience_tag"));
        if (list("cloudflare.named.allowedCallers").length === 0) put("cloudflare.named.allowedCallers", t("forms.host.list_at_least_one_allowed_caller"));
        if (list("cloudflare.named.scopes").length === 0) put("cloudflare.named.scopes", t("forms.host.choose_at_least_one_tool_category"));
      }
    }
    if (merged.get("openai.enabled") === true) {
      if (str("openai.tunnelId") === "") put("openai.tunnelId", t("forms.host.enter_the_tunnel_id_before_connecting"));
      if (!(await this.d.openaiKeyStored())) put(FORM_LEVEL, t("forms.host.store_the_api_key_before_connecting"));
    }
    return out;
  }

  /** Validates, asks where needed, applies in a fixed order and reads every write back. Never throws. */
  async submit(s: FormSubmit): Promise<FormResult> {
    const form = FORM_BY_ID.get(s.formId);
    if (!form) return this.refuse(s.formId, t("forms.host.that_form_no_longer_exists"));
    try { return await this.apply(form, s); } catch (e) {
      this.d.log(`form ${form.id} failed: ${sanitizeDiagnostic(e instanceof Error ? e.message : "error")}`);
      return this.refuse(form.id, t("forms.host.could_not_save_something_went_wrong"));
    }
  }

  private async apply(form: FormDef, s: FormSubmit): Promise<FormResult> {
    if (!this.d.trusted()) return this.refuse(form.id, untrusted());
    if (s.schemaVersion !== FORM_SCHEMA_VERSION) return this.refuse(form.id, t("forms.host.this_form_is_out_of_date"));
    const defs = fieldsOf(form);
    const writable = (f: FieldDef): boolean => f.legacy === undefined && f.kind !== "readonly";

    // 1. What changed elsewhere since the page loaded the form.
    const current = new Map<string, Current>();
    const conflicts: string[] = [];
    for (const [id, c] of Object.entries(s.changes)) {
      const f = defs.find((x) => x.id === id);
      if (!f || !writable(f)) return this.refuse(form.id, t("forms.host.that_field_cannot_be_changed"), { fieldErrors: { [id]: t("forms.host.this_field_cannot_be_changed") } });
      const cur = this.read(f);
      if (cur.unavailable !== undefined) return this.refuse(form.id, cur.unavailable, { fieldErrors: { [id]: cur.unavailable } });
      current.set(id, cur);
      if (cur.rev !== c.base) conflicts.push(id);
    }
    const skip = new Set(s.mode === "nonConflicting" ? conflicts : []);
    if (conflicts.length > 0 && s.mode === "all") {
      return this.refuse(form.id, t("forms.host.some_fields_changed_somewhere_else_since"), { conflicts });
    }
    // Choosing the fallback itself still has to be written: it replaces the stored value that was not used.
    const changes = Object.entries(s.changes).filter(([id, c]) => !skip.has(id) && (current.get(id)?.invalid !== undefined || !same(current.get(id)?.value, c.value)));

    // 2. Every value is checked before anything is written.
    const errors: Record<string, string> = {};
    for (const [id, c] of changes) {
      const f = FIELD_BY_ID.get(id);
      const bad = f?.check?.(c.value);
      if (f && bad !== undefined) errors[id] = bad;
      if (f?.kind === "number") {
        const n = c.value;
        if (typeof n !== "number" || (f.integer === true && !Number.isInteger(n)) || (f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) errors[id] = f.integer === true ? t("forms.host.enter_a_whole_number_from_to", { value: f.min ?? "-∞", value2: f.max ?? "∞" }) : t("forms.host.enter_a_number_from_to", { value: f.min ?? "-∞", value2: f.max ?? "∞" });
      }
    }
    if (changes.length === 0) return { ...this.refuse(form.id, t("forms.host.nothing_to_change"), { conflicts }), ok: conflicts.length === 0 };
    const merged = new Map<string, FieldValue>();
    for (const f of FIELDS) if (f.legacy === undefined) merged.set(f.id, this.read(f).value);
    for (const [id, c] of changes) merged.set(id, c.value);
    if (Object.keys(errors).length === 0 && changes.some(([id]) => id.startsWith("cloudflare.named.") || id.startsWith("openai."))) Object.assign(errors, await this.cross(form, merged));
    if (Object.keys(errors).length > 0) return this.refuse(form.id, t("forms.host.nothing_was_saved_fix_the_marked"), { fieldErrors: errors, conflicts });

    // 3. Risky changes ask first (Cancel is the safe default of the question).
    for (const rule of form.confirms) {
      const c = changes.find(([id]) => id === rule.field);
      if (c && rule.when(current.get(rule.field)?.value, c[1].value) && !(await this.d.confirm(rule.title, rule.detail(c[1].value), rule.button))) return this.refuse(form.id, t("forms.host.nothing_was_changed_you_did_not"), { conflicts });
    }

    // 4. Apply: `enabled` switches last, so a connection is only turned on after what it needs is in place.
    const applied: string[] = [];
    const failed: Record<string, string> = {};
    const plan: { ids: string[]; run: () => Promise<void>; verify?: () => string | undefined }[] = [];
    const ordered = [...changes].sort(([a], [b]) => Number(a.endsWith(".enabled")) - Number(b.endsWith(".enabled")));
    for (const [id, c] of ordered) {
      const f = FIELD_BY_ID.get(id);
      if (!f) continue;
      const st = f.storage;
      plan.push({
        ids: [id],
        run: () => this.d.config.update(st.key, same(c.value, st.default) ? undefined : c.value),
        verify: () => {
          const now = this.read(f);
          return now.invalid === undefined && same(now.value, c.value) ? undefined : t("forms.host.another_settings_level_overrides_this_value");
        },
      });
    }
    for (const [i, step] of plan.entries()) {
      const skipRest = (): void => { for (const rest of plan.slice(i + 1)) for (const id of rest.ids) failed[id] = t("forms.host.not_applied_because_an_earlier_change"); };
      try {
        await step.run();
        const why = step.verify?.();
        if (why !== undefined) { for (const id of step.ids) failed[id] = why; skipRest(); break; }
        applied.push(...step.ids);
      } catch (e) {
        const why = sanitizeDiagnostic(e instanceof Error ? e.message : t("forms.host.the_change_was_refused")).slice(0, 200);
        for (const id of step.ids) failed[id] = why;
        skipRest();
        break;
      }
    }
    const ok = Object.keys(failed).length === 0 && conflicts.length === 0;
    const message = Object.keys(failed).length > 0
      ? t("forms.host.saved_of_changes_the_rest_were", { count: applied.length, value: applied.length + Object.keys(failed).length })
      : conflicts.length > 0 ? savedPartly(applied.length, conflicts.length) : t("forms.host.saved");
    return { type: "form.result", formId: form.id, ok, message, applied, failed, conflicts, fieldErrors: {} };
  }
}
