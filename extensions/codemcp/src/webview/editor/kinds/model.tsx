// The fields of the model metadata editor.
import * as React from "react";
import type { EditorFormProps } from "@/webview/editor/types";
import type { ModelDraft, ModelView, Tri } from "@/ui/editors/kinds/model";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { t } from "@/lib/i18n";

type Props = EditorFormProps<ModelDraft, ModelView>;

function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error: string | undefined; children: React.ReactNode }) {
  return (
    <div className="cm-editor-field">
      <label htmlFor={`model-${id}`}>{label}</label>
      {children}
      {hint ? <p className="cm-editor-hint">{hint}</p> : null}
      {error ? <p className="cm-editor-error" id={`model-${id}-error`} role="alert">{error}</p> : null}
    </div>
  );
}

function Choice({ id, value, options, disabled, onChange }: { id: string; value: string; options: [string, string][]; disabled: boolean; onChange(v: string): void }) {
  return (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger id={`model-${id}`} data-field={id} data-key={`model:${id}`} className="w-full"><SelectValue /></SelectTrigger>
      <SelectContent>{options.map(([v, label]) => <SelectItem key={v} value={v}>{label}</SelectItem>)}</SelectContent>
    </Select>
  );
}

export function ModelForm({ draft, data, errors, disabled, change }: Props) {
  const text = (id: "id" | "contextWindow" | "maxOutput" | "levels", label: string, hint: string, numeric = false, readOnly = false) => (
    <Field id={id} label={label} hint={hint} error={errors[id]}>
      <Input id={`model-${id}`} data-field={id} data-key={`model:${id}`} value={draft[id]} disabled={disabled} readOnly={readOnly} inputMode={numeric ? "numeric" : undefined} spellCheck={false} autoComplete="off"
        aria-invalid={errors[id] !== undefined} aria-describedby={errors[id] !== undefined ? `model-${id}-error` : undefined} onChange={(e) => change({ [id]: e.target.value })} />
    </Field>
  );
  // A model the provider lists keeps the provider's answer for anything not stated here.
  const unstated = data.source === "discovered" || data.source === "override" ? t("web.model_editor.provider_answer") : t("web.model_editor.not_known");
  const capability = (id: "tools" | "images" | "thinking", label: string) => (
    <Field id={id} label={label} error={errors[id]}>
      <Choice id={id} value={draft[id]} disabled={disabled} onChange={(v) => change({ [id]: v as Tri })}
        options={[["unknown", unstated], ["yes", t("web.model_editor.supported")], ["no", t("web.model_editor.not_supported")]]} />
    </Field>
  );
  const fromProvider = data.effort.from === "provider";
  const autoNote = fromProvider && data.effort.support === "levels" ? t("web.model_editor.detected_levels", { levels: data.effort.levels.join(", ") })
    : fromProvider && data.effort.support === "unsupported" ? t("web.model_editor.detected_no_effort")
    : t("web.model_editor.effort_not_known");
  return (
    <div className="cm-editor-groups" data-columns="3">
      <section className="cm-editor-group">
        <h2>{t("web.model_editor.limits")}</h2>
        {text("id", t("web.model_editor.model_id"), data.editing ? t("web.model_editor.id_is_fixed") : t("web.model_editor.id_as_the_provider_names_it"), false, data.editing)}
        {text("contextWindow", t("web.model_editor.context_window"), t("web.model_editor.tokens_or_empty"), true)}
        {text("maxOutput", t("web.model_editor.largest_answer"), t("web.model_editor.tokens_or_empty"), true)}
      </section>
      <section className="cm-editor-group">
        <h2>{t("web.model_editor.capabilities")}</h2>
        {capability("tools", t("web.model_editor.tool_calls"))}
        {capability("images", t("web.model_editor.images"))}
        {capability("thinking", t("web.model_editor.thinking"))}
      </section>
      <section className="cm-editor-group">
        <h2>{t("web.model_editor.effort")}</h2>
        <Field id="effort" label={t("web.model_editor.effort_source")} hint={draft.effort === "auto" ? autoNote : draft.effort === "none" ? t("web.model_editor.effort_none_note") : t("web.model_editor.effort_manual_note")} error={errors["effort"]}>
          <Choice id="effort" value={draft.effort} disabled={disabled} onChange={(v) => change({ effort: v as ModelDraft["effort"] })}
            options={[["auto", t("web.model_editor.effort_auto")], ["none", t("web.model_editor.effort_none")], ["levels", t("web.model_editor.effort_manual")]]} />
        </Field>
        {draft.effort === "levels" ? text("levels", t("web.model_editor.effort_levels"), t("web.model_editor.comma_separated_levels")) : null}
      </section>
    </div>
  );
}
