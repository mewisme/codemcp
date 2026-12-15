// One field of a form: its label, control, help, origin, impact and the states the host reports (invalid, read-only, conflict).
// Controls are controlled by the draft store, keyed by field id, so a host refresh never remounts an input or cuts an IME composition.
import * as React from "react";
import { CircleAlert, RotateCcw, Trash2, TriangleAlert, Undo2, X } from "lucide-react";
import type { FieldValue, ResolvedField, ResolvedForm } from "@/ui/forms/types";
import { tr } from "@/lib/i18n";
import { cn } from "cn";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { fieldText, impactText, sameValue, shownValue, splitEntries, type Draft } from "@/webview/control-center/forms/logic";
import { formsStore, submitForm } from "@/webview/control-center/forms/session";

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
    if (next.length > limit) { formsStore.setBad(form.formId, f, next.join("\n"), tr("At most {0} entries.", limit)); return; }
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
                    <button type="button" disabled={disabled} data-key={`tag-remove:${form.formId}:${f.id}:${item}`} aria-label={tr("Remove {0}", item)}
                      className="rounded-full p-0.5 hover:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50" onClick={() => remove(item)}>
                      <X aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{tr("Remove {0}", item)}</TooltipContent>
                </Tooltip>
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
      <Input id={id} data-key={`field:${form.formId}:${f.id}`} value={text} disabled={disabled} autoComplete="off" spellCheck={false} aria-describedby={desc}
        aria-invalid={d.errors[f.id] !== undefined ? true : undefined} placeholder={f.placeholder ?? tr("Type an entry and press Enter")}
        onChange={(e) => { const v = e.currentTarget.value; if (v.includes("\n")) commit(v); else setText(v); }}
        onKeyDown={(e) => { if (e.key === "Enter" && !composing(e)) { e.preventDefault(); if (text.trim() !== "") commit(text); else submitForm(form.formId, "all"); } }}
        onBlur={() => { if (text.trim() !== "") commit(text); }} />
    </div>
  );
}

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
      if (options.length >= 2 && options.length <= 3) {
        return (
          <RadioGroup id={id} value={value} disabled={disabled} aria-labelledby={`${id}-label`} aria-describedby={desc} onValueChange={(v) => formsStore.setValue(formId, f, v)} className="flex flex-wrap gap-x-4 gap-y-2">
            {options.map((o, i) => (
              <div key={o.value} className="flex items-center gap-2">
                <RadioGroupItem value={o.value} id={`${id}-choice-${i}`} data-key={`${key}:${o.value}`} />
                <Label htmlFor={`${id}-choice-${i}`} className="font-normal">{o.label}</Label>
              </div>
            ))}
          </RadioGroup>
        );
      }
      return (
        <Select value={value} disabled={disabled} onValueChange={(v) => formsStore.setValue(formId, f, v)}>
          <SelectTrigger id={id} data-key={key} className="w-full" aria-describedby={desc} aria-invalid={invalid}><SelectValue /></SelectTrigger>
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
    case "number":
      return (
        <Input id={id} data-key={key} className="cc-field-input cc-field-number" type="number" inputMode="numeric" value={d.raw[f.id] ?? fieldText(current)} disabled={disabled} aria-describedby={desc} aria-invalid={invalid}
          {...(f.min !== undefined ? { min: f.min } : {})} {...(f.max !== undefined ? { max: f.max } : {})} step={f.integer === true ? 1 : "any"}
          onChange={(e) => {
            const raw = e.currentTarget.value;
            const n = e.currentTarget.valueAsNumber;
            if (raw.trim() === "" || !Number.isFinite(n)) formsStore.setBad(formId, f, raw, tr("Enter a number."));
            else formsStore.setValue(formId, f, n, raw);
          }}
          onKeyDown={onEnterSave(form)} />
      );
    case "tags": return <TagsControl {...p} />;
    case "textarea":
      return (
        <Textarea id={id} data-key={key} rows={4} spellCheck={false} value={d.raw[f.id] ?? fieldText(current)} disabled={disabled} aria-describedby={desc} aria-invalid={invalid}
          {...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {})} onChange={(e) => formsStore.setValue(formId, f, e.currentTarget.value, e.currentTarget.value)} />
      );
    case "secret":
      return (
        <Input id={id} data-key={key} className="cc-field-input" style={{ width: `min(100%, max(16rem, ${Math.min(66, Math.max(26, (f.placeholder ?? "").length))}ch))` }} type="password" autoComplete="new-password" spellCheck={false} value={formsStore.secretOf(formId, f.id)} disabled={disabled} aria-describedby={desc} aria-invalid={invalid}
          placeholder={f.secret?.configured === true ? tr("Enter a new value to replace the stored one") : tr("Enter the value to store")}
          {...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {})} onChange={(e) => formsStore.setSecret(formId, f, e.currentTarget.value)} onKeyDown={onEnterSave(form)} />
      );
    case "readonly":
      return <span id={id} className="[overflow-wrap:anywhere]">{fieldText(f.value) === "" ? tr("Not set") : fieldText(f.value)}</span>;
    case "text": case "url":
      return (
        <Input id={id} data-key={key} className="cc-field-input" style={{ width: `min(100%, max(16rem, ${Math.min(70, Math.max(24, (d.raw[f.id] ?? fieldText(current)).length + 8, (f.placeholder ?? "").length))}ch))` }} type={f.kind === "url" ? "url" : "text"} autoComplete="off" spellCheck={false} value={d.raw[f.id] ?? fieldText(current)} disabled={disabled} aria-describedby={desc} aria-invalid={invalid}
          {...(f.placeholder !== undefined ? { placeholder: f.placeholder } : {})} {...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {})}
          onChange={(e) => formsStore.setValue(formId, f, e.currentTarget.value, e.currentTarget.value)} onKeyDown={onEnterSave(form)} />
      );
  }
}

function Conflict({ form, f }: { form: ResolvedForm; f: ResolvedField }) {
  const secret = f.kind === "secret";
  return (
    <div role="group" aria-label={tr("{0} changed elsewhere", f.label)} className="grid gap-2 rounded-md border border-warning/50 p-2">
      <p className="m-0 flex items-start gap-1.5 text-xs text-warning [overflow-wrap:anywhere]">
        <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <span>{secret ? tr("The stored value changed elsewhere since you opened this.") : tr("This changed elsewhere. Now: {0}", shownValue(f.value))}</span>
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="secondary" data-key={`conflict-new:${form.formId}:${f.id}`} onClick={() => formsStore.useNewValue(form.formId, f)}>{secret ? tr("Discard my change") : tr("Use the new value")}</Button>
        <Button type="button" size="sm" variant="secondary" data-key={`conflict-keep:${form.formId}:${f.id}`} onClick={() => formsStore.keepMine(form.formId, f)}>{tr("Keep mine")}</Button>
      </div>
    </div>
  );
}

export function FieldRow({ form, d, f }: { form: ResolvedForm; d: Draft; f: ResolvedField }) {
  const formId = form.formId;
  const id = safeId(`ff-${formId}-${f.id}`);
  const err = d.errors[f.id];
  const helpId = f.help !== undefined ? `${id}-help` : undefined;
  const metaId = `${id}-meta`;
  const errId = err !== undefined ? `${id}-err` : undefined;
  const desc = [helpId, metaId, errId].filter((x): x is string => x !== undefined).join(" ");
  const disabled = f.readonlyReason !== undefined || d.pending;
  const dirty = formsStore.dirtyField(formId, f);
  const isSwitch = f.kind === "boolean";
  const group = f.kind === "multiselect" || f.kind === "tags" || (f.kind === "select" && (f.options?.length ?? 0) >= 2 && (f.options?.length ?? 0) <= 3);
  const labelFor = f.kind === "readonly" || group ? undefined : id;

  const meta: string[] = [];
  if (f.kind !== "readonly" && f.kind !== "secret" && f.defaultValue !== undefined) meta.push(tr("Default: {0}", shownValue(f.defaultValue)));
  if (f.origin !== undefined && f.kind !== "secret") meta.push(tr("Set in: {0}", f.origin));

  const canReset = f.kind !== "readonly" && f.kind !== "secret" && f.readonlyReason === undefined && f.defaultValue !== undefined && !sameValue(formsStore.current(d, f), f.defaultValue) && !d.pending;
  const configured = f.secret?.configured === true;
  const pendingRemove = d.removeSecret.has(f.id);
  const label = (
    <FieldLabel id={`${id}-label`} {...(labelFor !== undefined ? { htmlFor: labelFor } : {})} className="[overflow-wrap:anywhere]">
      {f.label}{dirty ? <span className="font-normal text-muted-foreground"> {tr("(edited)")}</span> : null}
    </FieldLabel>
  );

  return (
    <div data-field={f.id} data-kind={f.kind} data-dirty={dirty ? "true" : undefined}
      className={cn("cc-field-row grid gap-x-6 gap-y-3 border-b py-4 last:border-b-0", f.showWhen !== undefined && "border-l-2 pl-3")}>
      <div className="grid min-w-0 content-start gap-1">
        {label}
        {f.help !== undefined ? <FieldDescription id={helpId} className="[overflow-wrap:anywhere]">{f.help}</FieldDescription> : null}
        <div id={metaId} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {f.kind !== "readonly" ? <Badge variant="outline" className="h-auto text-xs whitespace-normal" data-impact={f.impact}>{impactText(f.impact)}</Badge> : null}
          {meta.length > 0 ? <span className="[overflow-wrap:anywhere]">{meta.join(" · ")}</span> : null}
        </div>
      </div>
      <div className={cn("cc-field-controls grid min-w-0 content-start gap-2", isSwitch && "justify-items-end")}>
        <Control form={form} d={d} f={f} id={id} desc={desc} disabled={disabled} />
        {f.kind === "secret" ? (
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={configured ? "secondary" : "outline"} className="h-auto items-center gap-1.5 text-xs">
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current opacity-70" />
              <span>{configured ? tr("Stored") : tr("Not stored")}</span>
            </Badge>
            {pendingRemove ? <span className="text-xs text-muted-foreground">{tr("It will be removed when you save.")}</span> : null}
            {configured && !d.pending ? (
              <Button type="button" size="sm" variant="destructive" data-key={`secret-remove:${formId}:${f.id}`} onClick={() => formsStore.toggleRemoveSecret(formId, f)}>
                {pendingRemove ? <Undo2 aria-hidden="true" /> : <Trash2 aria-hidden="true" />}<span>{pendingRemove ? tr("Keep the stored value") : tr("Remove")}</span>
              </Button>
            ) : null}
          </div>
        ) : null}
        {f.invalid !== undefined ? <p role="alert" className="m-0 text-xs text-destructive [overflow-wrap:anywhere]">{f.invalid}</p> : null}
        {f.readonlyReason !== undefined ? <p className="m-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{f.readonlyReason}</p> : null}
        {err !== undefined ? <p id={errId} role="alert" className="m-0 flex items-start gap-1.5 text-xs text-destructive [overflow-wrap:anywhere]"><CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" /><span>{err}</span></p> : null}
        {d.conflicts.has(f.id) ? <Conflict form={form} f={f} /> : canReset ? (
          <div>
            <Button type="button" size="sm" variant="ghost" data-key={`reset:${formId}:${f.id}`} onClick={() => formsStore.resetToDefault(formId, f)}><RotateCcw aria-hidden="true" /><span>{tr("Reset to default")}</span></Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export type { FieldValue };