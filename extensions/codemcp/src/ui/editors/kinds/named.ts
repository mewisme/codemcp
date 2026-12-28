// The Cloudflare Named Tunnel editor: hostname and who may call. It writes nothing itself; every save goes through FormHost, so
// the field rules, cross-field conditions, baselines and read-back are the ones every form uses. The tunnel token stays in its
// own masked dialog and the on/off switch stays on the source pages (`enableNamedTunnel`, also through FormHost).
import { t } from "../../../i18n.js";
import { shapedValue } from "../../forms/decode.js";
import type { FormHost } from "../../forms/host.js";
import { FIELD_BY_ID, FORM_SCHEMA_VERSION, NAMED_FIELDS } from "../../forms/registry.js";
import type { FieldValue, FormChange, FormResult, ResolvedForm } from "../../forms/types.js";
import type { EditorAdapter, Loaded, Outcome, SubmitContext } from "../adapter.js";
import type { ReviewRow } from "../protocol.js";
import { scopeInfo } from "../../oauth.js";
import { scopeWords } from "../../presentation/tokens-page.js";

export type NamedField = (typeof NAMED_FIELDS)[number];
export interface NamedDraft {
  "cloudflare.named.hostname": string;
  "cloudflare.named.authMode": string;
  "cloudflare.named.teamDomain": string;
  "cloudflare.named.audience": string;
  "cloudflare.named.allowedCallers": string[];
  "cloudflare.named.scopes": string[];
  "cloudflare.named.allowedOrigins": string[];
  /** Unusable stored values the person asked to replace with the default on Apply. */
  reset?: NamedField[];
}

export interface NamedView {
  /** `invalid`: what of the stored value is not used, and why; `fallback`: the default a reset writes. */
  fields: Record<string, { label: string; help: string; placeholder?: string; invalid?: string; fallback?: FieldValue; options?: { value: string; label: string }[] }>;
  hasToken: boolean;
  enabled: boolean;
  /** Why nothing can be changed (workspace trust is off). */
  blocked?: string;
  /** Revision of each value as loaded; sent back to FormHost as the baseline of a change. */
  revs: Record<string, string>;
}

export interface NamedEditorDeps {
  forms: FormHost;
  /** Runs the masked token command; the token never comes near the draft. */
  setToken(): Promise<void>;
  watch?(listener: () => void): { dispose(): void };
}

const FORM_ID = "connection.named";
const ENABLED = "cloudflare.named.enabled";
/** Shapes of credentials (a tunnel token, an API key, a bot token, a URL with a password) that must never sit in a draft. */
const SECRET_LIKE = /eyJ[A-Za-z0-9_+/=-]{40,}|\bsk-[A-Za-z0-9_-]{16,}|\b\d{6,}:[A-Za-z0-9_-]{30,}|\/\/[^/\s@]*:[^/\s@]*@/;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const show = (id: NamedField, v: FieldValue): string => {
  const s = !Array.isArray(v) ? String(v) : id === "cloudflare.named.scopes" ? scopeWords(v) : v.join(", ");
  return s === "" ? t("common.not_set") : s;
};
const labelOf = (id: string): string => FIELD_BY_ID.get(id)?.label ?? id;

/** Whether a field is on screen for this draft; a hidden one keeps its saved value and is never written. */
const visible = (id: NamedField, draft: NamedDraft): boolean => {
  const when = FIELD_BY_ID.get(id)?.showWhen;
  return when === undefined || draft[when.field as NamedField] === when.equals;
};

/** A reset counts while the stored value is still unusable, even when the default equals the value in force: applying it replaces what is stored. */
const changedFields = (draft: NamedDraft, loaded: Loaded<NamedDraft>): NamedField[] =>
  NAMED_FIELDS.filter((id) => visible(id, draft) && (!same(draft[id], loaded.draft[id]) || (draft.reset?.includes(id) === true && (loaded.data as NamedView).fields[id]?.invalid !== undefined)));

function invalid(draft: NamedDraft, ids: readonly NamedField[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of ids) {
    const why = FIELD_BY_ID.get(id)?.check?.(draft[id]);
    if (why !== undefined) out[id] = why;
  }
  return out;
}

/** What the change opens up or points elsewhere; any entry means a separate confirmation. */
function risks(draft: NamedDraft, saved: NamedDraft, changed: readonly NamedField[]): string[] {
  const added = (id: "cloudflare.named.scopes" | "cloudflare.named.allowedCallers" | "cloudflare.named.allowedOrigins"): string[] => (changed.includes(id) ? draft[id].filter((x) => !saved[id].includes(x)) : []);
  const moved = (id: "cloudflare.named.hostname" | "cloudflare.named.teamDomain" | "cloudflare.named.audience"): boolean => changed.includes(id) && saved[id] !== "";
  const out: string[] = [];
  const scopes = added("cloudflare.named.scopes");
  const callers = added("cloudflare.named.allowedCallers");
  const origins = added("cloudflare.named.allowedOrigins");
  if (scopes.length > 0) out.push(t("editor.named.risk_scopes", { scopes: scopeWords(scopes) }));
  if (callers.length > 0) out.push(t("editor.named.risk_callers", { callers: callers.join(", ") }));
  if (origins.length > 0) out.push(t("editor.named.risk_origins", { origins: origins.join(", ") }));
  if (changed.includes("cloudflare.named.authMode")) out.push(t("editor.named.risk_auth_mode"));
  if (moved("cloudflare.named.hostname")) out.push(t("editor.named.risk_hostname"));
  if (moved("cloudflare.named.teamDomain") || moved("cloudflare.named.audience")) out.push(t("editor.named.risk_access_app"));
  return out;
}

const rows = (current: NamedDraft, mine: NamedDraft, ids: readonly NamedField[]): ReviewRow[] =>
  ids.map((id) => ({ label: labelOf(id), current: show(id, current[id]), proposed: show(id, mine[id]), changed: !same(current[id], mine[id]) || mine.reset?.includes(id) === true }));

/** Says what was written, what failed and what was never tried (FormHost stops at the first failure). */
function partial(result: FormResult): string {
  const [first, ...rest] = Object.entries(result.failed);
  const names = (ids: readonly string[]): string => (ids.length === 0 ? t("common.none_2") : ids.map(labelOf).join(", "));
  return [
    t("editor.named.applied", { fields: names(result.applied) }),
    ...(first ? [t("editor.named.failed", { field: labelOf(first[0]), why: first[1] })] : []),
    t("editor.named.not_applied", { fields: names(rest.map(([id]) => id)) }),
  ].join("\n");
}

export function createNamedAdapter(d: NamedEditorDeps): EditorAdapter<NamedDraft> {
  const view = (loaded: Loaded<NamedDraft>): NamedView => loaded.data as NamedView;

  const load = async (): Promise<Loaded<NamedDraft>> => {
    const form = await d.forms.resolve(FORM_ID) as ResolvedForm;
    const byId = new Map(form.fields.map((f) => [f.id, f]));
    const draft = Object.fromEntries(NAMED_FIELDS.map((id) => [id, byId.get(id)?.value])) as unknown as NamedDraft;
    const revs = Object.fromEntries(NAMED_FIELDS.map((id) => [id, byId.get(id)?.rev ?? ""]));
    const data: NamedView = {
      fields: Object.fromEntries(NAMED_FIELDS.map((id) => {
        const f = byId.get(id)!;
        return [id, { label: f.label, help: f.help ?? "", ...(f.placeholder !== undefined ? { placeholder: f.placeholder } : {}), ...(f.invalid !== undefined ? { invalid: f.invalid, ...(f.defaultValue !== undefined ? { fallback: f.defaultValue } : {}) } : {}), ...(f.options ? { options: id === "cloudflare.named.scopes" ? f.options.map((o) => ({ ...o, label: scopeInfo(o.value).word })) : f.options } : {}) }];
      })),
      hasToken: await d.forms.namedTokenStored(),
      enabled: byId.get(ENABLED)?.value === true,
      ...(form.blockedReason !== undefined ? { blocked: form.blockedReason } : {}),
      revs,
    };
    return { draft, revision: NAMED_FIELDS.map((id) => revs[id]).join("."), data, title: t("editor.named.title"), crumb: t("editor.named.crumb") };
  };

  const submit = async ({ draft, loaded, confirmed }: SubmitContext<NamedDraft>): Promise<Outcome<NamedDraft>> => {
    const data = view(loaded);
    if (data.blocked !== undefined) return { type: "errors", banner: { tone: "error", title: data.blocked } };
    const changed = changedFields(draft, loaded);
    if (changed.length === 0) return { type: "errors" };
    const errors = invalid(draft, changed);
    if (Object.keys(errors).length > 0) return { type: "errors", errors };
    const warnings = risks(draft, loaded.draft, changed);
    if (warnings.length > 0 && !confirmed) {
      // The hostname, callers and categories frame every change to who can reach this machine.
      const context: NamedField[] = ["cloudflare.named.hostname", "cloudflare.named.allowedCallers", "cloudflare.named.scopes"];
      return {
        type: "review",
        review: {
          title: t("editor.named.review_title"),
          note: t("editor.named.review_note"),
          rows: rows(loaded.draft, draft, NAMED_FIELDS.filter((id) => visible(id, draft) && (changed.includes(id) || context.includes(id)))),
          warnings: warnings.map((title) => ({ tone: "warn" as const, title })),
          confirmLabel: t("editor.named.confirm"),
        },
      };
    }
    const changes: Record<string, FormChange> = Object.fromEntries(changed.map((id) => [id, { base: data.revs[id]!, value: draft[id] }]));
    const result = await d.forms.submit({ type: "form.submit", formId: FORM_ID, schemaVersion: FORM_SCHEMA_VERSION, revision: loaded.revision.slice(0, 64), mode: "all", changes });
    if (result.ok) return { type: "done", focus: { route: "connections", tab: "named" } };
    if (Object.keys(result.failed).length > 0) {
      const reset = draft.reset?.filter((id) => !result.applied.includes(id));
      const rest = { ...draft };
      if (reset?.length) rest.reset = reset; else delete rest.reset;
      return { type: "continue", draft: rest, banner: { tone: "error", title: result.message, text: partial(result) } };
    }
    const elsewhere = Object.entries(result.fieldErrors).filter(([id]) => !changed.includes(id as NamedField)).map(([, why]) => why);
    return { type: "errors", errors: result.fieldErrors, banner: { tone: "error", title: result.message, ...(elsewhere.length > 0 ? { text: elsewhere.join("\n") } : {}) } };
  };

  return {
    kind: "named",
    home: { route: "connections", tab: "named" },
    identity: () => "named",
    load,
    decode(raw) {
      if (typeof raw !== "object" || raw === null) return undefined;
      const reset: unknown = Reflect.get(raw, "reset");
      if (reset !== undefined && !(Array.isArray(reset) && reset.every((id) => (NAMED_FIELDS as readonly unknown[]).includes(id)))) return undefined;
      if (Object.keys(raw).length !== NAMED_FIELDS.length + (reset === undefined ? 0 : 1)) return undefined;
      const out: Record<string, FieldValue> = {};
      for (const id of NAMED_FIELDS) {
        const value = shapedValue(FIELD_BY_ID.get(id)!, Reflect.get(raw, id));
        if (value === undefined || [value].flat().some((x) => typeof x === "string" && SECRET_LIKE.test(x))) return undefined;
        out[id] = value;
      }
      return { ...out, ...(reset === undefined ? {} : { reset }) } as unknown as NamedDraft;
    },
    describe(draft, loaded) {
      const data = view(loaded);
      const changed = changedFields(draft, loaded);
      const errors = invalid(draft, changed);
      return {
        primary: risks(draft, loaded.draft, changed).length > 0 ? t("editor.named.review") : t("editor.shell.save"),
        disabled: data.blocked !== undefined || changed.length === 0 || Object.keys(errors).length > 0,
        footnote: data.blocked ?? (data.enabled ? t("editor.named.reconnects") : t("editor.named.off")),
        errors,
      };
    },
    compare: (current, mine) => rows(current.draft, mine, changedFields(mine, current)),
    submit,
    async action(id) {
      if (id !== "token") return undefined;
      await d.setToken();
      return { reload: true };
    },
    ...(d.watch ? { watch: d.watch } : {}),
  };
}

export interface EnableUi {
  setToken(): Promise<void>;
  /** Opens the editor at the field that stops the tunnel from being turned on. */
  edit(field: string): Promise<void>;
  warn(message: string): void;
}

/** Turns the tunnel on from a source page: FormHost checks what is stored and asks; what is missing is where the person is taken. */
export async function enableNamedTunnel(forms: FormHost, ui: EnableUi): Promise<void> {
  const field = (await forms.resolve(FORM_ID))?.fields.find((f) => f.id === ENABLED);
  if (!field) return;
  const result = await forms.submit({ type: "form.submit", formId: FORM_ID, schemaVersion: FORM_SCHEMA_VERSION, revision: field.rev, mode: "all", changes: { [ENABLED]: { base: field.rev, value: true } } });
  if (result.ok) return;
  const token = result.fieldErrors[ENABLED];
  if (token !== undefined) { ui.warn(token); await ui.setToken(); return; }
  const missing = NAMED_FIELDS.find((id) => result.fieldErrors[id] !== undefined);
  if (missing !== undefined) { ui.warn(result.fieldErrors[missing]!); await ui.edit(missing); return; }
  const other = Object.values(result.fieldErrors)[0] ?? Object.values(result.failed)[0];
  // Nothing to report when the person simply said no.
  if (other !== undefined) ui.warn(other);
}
