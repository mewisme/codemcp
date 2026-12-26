// The authentication switches. The page holds only unsaved changes; the host previews them, asks, and applies. Nothing here
// claims a change took effect: the switches follow the gateway's answer.
import * as React from "react";
import type { AuthPolicyModel } from "@/ui/presentation/blocks";
import type { AuthChoice } from "@/ui/auth-policy";
import { send } from "@/lib/bridge";
import { t } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Icon } from "@/components/app/icon";

/** Unsaved changes outlive a redraw or a visit to another tab; only the fields the person flipped are kept. */
let unsaved: Partial<AuthChoice> = {};
let sentAt: number | undefined;

function Row({ id, label, text, checked, disabled, onChange }: { id: string; label: string; text: string; checked: boolean; disabled: boolean; onChange(on: boolean): void }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-border py-3">
      <div className="min-w-0">
        <Label htmlFor={id} className="font-semibold">{label}</Label>
        <p id={`${id}-text`} className="cc-reading m-0 text-muted-foreground">{text}</p>
      </div>
      <Switch id={id} data-key={id} aria-describedby={`${id}-text`} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </div>
  );
}

export function AuthPolicyBlock({ policy: m }: { policy: AuthPolicyModel }) {
  const [, redraw] = React.useReducer((n: number) => n + 1, 0);
  // The host answered: keep the changes only when the person declined its confirmation.
  if (sentAt !== undefined && m.attempt !== sentAt) {
    sentAt = undefined;
    if (!m.declined) unsaved = {};
  }
  const busy = sentAt === m.attempt;
  const draft: AuthChoice = { ...m.saved, ...unsaved };
  const dirty = draft.requireAuth !== m.saved.requireAuth || draft.oauth !== m.saved.oauth || draft.bearer !== m.saved.bearer;
  const change = (patch: Partial<AuthChoice>): void => { unsaved = { ...unsaved, ...patch }; redraw(); };
  // Turning authentication off can be refused by the gateway; turning it back on never is.
  const offBlocked = m.saved.requireAuth && m.offBlockers.length > 0;
  const none = draft.requireAuth && !draft.oauth && !draft.bearer;
  const methods = [draft.oauth ? "OAuth" : "", draft.bearer ? t("web.auth_policy.bearer_token") : ""].filter(Boolean).join(" + ");

  const save = (): void => {
    if (!dirty || none || busy) return;
    sentAt = m.attempt;
    send({ type: "auth.save", ...draft, revision: m.revision });
    redraw();
  };

  return (
    <section className="grid grid-cols-[minmax(0,1fr)] wrap-anywhere" aria-busy={busy} aria-label={t("web.auth_policy.label")}>
      <Row id="auth-require" label={t("web.auth_policy.require_authentication")} text={t("web.auth_policy.off_only_on_loopback")}
        checked={draft.requireAuth} disabled={busy || offBlocked} onChange={(on) => change({ requireAuth: on })} />
      {offBlocked ? (
        <div className="grid justify-items-start gap-1 py-2" role="note">
          {m.offBlockers.map((b) => <p key={b.key} className="cc-reading m-0 text-muted-foreground">{b.text}</p>)}
          {m.offBlockers.some((b) => b.key.endsWith("_tunnel_configured"))
            ? <Button type="button" variant="link" className="h-auto p-0" data-key="auth:connections" onClick={() => send({ type: "navigate", route: "connections" })}>{t("web.auth_policy.open_connections")}</Button>
            : null}
        </div>
      ) : null}
      <h3 className="mb-0 mt-3 text-muted-foreground">{t("web.auth_policy.accepted_methods")}</h3>
      <div className="pl-3">
        <Row id="auth-oauth" label="OAuth" text={t("web.auth_policy.oauth_text")} checked={draft.oauth} disabled={busy || !draft.requireAuth} onChange={(on) => change({ oauth: on })} />
        <Row id="auth-bearer" label={t("web.auth_policy.bearer_token")} text={t("web.auth_policy.bearer_text")} checked={draft.bearer} disabled={busy || !draft.requireAuth} onChange={(on) => change({ bearer: on })} />
      </div>
      <p className="m-0 flex items-center justify-between gap-4 border-b border-border py-3" role="status">
        <span className="font-semibold">{t("web.auth_policy.applies_to_compatible_routes")}</span>
        {!draft.requireAuth ? <span className="flex items-center gap-1 text-destructive"><Icon name="warning" />{t("web.auth_policy.no_authentication")}</span>
          : none ? <span className="text-destructive">{t("web.auth_policy.choose_a_method")}</span>
          : <span className="flex items-center gap-1"><Icon name="pass" />{methods}</span>}
      </p>
      {m.error !== undefined && !busy ? <p role="alert" className="cc-reading m-0 py-2 text-destructive">{m.error}</p> : null}
      <div className="flex flex-wrap items-center justify-end gap-2 py-3">
        <span className="mr-auto text-muted-foreground" role="status">{busy ? t("web.auth_policy.waiting_for_confirmation") : dirty ? t("web.auth_policy.unsaved_changes") : ""}</span>
        <Button type="button" variant="outline" data-key="auth:cancel" disabled={busy || !dirty} onClick={() => { unsaved = {}; redraw(); }}>{t("web.auth_policy.cancel")}</Button>
        <Button type="button" data-key="auth:save" disabled={busy || !dirty || none} onClick={save}>{t("web.auth_policy.save_changes")}</Button>
      </div>
    </section>
  );
}
