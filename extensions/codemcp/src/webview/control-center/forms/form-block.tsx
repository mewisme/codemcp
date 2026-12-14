// One form: its fields, then Save and Cancel in a bar that stays reachable at the bottom of the form without covering a field.
import * as React from "react";
import { CircleAlert, CircleCheck, Save, TriangleAlert } from "lucide-react";
import type { ResolvedForm } from "@/ui/forms/types";
import { tr } from "@/lib/i18n";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { FieldRow } from "@/webview/control-center/forms/fields";
import { cancelForm, formsStore, submitForm, useFormsVersion } from "@/webview/control-center/forms/session";

export function FormBlock({ form }: { form: ResolvedForm }) {
  useFormsVersion();
  // Taking the host's description into the draft is idempotent and silent, so it is safe while drawing.
  const d = formsStore.ingest(form);
  const fid = `form-${form.formId}`.replace(/[^A-Za-z0-9_-]/g, "-");
  const shown = form.fields.filter((f) => formsStore.visible(form, f));
  const dirty = formsStore.dirtyIds(form).length > 0;
  const editable = form.fields.some((f) => f.kind !== "readonly" && f.readonlyReason === undefined);
  const canSave = form.canSave && dirty && !d.pending;
  const canCancel = dirty && !d.pending;
  return (
    <section role="group" aria-labelledby={`${fid}-title`} data-form={form.formId} className="@container/form my-4 min-w-0">
      <h3 id={`${fid}-title`} className="mb-1 font-semibold [overflow-wrap:anywhere]">{form.title}</h3>
      {form.description !== undefined ? <p className="my-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{form.description}</p> : null}
      {form.blockedReason !== undefined ? (
        <p className="my-2 flex items-start gap-1.5 rounded-md border border-warning/50 p-2 text-warning [overflow-wrap:anywhere]"><TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" /><span>{form.blockedReason}</span></p>
      ) : null}
      <div>
        {shown.map((f) => <FieldRow key={f.id} form={form} d={d} f={f} />)}
      </div>
      {editable ? (
        <div className="sticky bottom-0 z-10 mt-2 grid gap-2 border-t bg-background py-2">
          {d.formError !== undefined ? <p role="alert" className="m-0 flex items-start gap-1.5 text-xs text-destructive [overflow-wrap:anywhere]"><CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" /><span>{d.formError}</span></p> : null}
          {d.status !== undefined ? (
            <p role="status" className={cn("m-0 flex items-start gap-1.5 text-xs [overflow-wrap:anywhere]", d.status.ok ? "text-success" : "text-destructive")}>
              {d.status.ok ? <CircleCheck aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" /> : <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />}<span>{d.status.text}</span>
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="button" data-key={`save:${form.formId}`} aria-disabled={canSave ? undefined : true} title={!dirty && !d.pending ? tr("No unsaved changes.") : undefined}
              className={cn(!canSave && "opacity-50")} onClick={() => { if (canSave) submitForm(form.formId, "all"); }}>
              {d.pending ? <Spinner /> : <Save aria-hidden="true" />}<span>{d.pending ? tr("Saving…") : tr("Save changes")}</span>
            </Button>
            <Button type="button" variant="secondary" data-key={`cancel:${form.formId}`} aria-disabled={canCancel ? undefined : true} className={cn(!canCancel && "opacity-50")}
              onClick={() => { if (canCancel) cancelForm(form.formId); }}>{tr("Cancel")}</Button>
            {d.conflicts.size > 0 && canSave ? (
              <Button type="button" variant="secondary" data-key={`save-some:${form.formId}`} className="h-auto min-h-7 py-1 whitespace-normal" onClick={() => submitForm(form.formId, "nonConflicting")}>{tr("Save only the fields that did not change elsewhere")}</Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
