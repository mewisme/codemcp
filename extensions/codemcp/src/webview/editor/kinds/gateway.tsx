// The fields of a custom gateway template: name, protocol and base URL. It holds no key.
import type { GatewayDraft, GatewayPageData } from "@/ui/editors/kinds/gateway";
import type { Family } from "@/ui/model-api";
import { t } from "@/lib/i18n";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { EditorFormProps } from "@/webview/editor/types";

export function GatewayForm({ draft, data, errors, disabled, change }: EditorFormProps<GatewayDraft, GatewayPageData>) {
  return (
    <>
      <section className="cm-editor-group">
        <h2>{t("web.editor.gateway.heading")}</h2>
        <div className="cm-editor-groups" data-columns="2">
          <div className="cm-editor-field">
            <Label htmlFor="gateway-name">{t("web.editor.gateway.name")}</Label>
            <Input id="gateway-name" data-field="label" data-key="gateway:label" value={draft.label} maxLength={64} autoComplete="off" disabled={disabled} aria-invalid={errors["label"] !== undefined} onChange={(e) => change({ label: e.target.value })} />
            {errors["label"] === undefined ? null : <p className="cm-editor-error">{errors["label"]}</p>}
          </div>
          <div className="cm-editor-field">
            <Label htmlFor="gateway-family">{t("web.editor.gateway.protocol")}</Label>
            <Select value={draft.family} disabled={disabled} onValueChange={(v) => change({ family: v as Family })}>
              <SelectTrigger id="gateway-family" data-field="family" data-key="gateway:family" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>{data.families.map((f) => <SelectItem key={f.value} value={f.value}>{f.label}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        </div>
        <div className="cm-editor-field">
          <Label htmlFor="gateway-url">{t("web.editor.gateway.api_url")}</Label>
          <Input id="gateway-url" data-field="baseUrl" data-key="gateway:baseUrl" type="url" value={draft.baseUrl} maxLength={2048} autoComplete="off" spellCheck={false} disabled={disabled}
            aria-invalid={errors["baseUrl"] !== undefined} aria-describedby="gateway-url-note" onChange={(e) => change({ baseUrl: e.target.value })} />
          {errors["baseUrl"] === undefined ? null : <p className="cm-editor-error">{errors["baseUrl"]}</p>}
          <p id="gateway-url-note" className="cm-editor-hint">{t("web.editor.gateway.no_credentials_in_url")}</p>
        </div>
      </section>
      {data.profiles.length === 0 ? null : (
        <section className="cm-editor-group">
          <h2>{t("web.editor.gateway.used_by", { count: data.profiles.length })}</h2>
          <p className="cm-editor-hint">{data.profiles.join(", ")}</p>
        </section>
      )}
      <p className="cm-editor-hint">{t("web.editor.gateway.reused")}</p>
    </>
  );
}
