// Create or edit a managed bearer token. The page holds the draft and previews the rights it would have; the host checks it
// again, asks before rights grow, and the gateway has the last word. No secret is ever drawn here.
import * as React from "react";
import type { TokenEditorModel } from "@/ui/presentation/tokens-page";
import { effectiveScopes, EXPIRY_PRESETS, expiryAt, MAX_LIFETIME_MS, NAME_MAX, TOKEN_CONNECTIONS, type ExpiryPreset, type TokenConnection, type TokenExpiry, type TokenScope } from "@/ui/tokens-rules";
import { send } from "@/lib/bridge";
import { t } from "@/lib/i18n";
import { pickLanguage } from "@/i18n-core";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Icon } from "@/components/app/icon";
import { enterSubmits } from "@/webview/control-center/submit-keys";
import "@/theme/token-editor.css";

type ExpiryChoice = ExpiryPreset | "keep" | "custom";
interface Draft { name: string; scopes: TokenScope[]; connections: TokenConnection[]; expiry: ExpiryChoice; custom: string }

/** Drafts outlive a redraw that remounts the form; a new `key` (the form opened again) starts fresh. */
const drafts = new Map<string, Draft>();

const startDraft = (m: TokenEditorModel): Draft => ({ name: m.name, scopes: m.scopes, connections: m.connections, expiry: m.id === undefined ? "24h" : "keep", custom: "" });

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
const localTime = (ms: number): string => new Date(ms).toLocaleString(typeof document === "undefined" ? "en" : pickLanguage(document.documentElement.lang, ["en", "vi"]), { dateStyle: "medium", timeStyle: "short" });

export function TokenEditorBlock({ editor: m }: { editor: TokenEditorModel }) {
  const [draft, setDraft] = React.useState<Draft>(() => drafts.get(m.key) ?? startDraft(m));
  const [sent, setSent] = React.useState<number | undefined>();
  const change = (patch: Partial<Draft>): void => setDraft((d) => { const next = { ...d, ...patch }; drafts.set(m.key, next); return next; });
  const busy = sent === m.attempt;

  const { connections } = draft;
  const rules = { limits: m.limits, denied: m.denied };
  const effective = connections.map((c) => ({ c, scopes: effectiveScopes(draft.scopes, c, rules) }));
  const label = (s: TokenScope): string => m.scopeOptions.find((o) => o.id === s)?.label ?? s;

  // `datetime-local` text is read as this computer's local time, the same time the list shows.
  const customAt = draft.custom === "" ? NaN : new Date(draft.custom).getTime();
  const expiry: TokenExpiry | null = draft.expiry === "keep" ? null : draft.expiry === "custom" ? { atUnixMs: customAt } : { preset: draft.expiry };
  const now = Date.now();
  const at = expiry === null ? undefined : expiryAt(expiry, now);
  const expiryProblem = at === undefined ? undefined : !Number.isFinite(at) ? t("web.tokens.pick_a_date") : at <= now || at - now > MAX_LIFETIME_MS ? t("web.tokens.date_out_of_range") : undefined;
  const name = draft.name.trim();
  // One message per field, drawn beside it.
  const nameProblem = name === "" ? t("web.tokens.name_is_required") : undefined;
  const connectionProblem = connections.length === 0 ? t("web.tokens.choose_a_connection") : undefined;
  const scopeProblem = draft.scopes.length === 0 ? t("web.tokens.choose_a_permission") : undefined;
  const rightsProblem = scopeProblem === undefined && connectionProblem === undefined && effective.every((e) => e.scopes.length === 0) ? t("web.tokens.no_effective_rights") : undefined;
  const blocked = [nameProblem, connectionProblem, scopeProblem, rightsProblem, expiryProblem].some((p) => p !== undefined);

  const submit = (): void => {
    if (blocked || busy) return;
    setSent(m.attempt);
    send({ type: "token.save", ...(m.id !== undefined ? { id: m.id } : {}), name, scopes: draft.scopes, connections, expiry });
  };
  const choices: ExpiryChoice[] = [...(m.id === undefined ? [] : ["keep" as const]), ...EXPIRY_PRESETS, "custom"];

  return (
    <form className="cc-token-form grid grid-cols-[minmax(0,1fr)] gap-4 wrap-anywhere" aria-busy={busy} onKeyDown={enterSubmits(submit)}>
      <div className="cc-token-groups">
        <div className="cc-token-group">
          <div className="grid gap-1.5">
            <Label htmlFor="token-name">{t("web.tokens.application_name")}</Label>
            <Input id="token-name" data-key="tokenEditor:name" className="max-w-96" value={draft.name} maxLength={NAME_MAX} autoComplete="off" spellCheck={false} disabled={busy}
              required aria-invalid={draft.name !== "" && nameProblem !== undefined} aria-describedby={nameProblem === undefined ? undefined : "token-name-problem"} onChange={(e) => change({ name: e.target.value })} />
            {nameProblem === undefined ? null : <p id="token-name-problem" className={draft.name === "" ? "m-0 text-muted-foreground" : "m-0 text-destructive"}>{nameProblem}</p>}
          </div>
          <div className="grid justify-items-start gap-1.5">
            <Label htmlFor="token-expiry">{t("web.tokens.expires_after")}</Label>
            <Select value={draft.expiry} disabled={busy} onValueChange={(v) => change({ expiry: v as ExpiryChoice })}>
              <SelectTrigger id="token-expiry" data-key="tokenEditor:expiry" className="min-w-48" aria-describedby="token-expiry-status"><SelectValue /></SelectTrigger>
              <SelectContent>{choices.map((c) => <SelectItem key={c} value={c}>{expiryName(c)}</SelectItem>)}</SelectContent>
            </Select>
            {draft.expiry === "custom" ? <Input type="datetime-local" data-key="tokenEditor:custom" className="w-auto max-w-full" aria-label={t("web.tokens.custom_date")} aria-describedby="token-expiry-status" value={draft.custom} disabled={busy} aria-invalid={draft.custom !== "" && expiryProblem !== undefined} onChange={(e) => change({ custom: e.target.value })} /> : null}
            <p id="token-expiry-status" className={expiryProblem === undefined ? "m-0 text-muted-foreground" : "m-0 text-destructive"} role="status">
              {at === undefined ? t("web.tokens.expires_at", { date: m.currentExpiry ?? "" }) : expiryProblem ?? t("web.tokens.expires_at", { date: localTime(at) })}
            </p>
          </div>
        </div>
        <div className="cc-token-group">
          <fieldset className="m-0 grid min-w-0 justify-items-start gap-2 border-0 p-0" disabled={busy} aria-describedby={connectionProblem === undefined ? "token-named-note" : "token-connection-problem token-named-note"}>
            <legend className="mb-2 p-0 font-medium">{t("web.tokens.connection")}</legend>
            {TOKEN_CONNECTIONS.map((c) => (
              <div key={c} className="flex items-center gap-2">
                <Checkbox id={`token-connection-${c}`} data-key={`tokenEditor:connection:${c}`} checked={connections.includes(c)}
                  onCheckedChange={(on) => change({ connections: TOKEN_CONNECTIONS.filter((x) => (x === c ? on === true : connections.includes(x))) })} />
                <Label htmlFor={`token-connection-${c}`} className="font-normal">{connectionName(c)}</Label>
              </div>
            ))}
            {connectionProblem === undefined ? null : <p id="token-connection-problem" className="m-0 text-destructive">{connectionProblem}</p>}
            <p id="token-named-note" className="m-0 text-muted-foreground">{t("web.tokens.named_is_a_separate_grant")}</p>
          </fieldset>
        </div>
        <div className="cc-token-group cc-token-scopes">
          <fieldset className="m-0 grid min-w-0 border-0 p-0" disabled={busy} aria-describedby={scopeProblem === undefined ? undefined : "token-scope-problem"}>
            <legend className="mb-1 p-0 font-medium">{t("web.tokens.requested_permissions")}</legend>
            {m.scopeOptions.map((o) => (
              <div key={o.id} className="flex min-h-9 items-center gap-2 border-b border-border py-1 last:border-b-0">
                <Checkbox id={`token-scope-${o.id}`} data-key={`tokenEditor:scope:${o.id}`} checked={draft.scopes.includes(o.id)}
                  onCheckedChange={(on) => change({ scopes: m.scopeOptions.map((x) => x.id).filter((s) => (s === o.id ? on === true : draft.scopes.includes(s))) })} />
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <Label htmlFor={`token-scope-${o.id}`} className="leading-snug font-normal">{o.label}</Label>
                  {o.high ? <span className="rounded border border-border px-1.5 text-muted-foreground">{t("web.tokens.high_risk")}</span> : null}
                  {o.ask ? <span className="text-muted-foreground">{t("web.tokens.asks_first")}</span> : null}
                  {m.denied.includes(o.id) ? <span className="text-muted-foreground">{t("web.tokens.blocked_by_policy")}</span> : null}
                </div>
              </div>
            ))}
          </fieldset>
          {scopeProblem === undefined ? null : <p id="token-scope-problem" className="m-0 text-destructive">{scopeProblem}</p>}
        </div>
      </div>
      <div className="grid gap-2 rounded-md border border-border bg-muted/40 p-4" role="status">
        <span className="font-semibold">{t("web.tokens.effective_permissions")}</span>
        {effective.map((e) => <span key={e.c}>{connectionName(e.c)}: {e.scopes.length > 0 ? e.scopes.map(label).join(", ") : t("web.tokens.none")}</span>)}
        <span className="text-muted-foreground">{t("web.tokens.limited_by_connection_and_policy")}</span>
        {rightsProblem === undefined ? null : <span className="text-destructive">{rightsProblem}</span>}
      </div>
      {m.error !== undefined && !busy ? <p role="alert" className="m-0 text-destructive">{m.error}</p> : null}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
        <Button type="button" variant="outline" data-key="tokenEditor:cancel" disabled={busy} onClick={() => { drafts.delete(m.key); send({ type: "action", action: "ui.tokens.close" }); }}>{t("web.tokens.cancel")}</Button>
        <Button type="button" onClick={submit} data-key="tokenEditor:submit" disabled={busy || blocked}>
          <Icon name={busy ? "loading~spin" : "key"} />{m.id === undefined ? t("web.tokens.create_token") : t("web.tokens.save_changes")}
        </Button>
      </div>
    </form>
  );
}
