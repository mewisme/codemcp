// The fields of a bearer token. The rights preview is per selected connection; the host checks everything again.
import * as React from "react";
import type { BearerData, BearerDraft, ExpiryChoice } from "@/ui/editors/kinds/bearer";
import { effectiveScopes, EXPIRY_PRESETS, expiryAt, NAME_MAX, TOKEN_CONNECTIONS, type TokenConnection, type TokenScope } from "@/ui/tokens-rules";
import { t } from "@/lib/i18n";
import { pickLanguage } from "@/i18n-core";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { EditorFormProps } from "@/webview/editor/types";

function connectionName(c: TokenConnection): string {
  switch (c) {
    case "local": return t("web.tokens.local");
    case "remote": return t("web.tokens.quick_tunnel");
    case "named": return t("web.tokens.named_tunnel");
  }
}
const expiryName = (e: ExpiryChoice): string => {
  switch (e) {
    case "keep": return t("web.tokens.keep_current_expiry");
    case "24h": return t("web.tokens.hours_24");
    case "7d": return t("web.tokens.days_7");
    case "30d": return t("web.tokens.days_30");
    case "custom": return t("web.tokens.custom_date");
  }
};
/** The date in the language of the page, not the computer's locale. */
export const pageTime = (ms: number): string => new Date(ms).toLocaleString(typeof document === "undefined" ? "en" : pickLanguage(document.documentElement.lang, ["en", "vi"]), { dateStyle: "medium", timeStyle: "short" });
/** What a `datetime-local` input shows: this computer's local time. */
const inputValue = (ms: number): string => {
  const at = new Date(ms);
  return new Date(ms - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
export interface TypedDate { raw: string; ms: number | null }
/** A half-typed year ("0002-…") is no date yet: the draft gets `null`, the input keeps the text. */
export const typedDate = (raw: string): TypedDate => {
  const ms = new Date(raw).getTime();
  return { raw, ms: Number.isFinite(ms) && ms > 0 ? ms : null };
};
/** The typed text while the draft still holds what it gave; the draft's date once the host replaced it. */
export const dateText = (typed: TypedDate | undefined, customAt: number | null): string =>
  typed !== undefined && typed.ms === customAt ? typed.raw : customAt === null ? "" : inputValue(customAt);

export function BearerForm({ draft, data, errors, disabled, change }: EditorFormProps<BearerDraft, BearerData>) {
  const [typed, setTyped] = React.useState<TypedDate>();
  // An empty name is only a mistake once the person has been in the field: a new form does not open in red.
  const [nameTouched, setNameTouched] = React.useState(false);
  const nameError = draft.name === "" && !nameTouched ? undefined : errors["name"];
  const label = (s: TokenScope): string => data.scopeOptions.find((o) => o.id === s)?.label ?? s;
  const choices: ExpiryChoice[] = [...(data.current ? ["keep" as const] : []), ...EXPIRY_PRESETS, "custom"];
  const at = draft.expiry === "keep" ? data.current?.expiresAtUnixMs : draft.expiry === "custom" ? draft.customAt ?? undefined : expiryAt({ preset: draft.expiry }, Date.now());
  const problem = (field: string): React.ReactNode => (errors[field] === undefined ? null : <p id={`bearer-${field}-problem`} className="cm-editor-error">{errors[field]}</p>);
  const described = (field: string): string | undefined => (errors[field] === undefined ? undefined : `bearer-${field}-problem`);

  return (
    <>
      <div className="cm-editor-groups" data-columns="3" data-pair="">
        <section className="cm-editor-group">
          <h2>{t("web.tokens.details")}</h2>
          <div className="cm-editor-field">
            <Label htmlFor="bearer-name">{t("web.tokens.application_name")}</Label>
            <Input id="bearer-name" data-field="name" value={draft.name} maxLength={NAME_MAX} autoComplete="off" spellCheck={false} disabled={disabled}
              required aria-invalid={nameError !== undefined} aria-describedby={nameError === undefined ? undefined : "bearer-name-problem"}
              onBlur={() => setNameTouched(true)} onKeyDown={(e) => { if (e.key === "Enter") setNameTouched(true); }} onChange={(e) => { setNameTouched(true); change({ name: e.target.value }); }} />
            {nameError === undefined ? null : <p id="bearer-name-problem" className="cm-editor-error">{nameError}</p>}
          </div>
          <div className="cm-editor-field">
            <Label htmlFor="bearer-expiry">{t("web.tokens.expires_after")}</Label>
            <Select value={draft.expiry} disabled={disabled} onValueChange={(v) => change({ expiry: v as ExpiryChoice })}>
              <SelectTrigger id="bearer-expiry" data-field="expiry" aria-describedby={described("expiry")}><SelectValue /></SelectTrigger>
              <SelectContent>{choices.map((c) => <SelectItem key={c} value={c}>{expiryName(c)}</SelectItem>)}</SelectContent>
            </Select>
            {draft.expiry === "custom" ? <Input type="datetime-local" data-field="customAt" aria-label={t("web.tokens.custom_date")} value={dateText(typed, draft.customAt)} disabled={disabled} aria-invalid={errors["expiry"] !== undefined}
              onChange={(e) => { const next = typedDate(e.target.value); setTyped(next); change({ customAt: next.ms }); }} /> : null}
            {at === undefined ? null : <p className="cm-editor-hint" role="status">{t("web.tokens.expires_at", { date: pageTime(at) })}</p>}
            {problem("expiry")}
          </div>
        </section>
        <section className="cm-editor-group">
          <fieldset className="m-0 grid min-w-0 justify-items-start gap-2 border-0 p-0" disabled={disabled} aria-describedby={described("connections")}>
            <legend className="mb-2 p-0 font-semibold">{t("web.tokens.connection")}</legend>
            {TOKEN_CONNECTIONS.map((c, i) => (
              <div key={c} className="flex items-center gap-2">
                <Checkbox id={`bearer-connection-${c}`} {...(i === 0 ? { "data-field": "connections" } : {})} checked={draft.connections.includes(c)}
                  onCheckedChange={(on) => change({ connections: TOKEN_CONNECTIONS.filter((x) => (x === c ? on === true : draft.connections.includes(x))) })} />
                <Label htmlFor={`bearer-connection-${c}`} className="font-normal">{connectionName(c)}</Label>
              </div>
            ))}
            {problem("connections")}
            <p className="cm-editor-hint">{t("web.tokens.named_is_a_separate_grant")}</p>
          </fieldset>
        </section>
        <section className="cm-editor-group">
          <fieldset className="m-0 grid min-w-0 border-0 p-0" disabled={disabled} aria-describedby={described("scopes")}>
            <legend className="mb-1 p-0 font-semibold">{t("web.tokens.requested_permissions")}</legend>
            {data.scopeOptions.map((o, i) => (
              <div key={o.id} className="flex min-h-9 items-center gap-2 border-b border-border py-1 last:border-b-0">
                <Checkbox id={`bearer-scope-${o.id}`} {...(i === 0 ? { "data-field": "scopes" } : {})} checked={draft.scopes.includes(o.id)}
                  onCheckedChange={(on) => change({ scopes: data.scopeOptions.map((x) => x.id).filter((s) => (s === o.id ? on === true : draft.scopes.includes(s))) })} />
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <Label htmlFor={`bearer-scope-${o.id}`} className="leading-snug font-normal">{o.label}</Label>
                  {o.high ? <span className="rounded border border-border px-1.5 text-muted-foreground">{t("web.tokens.high_risk")}</span> : null}
                  {o.ask ? <span className="text-muted-foreground">{t("web.tokens.asks_first")}</span> : null}
                  {data.denied.includes(o.id) ? <span className="text-muted-foreground">{t("web.tokens.blocked_by_policy")}</span> : null}
                </div>
              </div>
            ))}
          </fieldset>
          {problem("scopes")}
        </section>
      </div>
      <section className="cm-editor-group" role="status">
        <h2>{t("web.tokens.effective_permissions")}</h2>
        {draft.connections.map((c) => {
          const scopes = effectiveScopes(draft.scopes, c, data);
          return <div key={c} className="flex flex-wrap justify-between gap-2"><span>{connectionName(c)}</span><span>{scopes.length > 0 ? scopes.map(label).join(", ") : t("web.tokens.none")}</span></div>;
        })}
        <p className="cm-editor-hint">{t("web.tokens.limited_by_connection_and_policy")}</p>
        {problem("rights")}
      </section>
    </>
  );
}
