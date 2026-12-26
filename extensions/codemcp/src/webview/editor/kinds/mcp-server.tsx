// The fields of the `mcp-server` editor: destination and name, then how the server is reached and which stored credential it
// uses. Editing changes only the address or the command line.
import * as React from "react";
import type { McpAuth, McpServerDraft, McpServerView, McpTransport } from "@/ui/editors/kinds/mcp-server-types";
import type { EditorFormProps } from "@/webview/editor/types";
import { t } from "@/lib/i18n";
import { Icon } from "@/components/app/icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error: string | undefined; children: React.ReactNode }) {
  return (
    <div className="cm-editor-field">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint ? <p className="cm-editor-hint">{hint}</p> : null}
      {error ? <p className="cm-editor-error" role="alert">{error}</p> : null}
    </div>
  );
}

function Choice<V extends string>({ field, label, value, options, disabled, onChange }: { field: string; label: string; value: V; options: readonly (readonly [V, string])[]; disabled: boolean; onChange(v: V): void }) {
  return (
    <div className="cm-editor-field">
      <span id={`mcp-${field}-label`}>{label}</span>
      <RadioGroup aria-labelledby={`mcp-${field}-label`} value={value} disabled={disabled} onValueChange={(v) => onChange(v as V)}>
        {options.map(([v, text]) => (
          <label key={v} className="flex items-center gap-2">
            <RadioGroupItem value={v} data-field={v === value ? field : undefined} />
            {text}
          </label>
        ))}
      </RadioGroup>
    </div>
  );
}

export function McpServerForm({ draft, data, errors, disabled, change }: EditorFormProps<McpServerDraft, McpServerView>) {
  const editing = data.mode === "edit";
  const locked = disabled || editing;
  const current = data.destinations.find((x) => x.key === draft.destination);
  const transports: readonly (readonly [McpTransport, string])[] = [["stdio", t("web.editor.mcp.stdio")], ["streamableHttp", t("web.editor.mcp.http")]];
  const authLabel: Record<McpAuth, string> = { none: t("web.editor.mcp.auth_none"), env: t("web.editor.mcp.auth_env"), bearer: t("web.editor.mcp.auth_bearer"), header: t("web.editor.mcp.auth_header"), oauth: t("web.editor.mcp.auth_oauth") };
  const auths: McpAuth[] = draft.transport === "stdio" ? ["none", "env"] : ["none", "bearer", "header", "oauth"];
  const setArg = (i: number, value: string): void => change({ args: draft.args.map((a, j) => (j === i ? value : a)) });
  return (
    <div className="cm-editor-groups" data-columns="2">
      <section className="cm-editor-group">
        <h2>{t("web.editor.mcp.identity")}</h2>
        <Field id="mcp-destination" label={t("web.editor.mcp.destination")} hint={current?.file} error={errors["destination"]}>
          <Select value={draft.destination} disabled={locked} onValueChange={(destination) => change({ destination })}>
            <SelectTrigger id="mcp-destination" data-field="destination" className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              {data.destinations.map((x) => <SelectItem key={x.key} value={x.key}>{x.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </Field>
        <Field id="mcp-id" label={t("web.editor.mcp.id")} hint={editing ? undefined : t("web.editor.mcp.id_hint")} error={errors["id"]}>
          <Input id="mcp-id" data-field="id" value={draft.id} disabled={locked} spellCheck={false} autoComplete="off" aria-invalid={errors["id"] !== undefined} onChange={(e) => change({ id: e.target.value })} />
        </Field>
        <Choice field="transport" label={t("web.editor.mcp.transport")} value={draft.transport} options={transports} disabled={locked} onChange={(transport) => change({ transport, auth: "none", authName: "", credentialRef: "", ...(transport === "stdio" ? { url: "" } : { command: "", args: [] }) })} />
        {editing ? <p className="cm-editor-hint">{t("web.editor.mcp.edit_hint")}</p> : null}
      </section>
      <section className="cm-editor-group">
        <h2>{t("web.editor.mcp.connection")}</h2>
        {draft.transport === "streamableHttp" ? (
          <Field id="mcp-url" label={t("web.editor.mcp.url")} hint={t("web.editor.mcp.url_hint")} error={errors["url"]}>
            <Input id="mcp-url" data-field="url" type="url" value={draft.url} disabled={disabled} spellCheck={false} autoComplete="off" aria-invalid={errors["url"] !== undefined} onChange={(e) => change({ url: e.target.value })} />
          </Field>
        ) : (
          <>
            <Field id="mcp-command" label={t("web.editor.mcp.command")} error={errors["command"]}>
              <Input id="mcp-command" data-field="command" value={draft.command} disabled={disabled} spellCheck={false} autoComplete="off" onChange={(e) => change({ command: e.target.value })} />
            </Field>
            <fieldset className="cm-editor-field">
              <legend>{t("web.editor.mcp.args")}</legend>
              {draft.args.map((arg, i) => (
                <div key={i} className="flex items-center gap-2">
                  <Input data-field={i === 0 ? "args" : undefined} aria-label={t("web.editor.mcp.arg_number", { number: i + 1 })} value={arg} disabled={disabled} spellCheck={false} autoComplete="off" onChange={(e) => setArg(i, e.target.value)} />
                  <Button type="button" variant="ghost" size="icon" aria-label={t("web.editor.mcp.arg_remove", { number: i + 1 })} disabled={disabled} onClick={() => change({ args: draft.args.filter((_, j) => j !== i) })}>
                    <Icon name="close" />
                  </Button>
                </div>
              ))}
              <Button type="button" variant="outline" className="justify-self-start" data-field={draft.args.length === 0 ? "args" : undefined} disabled={disabled} onClick={() => change({ args: [...draft.args, ""] })}>{t("web.editor.mcp.arg_add")}</Button>
              <p className="cm-editor-hint">{t("web.editor.mcp.args_hint")}</p>
              {errors["args"] ? <p className="cm-editor-error" role="alert">{errors["args"]}</p> : null}
            </fieldset>
          </>
        )}
        <Choice field="auth" label={t("web.editor.mcp.auth")} value={draft.auth} options={auths.map((a) => [a, authLabel[a]] as const)} disabled={locked}
          onChange={(auth) => change({ auth, authName: "", credentialRef: auth === "none" ? "" : draft.credentialRef || draft.id })} />
        {draft.auth === "header" || draft.auth === "env" ? (
          <Field id="mcp-auth-name" label={draft.auth === "header" ? t("web.editor.mcp.header_name") : t("web.editor.mcp.variable_name")} error={errors["authName"]}>
            <Input id="mcp-auth-name" data-field="authName" value={draft.authName} disabled={locked} spellCheck={false} autoComplete="off" aria-invalid={errors["authName"] !== undefined} onChange={(e) => change({ authName: e.target.value })} />
          </Field>
        ) : null}
        {draft.auth !== "none" ? (
          <Field id="mcp-credential-ref" label={t("web.editor.mcp.credential_ref")} hint={t("web.editor.mcp.credential_hint")} error={errors["credentialRef"]}>
            <Input id="mcp-credential-ref" data-field="credentialRef" value={draft.credentialRef} disabled={locked} spellCheck={false} autoComplete="off" aria-invalid={errors["credentialRef"] !== undefined} onChange={(e) => change({ credentialRef: e.target.value })} />
          </Field>
        ) : null}
      </section>
    </div>
  );
}
