// One field of a form: its label, control, help, origin, impact and the states the host reports (invalid, read-only, conflict).
// Controls are controlled by the draft store, keyed by field id, so a host refresh never remounts an input or cuts an IME composition.
import * as React from "react";
import { CircleAlert, FolderOpen, Info, Minus, Plus, RotateCcw, TriangleAlert, X } from "lucide-react";
import type { FieldValue, ResolvedField, ResolvedForm } from "@/ui/forms/types";
import { t } from "@/lib/i18n";
import { cn } from "cn";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SegmentedControl } from "@/components/app/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { fieldText, impactText, sameValue, shownValue, splitEntries, type Draft } from "@/webview/control-center/forms/logic";
import { send } from "@/lib/bridge";
import { onFormPicked } from "@/lib/host-state";
import { formsStore, repairField, submitForm } from "@/webview/control-center/forms/session";

interface ControlProps { form: ResolvedForm; d: Draft; f: ResolvedField; id: string; desc: string | undefined; disabled: boolean }

const safeId = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "-");
const composing = (e: React.KeyboardEvent): boolean => e.nativeEvent.isComposing || e.keyCode === 229;

function onEnterSave(form: ResolvedForm) {
  return (e: React.KeyboardEvent): void => {
    if (e.key === "Enter" && !composing(e)) { e.preventDefault(); submitForm(form.formId, "all"); }
  };
}

/** Removable entries plus an input that adds one on Enter (or when it loses focus). Pasted lines become entries. */
function TagsControl({ form, d, f, id, desc, disabled }: ControlProps) {
  const current = formsStore.current(d, f);
  const items = Array.isArray(current) ? current : [];
  const limit = f.maxItems ?? 100;
  const [text, setText] = React.useState("");
  const commit = (source: string): void => {
    const added = splitEntries(source).filter((x) => !items.includes(x));
    setText("");
    if (added.length === 0) return;
    const next = [...items, ...added];
    if (next.length > limit) { formsStore.setBad(form.formId, f, next.join("\n"), t("web.legacy.forms.at_most_entries", { limit })); return; }
    formsStore.setValue(form.formId, f, next);
  };
  const remove = (item: string): void => formsStore.setValue(form.formId, f, items.filter((x) => x !== item));
  return (
    <div className="grid gap-2">
      {items.length > 0 ? (
        <ul aria-labelledby={`${id}-label`} className="m-0 flex list-none flex-wrap gap-1.5 p-0">
          {items.map((item) => (
            <li key={item} className="max-w-full">
              <Badge variant="secondary" className="h-auto max-w-full gap-1 py-0.5 pr-0.5 text-xs whitespace-normal">
                <span className="[overflow-wrap:anywhere]">{item}</span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button type="button" disabled={disabled} data-key={`tag-remove:${form.formId}:${f.id}:${item}`} aria-label={t("web.forms.fields.remove_item", { item })}
                      className="rounded-full p-0.5 hover:bg-foreground/10 disabled:opacity-50" onClick={() => remove(item)}>
                      <X aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{t("web.forms.fields.remove_item", { item })}</TooltipContent>
                </Tooltip>
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
      <Input id={id} data-key={`field:${form.formId}:${f.id}`} value={text} disabled={disabled} autoComplete="off" spellCheck={false} aria-describedby={desc}
        aria-invalid={d.errors[f.id] !== undefined ? true : undefined} placeholder={f.placeholder ?? t("web.forms.fields.type_an_entry_and_press_enter")}
        onChange={(e) => { const v = e.currentTarget.value; if (v.includes("\n")) commit(v); else setText(v); }}
        onKeyDown={(e) => { if (e.key === "Enter" && !composing(e)) { e.preventDefault(); if (text.trim() !== "") commit(text); else submitForm(form.formId, "all"); } }}
        onBlur={() => { if (text.trim() !== "") commit(text); }} />
    </div>
  );
}

/** A path field: the text input plus a button that opens the editor's dialog; the dialog's choice lands in the same draft. */
function PathControl({ form, d, f, id, desc, disabled }: ControlProps) {
  const current = formsStore.current(d, f);
  React.useEffect(() => onFormPicked((p) => {
    if (p.formId === form.formId && p.fieldId === f.id) formsStore.setValue(form.formId, f, p.value, p.value);
  }), [form.formId, f]);
  const label = f.pick === "folder" ? t("web.forms.fields.choose_folder", { label: f.label }) : t("web.forms.fields.choose_file", { label: f.label });
  return (
    <div className="flex w-full items-stretch gap-1.5">
      <Input id={id} data-key={`field:${form.formId}:${f.id}`} className="cc-field-input flex-1" type="text" autoComplete="off" spellCheck={false} value={d.raw[f.id] ?? fieldText(current)} disabled={disabled} aria-describedby={desc} aria-invalid={d.errors[f.id] !== undefined ? true : undefined}
        {...(f.placeholder !== undefined ? { placeholder: f.placeholder } : {})} {...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {})}
        onChange={(e) => formsStore.setValue(form.formId, f, e.currentTarget.value, e.currentTarget.value)} onKeyDown={onEnterSave(form)} />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button type="button" size="icon-sm" variant="outline" className="h-auto w-[2.375rem] self-stretch shrink-0" disabled={disabled} data-key={`pick:${form.formId}:${f.id}`} aria-label={label}
            onClick={() => send({ type: "form.pick", formId: form.formId, fieldId: f.id })}><FolderOpen className="size-4" aria-hidden="true" /></Button>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </div>
  );
}

/** A choice of two or three is drawn as a segmented control, under its description. */
const segmented = (f: ResolvedField): boolean => f.kind === "select" && (f.options?.length ?? 0) >= 2 && (f.options?.length ?? 0) <= 3;

function Control(p: ControlProps) {
  const { form, d, f, id, desc, disabled } = p;
  const formId = form.formId;
  const key = `field:${formId}:${f.id}`;
  const current = formsStore.current(d, f);
  const invalid = d.errors[f.id] !== undefined ? true : undefined;
  switch (f.kind) {
    case "boolean":
      return <Switch id={id} data-key={key} className="cc-field-switch" checked={current === true} disabled={disabled} aria-describedby={desc} aria-invalid={invalid} onCheckedChange={(v) => formsStore.setValue(formId, f, v)} />;
    case "select": {
      const options = f.options ?? [];
      const value = typeof current === "string" ? current : "";
      if (segmented(f)) {
        return (
          <SegmentedControl id={id} value={value} disabled={disabled} className="cc-form-segmented" selectKey={key}
            options={options.map((o) => ({ value: o.value, label: o.label, key: `${key}:${o.value}` }))}
            aria-labelledby={`${id}-label`} aria-describedby={desc} aria-invalid={invalid}
            onChange={(v) => formsStore.setValue(formId, f, v)} />
        );
      }
      return (
        <Select value={value} disabled={disabled} onValueChange={(v) => formsStore.setValue(formId, f, v)}>
          <SelectTrigger id={id} data-key={key} className="cc-field-select" aria-describedby={desc} aria-invalid={invalid}><SelectValue /></SelectTrigger>
          <SelectContent>{options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
        </Select>
      );
    }
    case "multiselect": {
      const picked = new Set(Array.isArray(current) ? current : []);
      return (
        <div role="group" aria-labelledby={`${id}-label`} aria-describedby={desc} className="grid gap-2">
          {(f.options ?? []).map((o) => (
            <div key={o.value} className="flex items-center gap-2">
              <Checkbox id={`${id}-${safeId(o.value)}`} data-key={`${key}:${o.value}`} checked={picked.has(o.value)} disabled={disabled}
                onCheckedChange={(on) => {
                  const next = new Set(picked);
                  if (on === true) next.add(o.value); else next.delete(o.value);
                  formsStore.setValue(formId, f, (f.options ?? []).map((x) => x.value).filter((v) => next.has(v)));
                }} />
              <Label htmlFor={`${id}-${safeId(o.value)}`} className="font-normal">{o.label}</Label>
            </div>
          ))}
        </div>
      );
    }
    case "number": {
      const step = f.integer === true && f.min !== undefined && f.max !== undefined ? (f.step ?? (f.max - f.min <= 64 ? 1 : undefined)) : undefined;
      const stepped = step !== undefined;
      const numeric = typeof current === "number" ? current : undefined;
      const adjust = (delta: number): void => {
        if (numeric === undefined || disabled) return;
        const value = Math.min(f.max ?? numeric, Math.max(f.min ?? numeric, numeric + delta * (step ?? 1)));
        if (value !== numeric) formsStore.setValue(formId, f, value, String(value));
      };
      return (
        <div role="group" aria-label={f.label} className={cn("cc-number-control", stepped && "cc-number-stepper")}>
          {stepped ? (
            <Button type="button" size="icon-sm" variant="outline" aria-label={t("web.forms.fields.decrease", { label: f.label })}
              disabled={disabled || numeric === undefined || numeric <= (f.min ?? numeric)}
              onClick={() => adjust(-1)}><Minus aria-hidden="true" /></Button>
          ) : null}
          <Input id={id} data-key={key} className="cc-field-input cc-field-number" type="number" inputMode="numeric"
            value={d.raw[f.id] ?? fieldText(current)} disabled={disabled} aria-describedby={desc} aria-invalid={invalid}
            {...(f.min !== undefined ? { min: f.min } : {})} {...(f.max !== undefined ? { max: f.max } : {})}
            step={f.integer === true ? 1 : "any"}
            onChange={(e) => {
              const raw = e.currentTarget.value;
              const n = e.currentTarget.valueAsNumber;
              if (raw.trim() === "" || !Number.isFinite(n)) formsStore.setBad(formId, f, raw, t("web.legacy.forms.enter_a_number"));
              else formsStore.setValue(formId, f, n, raw);
            }}
            onKeyDown={onEnterSave(form)} />
          {stepped ? (
            <Button type="button" size="icon-sm" variant="outline" aria-label={t("web.forms.fields.increase", { label: f.label })}
              disabled={disabled || numeric === undefined || numeric >= (f.max ?? numeric)}
              onClick={() => adjust(1)}><Plus aria-hidden="true" /></Button>
          ) : null}
        </div>
      );
    }
    case "tags": return <TagsControl {...p} />;
    case "textarea":
      return (
        <Textarea id={id} data-key={key} rows={4} spellCheck={false} value={d.raw[f.id] ?? fieldText(current)} disabled={disabled} aria-describedby={desc} aria-invalid={invalid}
          {...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {})} onChange={(e) => formsStore.setValue(formId, f, e.currentTarget.value, e.currentTarget.value)} />
      );
    case "readonly":
      return <span id={id} className="[overflow-wrap:anywhere]">{fieldText(f.value) === "" ? t("web.legacy.forms.not_set") : fieldText(f.value)}</span>;
    case "text": case "url":
      return f.pick !== undefined ? <PathControl {...p} /> : (
        <Input id={id} data-key={key} className="cc-field-input" style={{ width: "100%" }} type={f.kind === "url" ? "url" : "text"} autoComplete="off" spellCheck={false} value={d.raw[f.id] ?? fieldText(current)} disabled={disabled} aria-describedby={desc} aria-invalid={invalid}
          {...(f.placeholder !== undefined ? { placeholder: f.placeholder } : {})} {...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {})}
          onChange={(e) => formsStore.setValue(formId, f, e.currentTarget.value, e.currentTarget.value)} onKeyDown={onEnterSave(form)} />
      );
  }
}

function Conflict({ form, f }: { form: ResolvedForm; f: ResolvedField }) {
  return (
    <div role="group" aria-label={t("web.legacy.forms.changed_elsewhere", { label: f.label })} className="grid gap-2 rounded-md border border-warning/50 p-2">
      <p className="m-0 flex items-start gap-1.5 text-xs text-warning [overflow-wrap:anywhere]">
        <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <span>{t("web.legacy.forms.this_changed_elsewhere_now", { now: shownValue(f.value) })}</span>
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="secondary" data-key={`conflict-new:${form.formId}:${f.id}`} onClick={() => formsStore.useNewValue(form.formId, f)}>{t("web.legacy.forms.use_the_new_value")}</Button>
        <Button type="button" size="sm" variant="secondary" data-key={`conflict-keep:${form.formId}:${f.id}`} onClick={() => formsStore.keepMine(form.formId, f)}>{t("web.legacy.forms.keep_mine")}</Button>
      </div>
    </div>
  );
}

export function FieldRow({ form, d, f, describe, path, note }: { form: ResolvedForm; d: Draft; f: ResolvedField; /** Help is written under the label. */ describe?: boolean; path?: string; /** A line under the label about why the field is listed. */ note?: string }) {
  const formId = form.formId;
  const id = safeId(`ff-${formId}-${f.id}`);
  const err = d.errors[f.id];
  const errId = err ? `${id}-err` : undefined;
  const help = describe === true ? f.help : undefined;
  const helpId = help ? `${id}-help` : undefined;
  const disabled = f.readonlyReason !== undefined || d.pending;
  const dirty = formsStore.dirtyField(formId, f);
  const editedId = dirty ? `${id}-edited` : undefined;
  const invalidId = f.invalid ? `${id}-invalid` : undefined;
  const desc = [errId, invalidId, helpId, editedId].filter(Boolean).join(" ");
  const isSwitch = f.kind === "boolean";
  const grouped = f.kind === "multiselect" || f.kind === "tags" || segmented(f);
  const labelFor = f.kind === "readonly" || grouped ? undefined : id;
  const writable = f.kind !== "readonly" && f.readonlyReason === undefined && f.defaultValue !== undefined;
  // A stored value that was not used is repaired at once, on this click only; an edit of the field is saved as usual.
  const canRepair = writable && f.invalid !== undefined && !dirty && form.canSave;
  const canReset = !canRepair && writable && !sameValue(formsStore.current(d, f), f.defaultValue) && !d.pending;
  // The repair button leaves with the warning: the field's control takes the focus it held.
  const repairing = React.useRef(false);
  React.useLayoutEffect(() => {
    if (!repairing.current || f.invalid !== undefined) return;
    repairing.current = false;
    if (document.activeElement === null || document.activeElement === document.body) document.getElementById(id)?.focus({ preventScroll: true });
  }, [f.invalid, id]);
  // The explanation lives in the info card beside the label (help, effect, default, source); nothing repeats it under the label.
  const metadata = f.defaultValue !== undefined || f.origin !== undefined || f.help !== undefined;
  const reset = canRepair ? (
    <Button type="button" size="sm" variant="ghost" data-key={`reset:${formId}:${f.id}`} className="cc-field-repair"
      aria-disabled={d.pending ? true : undefined} aria-describedby={invalidId}
      onClick={() => { repairing.current = true; repairField(formId, f.id); }}>
      <RotateCcw aria-hidden="true" />{t("web.forms.fields.reset")}
    </Button>
  ) : canReset ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" size="icon-sm" variant="ghost" data-key={`reset:${formId}:${f.id}`}
          aria-label={t("web.legacy.forms.reset_to_default")} className="cc-field-reset"
          onClick={() => formsStore.resetToDefault(formId, f)}><RotateCcw aria-hidden="true" /></Button>
      </TooltipTrigger>
      <TooltipContent>{t("web.legacy.forms.reset_to_default")}</TooltipContent>
    </Tooltip>
  ) : null;

  return (
    <div data-field={f.id} data-kind={f.kind} data-dirty={dirty ? "true" : undefined} data-segmented={segmented(f) || undefined}
      className={cn("cc-field-row", f.showWhen && "cc-field-conditional")}>
      <div className="cc-setting-copy">
        {path ? <span className="cc-setting-path">{path}</span> : null}
        {/* Inline flow: the label ends in padding the info button is pulled back over, so it stays with the last word. */}
        <div className="cc-setting-label-line">
          <FieldLabel id={`${id}-label`} {...(labelFor ? { htmlFor: labelFor } : {})}>{f.label}</FieldLabel>
          {metadata ? (
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon-xs" type="button" className="cc-setting-info"
                  aria-label={t("web.forms.fields.details_for", { label: f.label })}><Info aria-hidden="true" /></Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="cc-setting-info-popover">
                <p className="m-0 font-semibold">{f.label}</p>
                {f.help && !help ? <p className="m-0 [overflow-wrap:anywhere]">{f.help}</p> : null}
                <dl className="cc-setting-metadata">
                  {f.kind !== "readonly" ? <div><dt>{t("web.forms.fields.effect")}</dt><dd>{impactText(f.impact)}</dd></div> : null}
                  {f.defaultValue !== undefined ? <div><dt>{t("web.forms.fields.default")}</dt><dd>{shownValue(f.defaultValue)}</dd></div> : null}
                  {f.origin ? <div><dt>{t("web.forms.fields.source")}</dt><dd>{f.origin}</dd></div> : null}
                </dl>
              </PopoverContent>
            </Popover>
          ) : null}
          {dirty ? <span id={editedId} className="cc-setting-edited">{t("web.legacy.forms.edited")}</span> : null}
        </div>
        {help ? <p id={helpId} className="cc-setting-help">{help}</p> : null}
        {note ? <p className="cc-setting-help">{note}</p> : null}
      </div>

      <div className={cn("cc-field-controls", isSwitch && "cc-field-controls-switch")}>
        <div className="cc-field-control-line">
          {/* Reset sits immediately before a switch, and after any other control. */}
          {isSwitch ? reset : null}
          <Control form={form} d={d} f={f} id={id} desc={desc} disabled={disabled} />
          {isSwitch ? null : reset}
        </div>
        {f.readonlyReason ? <p className="cc-setting-validation text-muted-foreground">{f.readonlyReason}</p> : null}
        {err ? <p id={errId} role="alert" className="cc-setting-validation text-destructive"><CircleAlert aria-hidden="true" className="size-4 shrink-0" />{err}</p> : null}
        {d.conflicts.has(f.id) ? <Conflict form={form} f={f} /> : null}
      </div>
      {f.invalid ? (
        <div id={invalidId} role="status" className="cc-field-invalid">
          <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />
          <p className="m-0 min-w-0">
            <strong>{t("web.forms.fields.invalid_title")}</strong>
            <span>{canRepair ? `${f.invalid} ${t("web.forms.fields.invalid_choose_reset")}` : f.invalid}</span>
          </p>
        </div>
      ) : null}
    </div>
  );
}

export type { FieldValue };