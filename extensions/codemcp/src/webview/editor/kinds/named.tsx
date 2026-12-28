// The fields of the Cloudflare Named Tunnel. Fields that only Cloudflare Access uses are hidden for OAuth; their values stay
// in the draft and in the settings. The token is set in its own dialog, outside this draft.
import * as React from "react";
import type { NamedDraft, NamedField, NamedView } from "@/ui/editors/kinds/named";
import { t } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { splitEntries } from "@/webview/control-center/forms/logic";
import type { EditorFormProps } from "@/webview/editor/types";

const HIGH_RISK: readonly string[] = ["execute", "control"];
/** The fields on screen only while Cloudflare Access verifies callers: under OAuth the method that brings them back stands in. */
const ACCESS_ONLY = ["cloudflare.named.teamDomain", "cloudflare.named.audience", "cloudflare.named.allowedCallers", "cloudflare.named.scopes"] as const;
type ListField = "cloudflare.named.allowedCallers" | "cloudflare.named.allowedOrigins";
type TextField = "cloudflare.named.hostname" | "cloudflare.named.teamDomain" | "cloudflare.named.audience";

export function NamedForm({ draft, data, errors, disabled, change, action, focus }: EditorFormProps<NamedDraft, NamedView>) {
  const off = disabled || data.blocked !== undefined;
  const access = draft["cloudflare.named.authMode"] === "access";
  // A search result asked for a field that is not on screen: say what shows it, without choosing for the person.
  const asked = access ? undefined : ACCESS_ONLY.find((id) => id === focus);
  const method = data.fields["cloudflare.named.authMode"];
  // What is typed in a list box, kept while it still says the same as the draft (a new line must not vanish while typing).
  const [typed, setTyped] = React.useState<Partial<Record<ListField, string>>>({});

  const notes = (id: NamedField): React.ReactNode => {
    const fallback = data.fields[id]?.fallback;
    return (
      <>
        {data.fields[id]?.help ? <p id={`${id}-help`} className="cm-editor-hint">{data.fields[id].help}</p> : null}
        {data.fields[id]?.invalid === undefined ? null : <p id={`${id}-stored`} className="cm-editor-error">{t("web.forms.fields.invalid_title")} {data.fields[id].invalid}</p>}
        {fallback === undefined || draft.reset?.includes(id) ? null : (
          <Button type="button" variant="outline" size="sm" className="justify-self-start" data-key={`editor:reset:${id}`} disabled={off} aria-describedby={`${id}-stored`}
            onClick={() => change({ [id]: fallback, reset: [...(draft.reset ?? []), id] })}>{t("web.forms.fields.reset")}</Button>
        )}
        {errors[id] === undefined ? null : <p id={`${id}-problem`} className="cm-editor-error">{errors[id]}</p>}
      </>
    );
  };
  const described = (id: NamedField): string => `${id}-help ${id}-stored ${id}-problem`;
  const text = (id: TextField): React.ReactNode => (
    <div className="cm-editor-field">
      <Label htmlFor={id}>{data.fields[id]?.label}</Label>
      <Input id={id} data-field={id} value={draft[id]} placeholder={data.fields[id]?.placeholder} autoComplete="off" spellCheck={false} disabled={off}
        aria-invalid={errors[id] !== undefined} aria-describedby={described(id)} onChange={(e) => change({ [id]: e.target.value })} />
      {notes(id)}
    </div>
  );
  const list = (id: ListField): React.ReactNode => {
    const kept = typed[id];
    const value = kept !== undefined && splitEntries(kept).join("\n") === draft[id].join("\n") ? kept : draft[id].join("\n");
    return (
      <div className="cm-editor-field">
        <Label htmlFor={id}>{data.fields[id]?.label}</Label>
        <Textarea id={id} data-field={id} rows={3} value={value} spellCheck={false} disabled={off} aria-invalid={errors[id] !== undefined} aria-describedby={described(id)}
          onChange={(e) => { const next = e.target.value; setTyped((s) => ({ ...s, [id]: next })); change({ [id]: splitEntries(next) }); }} />
        <p className="cm-editor-hint">{t("web.editor.named.one_per_line")}</p>
        {notes(id)}
      </div>
    );
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="m-0 font-semibold">{t("web.editor.named.token")}</p>
          <p className="cm-editor-hint">{data.hasToken ? t("web.editor.named.token_stored") : t("web.editor.named.token_missing")}</p>
        </div>
        <Button type="button" variant="outline" data-key="editor:named-token" disabled={off} onClick={() => action("token")}>
          {data.hasToken ? t("web.editor.named.token_update") : t("web.editor.named.token_set")}
        </Button>
      </div>
      <div className="cm-editor-groups" data-columns="2">
        <section className="cm-editor-group">
          <h2>{t("web.editor.named.tunnel")}</h2>
          {text("cloudflare.named.hostname")}
          <div className="cm-editor-field">
            <Label htmlFor="cloudflare.named.authMode">{data.fields["cloudflare.named.authMode"]?.label}</Label>
            <Select value={draft["cloudflare.named.authMode"]} disabled={off} onValueChange={(v) => change({ "cloudflare.named.authMode": v })}>
              <SelectTrigger id="cloudflare.named.authMode" data-field="cloudflare.named.authMode" {...(access ? {} : { "data-reveals": ACCESS_ONLY.join(" ") })}
                aria-describedby={asked === undefined ? described("cloudflare.named.authMode") : `named-shown-when ${described("cloudflare.named.authMode")}`}><SelectValue /></SelectTrigger>
              <SelectContent>{data.fields["cloudflare.named.authMode"]?.options?.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
            </Select>
            {asked === undefined ? null : (
              <p id="named-shown-when" role="status" className="cm-editor-hint">
                {t("web.editor.named.shown_when", { field: data.fields[asked]?.label ?? asked, method: method?.label ?? "", value: method?.options?.find((o) => o.value === "access")?.label ?? "" })}
              </p>
            )}
            {notes("cloudflare.named.authMode")}
          </div>
          {access ? text("cloudflare.named.teamDomain") : null}
          {access ? text("cloudflare.named.audience") : null}
        </section>
        <section className="cm-editor-group">
          <h2>{t("web.editor.named.access")}</h2>
          {access ? list("cloudflare.named.allowedCallers") : null}
          {list("cloudflare.named.allowedOrigins")}
          {access ? (
            <fieldset className="m-0 grid min-w-0 justify-items-start gap-2 border-0 p-0" disabled={off} aria-describedby={described("cloudflare.named.scopes")}>
              <legend className="mb-2 p-0 font-semibold">{data.fields["cloudflare.named.scopes"]?.label}</legend>
              {data.fields["cloudflare.named.scopes"]?.options?.map((o, i) => (
                <div key={o.value} className="flex items-center gap-2">
                  <Checkbox id={`named-scope-${o.value}`} {...(i === 0 ? { "data-field": "cloudflare.named.scopes" } : {})} checked={draft["cloudflare.named.scopes"].includes(o.value)}
                    onCheckedChange={(on) => change({ "cloudflare.named.scopes": (data.fields["cloudflare.named.scopes"]?.options ?? []).map((x) => x.value).filter((x) => (x === o.value ? on === true : draft["cloudflare.named.scopes"].includes(x))) })} />
                  <Label htmlFor={`named-scope-${o.value}`} className="font-normal">{o.label}</Label>
                  {HIGH_RISK.includes(o.value) ? <span className="cm-editor-hint">{t("web.editor.named.high_risk")}</span> : null}
                </div>
              ))}
              {notes("cloudflare.named.scopes")}
            </fieldset>
          ) : null}
        </section>
      </div>
      {access ? null : <p className="cm-editor-hint">{t("web.editor.named.hidden_kept")}</p>}
    </>
  );
}
