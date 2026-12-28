// Shared Grouped Settings Editor for every host-resolved configuration form.
// Drafts, validation, secret storage, confirms and host messages are unchanged.
import * as React from "react";
import { createPortal } from "react-dom";
import { Check, CircleAlert, CircleCheck, TriangleAlert } from "lucide-react";
import type { ResolvedForm } from "@/ui/forms/types";
import { t } from "@/lib/i18n";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { SaveSlot } from "@/webview/control-center/forms/save-slot";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { FieldRow } from "@/webview/control-center/forms/fields";
import { impactText } from "@/webview/control-center/forms/logic";
import { sectionsForForm } from "@/webview/control-center/forms/sections";
import { cancelForm, formsStore, submitForm, useFormsVersion } from "@/webview/control-center/forms/session";

/** How a form is drawn inside Settings: headed by its category, help under each label, and (in search results) the path to each field. */
export interface SettingsView { title: string; path?: boolean }

export function FormBlock({ form, settings, bare }: { form: ResolvedForm; settings?: SettingsView; bare?: boolean | undefined }) {
  useFormsVersion();
  const slot = React.useContext(SaveSlot);
  // Host snapshot ingestion is idempotent and preserves in-progress edits.
  const d = formsStore.ingest(form);
  const fid = `form-${form.formId}`.replace(/[^A-Za-z0-9_-]/g, "-");
  const shown = formsStore.shown(form);
  const sections = sectionsForForm(form, shown);
  const dirty = formsStore.dirtyIds(form).length > 0;
  const editable = form.fields.some((f) => f.kind !== "readonly" && f.readonlyReason === undefined);
  const savable = formsStore.savable(form).length > 0;
  const canSave = form.canSave && savable && !d.pending;
  const canCancel = dirty && !d.pending;
  const impacts = new Set(shown.filter((f) => f.kind !== "readonly").map((f) => f.impact));
  const sharedImpact = impacts.size === 1 ? impactText(shown.find((f) => f.kind !== "readonly")!.impact) : undefined;

  const actions = editable && (dirty || d.pending) ? (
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
        {settings && slot ? <span className="cc-form-actions-title">{settings.title}</span> : null}
        {d.conflicts.size > 0 && canSave ? (
          <Button type="button" variant="secondary" data-key={`save-some:${form.formId}`} className="max-w-full"
            onClick={() => submitForm(form.formId, "nonConflicting")}>{t("web.legacy.forms.save_only_the_fields_that_did")}</Button>
        ) : null}
        <Button type="button" variant="ghost" data-key={`cancel:${form.formId}`}
          aria-disabled={canCancel ? undefined : true} className={cn(!canCancel && "opacity-50")}
          onClick={() => { if (canCancel) cancelForm(form.formId); }}>{t("web.legacy.forms.cancel")}</Button>
        <Button type="button" data-key={`save:${form.formId}`} aria-disabled={canSave ? undefined : true}
          className={cn(!canSave && "opacity-50")}
          onClick={() => { if (canSave) submitForm(form.formId, "all"); }}>
          {d.pending ? <Spinner /> : <Check aria-hidden="true" />}
          <span>{d.pending ? t("web.legacy.forms.saving") : t("web.legacy.forms.save_changes")}</span>
        </Button>
      </div>
    </div>
  ) : null;

  return (
    <section role="group" {...(bare === true ? { "aria-label": form.title } : { "aria-labelledby": `${fid}-title` })} data-form={form.formId} className="@container/form cc-settings-editor">
      {bare === true ? null : (
        <header className="cc-settings-editor-heading">
          <div className="cc-settings-editor-heading-line">
            <h3 id={`${fid}-title`}>{settings?.title ?? form.title}</h3>
            {sharedImpact ? <span className="cc-settings-impact">{sharedImpact}</span> : null}
          </div>
          {form.description ? <p>{form.description}</p> : null}
        </header>
      )}

      {form.blockedReason ? (
        <p role="alert" className="cc-settings-blocked">
          <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
          <span>{form.blockedReason}</span>
        </p>
      ) : null}

      {settings && slot ? (actions ? createPortal(actions, slot) : null) : actions}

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
                  {...(settings?.path === true ? { path: section.title ? `${settings.title} › ${section.title}` : settings.title } : {})} />)}
              </CardContent>
            </Card>
          );
        })}
      </div>

      {!actions && d.status && !dirty ? (
        <p role="status" className={cn("cc-settings-feedback cc-settings-saved", d.status.ok ? "text-success" : "text-destructive")}>{d.status.text}</p>
      ) : null}
    </section>
  );
}