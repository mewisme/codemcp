// Shared Grouped Settings Editor for every host-resolved configuration form.
// Drafts, validation, secret storage, confirms and host messages are unchanged.
import * as React from "react";
import { createPortal } from "react-dom";
import { Check, CircleAlert, CircleCheck, TriangleAlert } from "lucide-react";
import type { ResolvedField, ResolvedForm } from "@/ui/forms/types";
import { t } from "@/lib/i18n";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { SaveSlot } from "@/webview/control-center/forms/save-slot";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { FieldRow } from "@/webview/control-center/forms/fields";
import { impactText, shownValue } from "@/webview/control-center/forms/logic";
import { sectionsForForm } from "@/webview/control-center/forms/sections";
import { cancelForm, formsStore, submitForm, useFormsVersion } from "@/webview/control-center/forms/session";

/** How a form is drawn inside Settings: headed by its category, help under each label. */
export interface SettingsView { title: string }

/**
 * One half of a form under a Settings search: the fields being edited (`pinned`, listed above the results) or the others.
 * A field is in exactly one half, and the form's Save and Cancel are with the edited half when there is one.
 */
export interface FormPart { kind: "editing" | "results"; pinned: ReadonlySet<string> }

/** Moves to the first marked field of a form, in page order. */
function focusFirstError(formId: string): void {
  const errors = formsStore.draftOf(formId).errors;
  for (const row of document.querySelectorAll<HTMLElement>(`[data-form="${formId}"] [data-field]`)) {
    if (!((row.dataset["field"] ?? "") in errors)) continue;
    const control = row.querySelector<HTMLElement>(`[aria-invalid="true"]:is(input, textarea, button)`)
      ?? row.querySelector<HTMLElement>(`.cc-field-control-line :is(input, textarea, button:not(.cc-field-reset), [tabindex="0"])`);
    control?.focus();
    return;
  }
}

export function FormBlock({ form, settings, bare, part }: { form: ResolvedForm; settings?: SettingsView; bare?: boolean | undefined; part?: FormPart }) {
  useFormsVersion();
  const slot = React.useContext(SaveSlot);
  // Host snapshot ingestion is idempotent and preserves in-progress edits.
  const d = formsStore.ingest(form);
  const fid = `form-${form.formId}`.replace(/[^A-Za-z0-9_-]/g, "-");
  const jump = d.jump;
  const jumped = React.useRef(jump);
  React.useEffect(() => {
    if (jumped.current === jump) return;
    jumped.current = jump;
    // Typing in the search box is not interrupted by the answer to an earlier save.
    if (!document.activeElement?.closest(".cc-settings-search")) focusFirstError(form.formId);
  }, [jump, form.formId]);
  const editing = part?.kind === "editing";
  const carries = part === undefined || editing || part.pinned.size === 0;
  const listed = formsStore.shown(form);
  const shown = part === undefined ? listed : listed.filter((f) => part.pinned.has(f.id) === editing);
  // The edited fields need no section cards of their own: each one says which category it belongs to.
  const sections = !editing ? sectionsForForm(form, shown) : shown.length > 0 ? [{ id: "editing", title: undefined, description: undefined, fields: shown }] : [];
  const errorCount = listed.filter((f) => d.errors[f.id] !== undefined).length;
  const blocked = formsStore.blocked(form);
  const dirty = formsStore.dirtyIds(form).length > 0;
  const editable = form.fields.some((f) => f.kind !== "readonly" && f.readonlyReason === undefined);
  const savable = formsStore.savable(form).length > 0;
  const canSave = form.canSave && savable && !d.pending;
  const canCancel = dirty && !d.pending;
  const impacts = new Set(shown.filter((f) => f.kind !== "readonly").map((f) => f.impact));
  const sharedImpact = impacts.size === 1 ? impactText(shown.find((f) => f.kind !== "readonly")!.impact) : undefined;

  // While browsing Settings the actions are in the page heading; under a search they stay with their fields.
  const inSlot = settings !== undefined && slot !== null && part === undefined;
  const actions = carries && editable && (dirty || d.pending) ? (
    <div className="cc-form-actions" data-dirty-actions>
      {d.formError ? <p role="alert" className="cc-settings-feedback text-destructive"><CircleAlert aria-hidden="true" className="size-4 shrink-0" /><span>{d.formError}</span></p> : null}
      {d.status ? (
        <p role="status" className={cn("cc-settings-feedback", d.status.ok ? "text-success" : "text-destructive")}>
          {d.status.ok ? <CircleCheck aria-hidden="true" className="size-4 shrink-0" /> : <CircleAlert aria-hidden="true" className="size-4 shrink-0" />}
          <span>{d.status.text}</span>
        </p>
      ) : null}
      {dirty && !savable && !d.pending ? <p role="status" className="cc-settings-feedback text-muted-foreground">{t("web.forms.form_block.hidden_edit_kept")}</p> : null}
      <div className="cc-settings-action-row">
        {inSlot ? <span className="cc-form-actions-title">{settings?.title}</span> : null}
        {errorCount > 0 ? (
          <span role="status">
            <Button type="button" variant="link" className="text-destructive" data-key={`errors:${form.formId}`} onClick={() => focusFirstError(form.formId)}>
              {t("web.forms.form_block.errors", { count: errorCount })}
            </Button>
          </span>
        ) : null}
        {d.conflicts.size > 0 && canSave ? (
          <Button type="button" variant="secondary" data-key={`save-some:${form.formId}`} className="max-w-full"
            onClick={() => submitForm(form.formId, "nonConflicting")}>{t("web.legacy.forms.save_only_the_fields_that_did")}</Button>
        ) : null}
        <Button type="button" variant="ghost" data-key={`cancel:${form.formId}`}
          aria-disabled={canCancel ? undefined : true} className={cn(!canCancel && "opacity-50")}
          onClick={() => { if (canCancel) cancelForm(form.formId); }}>{t("web.legacy.forms.cancel")}</Button>
        <Button type="button" data-key={`save:${form.formId}`} aria-disabled={canSave && !blocked ? undefined : true}
          className={cn((!canSave || blocked) && "opacity-50")}
          onClick={() => { if (canSave) submitForm(form.formId, "all"); }}>
          {d.pending ? <Spinner /> : <Check aria-hidden="true" />}
          <span>{d.pending ? t("web.legacy.forms.saving") : t("web.legacy.forms.save_changes")}</span>
        </Button>
      </div>
    </div>
  ) : null;

  /** Under an edited Settings field: what is stored now, the allowed range, and (away from the form's heading) when it applies. */
  const noteFor = (f: ResolvedField): { note?: string } => {
    if (settings === undefined || f.kind === "readonly" || !formsStore.dirtyField(form.formId, f)) return {};
    const parts = [
      ...(f.kind === "number" && f.value !== undefined ? [t("web.forms.form_block.saved_value", { value: shownValue(f.value) })] : []),
      ...(f.kind === "number" && f.min !== undefined && f.max !== undefined ? [t("web.forms.form_block.valid_range", { from: f.min, to: f.max })] : []),
      ...(editing ? [impactText(f.impact)] : []),
    ];
    return parts.length > 0 ? { note: parts.join(" · ") } : {};
  };

  if (part !== undefined && shown.length === 0 && actions === null) return null;

  return (
    <section role="group" {...(bare === true || part !== undefined ? { "aria-label": settings?.title ?? form.title } : { "aria-labelledby": `${fid}-title` })} data-form={form.formId} className="@container/form cc-settings-editor">
      {bare === true || editing || (part !== undefined && !sharedImpact && !form.description) ? null : (
        <header className="cc-settings-editor-heading">
          <div className="cc-settings-editor-heading-line">
            {/* Search results are already headed by their category. */}
            {part === undefined ? <h3 id={`${fid}-title`}>{settings?.title ?? form.title}</h3> : null}
            {sharedImpact ? <span className="cc-settings-impact">{sharedImpact}</span> : null}
          </div>
          {form.description ? <p>{form.description}</p> : null}
        </header>
      )}

      {form.blockedReason && (part === undefined || editing || part.pinned.size === 0) ? (
        <p role="alert" className="cc-settings-blocked">
          <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
          <span>{form.blockedReason}</span>
        </p>
      ) : null}

      {inSlot ? (actions ? createPortal(actions, slot) : null) : part === undefined ? actions : null}

      <div className="cc-settings-sections">
        {sections.map((section) => {
          const headingId = `${fid}-${section.id}-title`;
          return (
            <Card key={section.id} size="sm" data-settings-section={section.id}
              role="region" aria-labelledby={section.title ? headingId : undefined}
              aria-label={section.title ? undefined : form.title} className="cc-settings-section">
              {section.title ? (
                <CardHeader className="cc-settings-section-heading">
                  <CardTitle><h4 id={headingId}>{section.title}</h4></CardTitle>
                  {section.description ? <CardDescription>{section.description}</CardDescription> : null}
                </CardHeader>
              ) : null}
              <CardContent className="cc-settings-section-fields">
                {section.fields.map((f) => <FieldRow key={f.id} form={form} d={d} f={f} describe={settings !== undefined}
                  {...(editing && settings ? { path: settings.title } : {})} {...noteFor(f)} />)}
              </CardContent>
            </Card>
          );
        })}
      </div>

      {part !== undefined ? actions : null}

      {carries && !actions && d.status && !dirty ? (
        <p role="status" className={cn("cc-settings-feedback cc-settings-saved", d.status.ok ? "text-success" : "text-destructive")}>{d.status.text}</p>
      ) : null}
    </section>
  );
}