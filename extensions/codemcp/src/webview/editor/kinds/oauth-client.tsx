// A new connector client: its name and one row per redirect URI, each with its own error. Created by the host after review.
import * as React from "react";
import type { OAuthClientData, OAuthClientDraft } from "@/ui/editors/kinds/oauth-client";
import type { EditorFormProps } from "@/webview/editor/types";
import { t } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Icon } from "@/components/app/icon";

const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/?]|$)/i;

export function OAuthClientForm({ draft, data, errors, disabled, change, action }: EditorFormProps<OAuthClientDraft, OAuthClientData>) {
  /** The row the person just added takes the focus. */
  const added = React.useRef(-1);
  return (
    <>
      {data.setup !== undefined ? (
        <div className="cm-editor-banner mb-4" data-tone="warn" role="status">
          <strong>{data.setup === "off" ? t("web.editor.oauth_client.needs_oauth") : t("web.editor.oauth_client.oauth_starting")}</strong>
          <span>{t("web.editor.oauth_client.draft_kept")}</span>
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={disabled} onClick={() => action("setup")}><Icon name="gear" />{t("web.editor.oauth_client.open_setup")}</Button>
            <Button type="button" variant="outline" disabled={disabled} onClick={() => action("recheck")}><Icon name="refresh" />{t("web.editor.oauth_client.check_again")}</Button>
          </div>
        </div>
      ) : null}
      <section className="cm-editor-group">
        <h2>{t("web.editor.oauth_client.application")}</h2>
        <div className="cm-editor-field">
          <label htmlFor="oauth-client-name">{t("web.editor.oauth_client.name")}</label>
          <Input id="oauth-client-name" data-field="name" value={draft.name} disabled={disabled} aria-invalid={errors.name !== undefined} aria-describedby="oauth-client-name-note" onChange={(e) => change({ name: e.target.value })} />
          <p id="oauth-client-name-note" className={errors.name !== undefined ? "cm-editor-error" : "cm-editor-hint"}>{errors.name ?? t("web.editor.oauth_client.name_hint")}</p>
        </div>
        <fieldset className="cm-editor-field">
          <legend>{t("web.editor.oauth_client.uris")}</legend>
          {draft.uris.map((uri, i) => {
            const error = errors[`uri.${i}`];
            const loopback = error === undefined && LOOPBACK.test(uri.trim());
            const note = error !== undefined || loopback ? `oauth-client-uri-${i}-note` : undefined;
            return (
              <div className="cm-editor-field" key={i}>
                <div className="flex items-center gap-2">
                  <Input
                    className="min-w-0 flex-1" data-field={`uri.${i}`} value={uri} disabled={disabled} spellCheck={false} inputMode="url" autoFocus={added.current === i}
                    aria-label={t("web.editor.oauth_client.uri_label", { row: i + 1 })} aria-invalid={error !== undefined} aria-describedby={note}
                    onChange={(e) => change({ uris: draft.uris.map((u, j) => (j === i ? e.target.value : u)) })}
                  />
                  <Button
                    type="button" variant="ghost" disabled={disabled || (draft.uris.length === 1 && uri === "")} aria-label={t("web.editor.oauth_client.remove_label", { row: i + 1 })}
                    onClick={() => { added.current = -1; change({ uris: draft.uris.length === 1 ? [""] : draft.uris.filter((_, j) => j !== i) }); }}
                  >
                    <Icon name="trash" />{t("web.editor.oauth_client.remove")}
                  </Button>
                </div>
                {note !== undefined ? <p id={note} className={error !== undefined ? "cm-editor-error" : "cm-editor-hint"}>{error ?? t("web.editor.oauth_client.loopback")}</p> : null}
              </div>
            );
          })}
          <Button type="button" variant="outline" className="justify-self-start" disabled={disabled || draft.uris.length >= data.maxUris} onClick={() => { added.current = draft.uris.length; change({ uris: [...draft.uris, ""] }); }}>
            <Icon name="add" />{t("web.editor.oauth_client.add")}
          </Button>
        </fieldset>
      </section>
      <div className="cm-editor-banner mt-4" data-tone="warn">
        <strong>{t("web.editor.oauth_client.secret_title")}</strong>
        <span>{t("web.editor.oauth_client.secret_text")}</span>
      </div>
    </>
  );
}
