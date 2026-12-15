// Shared Grouped Settings Editor for every host-resolved configuration form.
// Drafts, validation, secret storage, confirms and host messages are unchanged.
import * as React from "react";
import { CircleAlert, CircleCheck, Save, TriangleAlert } from "lucide-react";
import type { ResolvedForm } from "@/ui/forms/types";
import { t } from "@/lib/i18n";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { FieldRow } from "@/webview/control-center/forms/fields";
import { impactText } from "@/webview/control-center/forms/logic";
import { sectionsForForm } from "@/webview/control-center/forms/sections";
import { cancelForm, formsStore, submitForm, useFormsVersion } from "@/webview/control-center/forms/session";

export function FormBlock({ form }: { form: ResolvedForm }) {
  useFormsVersion();
  // Host snapshot ingestion is idempotent and preserves in-progress edits.
  const d = formsStore.ingest(form);
  const fid = `form-${form.formId}`.replace(/[^A-Za-z0-9_-]/g, "-");
  const shown = form.fields.filter((f) => formsStore.visible(form, f));
  const sections = sectionsForForm(form, shown);
  const dirty = formsStore.dirtyIds(form).length > 0;
  const editable = form.fields.some((f) => f.kind !== "readonly" && f.readonlyReason === undefined);
  const canSave = form.canSave && dirty && !d.pending;
  const canCancel = dirty && !d.pending;
  const impacts = new Set(shown.filter((f) => f.kind !== "readonly").map((f) => f.impact));
  const sharedImpact = impacts.size === 1 ? impactText(shown.find((f) => f.kind !== "readonly")!.impact) : undefined;

  return (
    <section role="group" aria-labelledby={`${fid}-title`} data-form={form.formId} className="@container/form cc-settings-editor">
      <header className="cc-settings-editor-heading">
        <div className="cc-settings-editor-heading-line">
          <h3 id={`${fid}-title`}>{form.title}</h3>
          {sharedImpact ? <span className="cc-settings-impact">{sharedImpact}</span> : null}
        </div>
        {form.description ? <p>{form.description}</p> : null}
      </header>

      {form.blockedReason ? (
        <p role="alert" className="cc-settings-blocked">
          <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
          <span>{form.blockedReason}</span>
        </p>
      ) : null}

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
                {section.fields.map((f) => <FieldRow key={f.id} form={form} d={d} f={f} />)}
              </CardContent>
            </Card>
          );
        })}
      </div>

      {editable && (dirty || d.pending) ? (
        <div className="cc-form-actions" data-dirty-actions>
          {d.formError ? <p role="alert" className="cc-settings-feedback text-destructive"><CircleAlert aria-hidden="true" className="size-4 shrink-0" /><span>{d.formError}</span></p> : null}
          {d.status ? (
            <p role="status" className={cn("cc-settings-feedback", d.status.ok ? "text-success" : "text-destructive")}>
              {d.status.ok ? <CircleCheck aria-hidden="true" className="size-4 shrink-0" /> : <CircleAlert aria-hidden="true" className="size-4 shrink-0" />}
              <span>{d.status.text}</span>
            </p>
          ) : null}
          <div className="cc-settings-action-row">
            <ButtonGroup>
              <Button type="button" data-key={`save:${form.formId}`} aria-disabled={canSave ? undefined : true}
                className={cn(!canSave && "opacity-50")}
                onClick={() => { if (canSave) submitForm(form.formId, "all"); }}>
                {d.pending ? <Spinner /> : <Save aria-hidden="true" />}
                <span>{d.pending ? t("web.legacy.forms.saving") : t("web.legacy.forms.save_changes")}</span>
              </Button>
              <Button type="button" variant="secondary" data-key={`cancel:${form.formId}`}
                aria-disabled={canCancel ? undefined : true} className={cn(!canCancel && "opacity-50")}
                onClick={() => { if (canCancel) cancelForm(form.formId); }}>{t("web.legacy.forms.cancel")}</Button>
            </ButtonGroup>
            {d.conflicts.size > 0 && canSave ? (
              <Button type="button" variant="secondary" data-key={`save-some:${form.formId}`} className="max-w-full"
                onClick={() => submitForm(form.formId, "nonConflicting")}>{t("web.legacy.forms.save_only_the_fields_that_did")}</Button>
            ) : null}
          </div>
        </div>
      ) : d.status && !dirty ? (
        <p role="status" className={cn("cc-settings-feedback cc-settings-saved", d.status.ok ? "text-success" : "text-destructive")}>{d.status.text}</p>
      ) : null}
    </section>
  );
}