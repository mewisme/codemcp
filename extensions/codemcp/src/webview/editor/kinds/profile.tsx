// The fields of a model profile. A new one picks a provider and a name (the key is asked last, in a masked dialog);
// an existing one edits its own name, address and timeout.
import type { ProfileFormDraft, ProfilePageData, ProfileProvider } from "@/ui/editors/kinds/profile";
import { t } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Icon } from "@/components/app/icon";
import type { EditorFormProps } from "@/webview/editor/types";

type Props = EditorFormProps<ProfileFormDraft, ProfilePageData>;

function Providers({ label, items }: { label: string; items: ProfileProvider[] }) {
  return items.length === 0 ? null : (
    <SelectGroup>
      <SelectLabel>{label}</SelectLabel>
      {items.map((p) => <SelectItem key={p.id} value={p.id}>{p.label}</SelectItem>)}
    </SelectGroup>
  );
}

export function ProfileForm({ draft, data, errors, disabled, change, action }: Props) {
  const problem = (field: string) => (errors[field] === undefined ? null : <p className="cm-editor-error">{errors[field]}</p>);
  const name = (
    <div className="cm-editor-field">
      <Label htmlFor="profile-name">{t("web.editor.profile.name")}</Label>
      <Input id="profile-name" data-field="name" data-key="profile:name" value={draft.name} maxLength={120} autoComplete="off" disabled={disabled}
        placeholder={data.mode === "create" ? data.providers.find((p) => p.id === draft.templateId)?.label ?? "" : ""} onChange={(e) => change({ name: e.target.value })} />
      {problem("name")}
    </div>
  );
  if (data.mode === "create") {
    const picked = data.providers.find((p) => p.id === draft.templateId);
    return (
      <>
        <div className="cm-editor-groups" data-columns="2">
          <section className="cm-editor-group">
            <h2>{t("web.editor.profile.provider_heading")}</h2>
            <div className="cm-editor-field">
              <Label htmlFor="profile-provider">{t("web.editor.profile.provider")}</Label>
              <Select value={draft.templateId} disabled={disabled} onValueChange={(v) => change({ templateId: v })}>
                <SelectTrigger id="profile-provider" data-field="templateId" data-key="profile:provider" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <Providers label={t("web.editor.profile.built_in")} items={data.providers.filter((p) => p.builtIn)} />
                  <Providers label={t("web.editor.profile.saved_gateways")} items={data.providers.filter((p) => !p.builtIn)} />
                </SelectContent>
              </Select>
              {picked ? <p className="cm-editor-hint break-all">{picked.familyLabel} · {picked.baseUrl}</p> : null}
              {problem("templateId")}
            </div>
            <Button type="button" variant="ghost" size="sm" className="justify-self-start" data-key="profile:addGateway" disabled={disabled} onClick={() => action("addGateway")}>
              <Icon name="add" />{t("web.editor.profile.add_gateway")}
            </Button>
          </section>
          <section className="cm-editor-group">
            <h2>{t("web.editor.profile.heading")}</h2>
            {name}
            <p className="cm-editor-hint">{picked?.builtIn === false ? t("web.editor.profile.key_optional") : t("web.editor.profile.key_required")}</p>
          </section>
        </div>
        <p className="cm-editor-hint">{t("web.editor.profile.after_creating")}</p>
      </>
    );
  }
  return (
    <>
      <section className="cm-editor-group">
        <h2>{t("web.editor.profile.heading")}</h2>
        <p className="cm-editor-hint">{data.provider} · {data.familyLabel}</p>
        <div className="cm-editor-groups" data-columns="2">
          {name}
          <div className="cm-editor-field">
            <Label htmlFor="profile-timeout">{t("web.editor.profile.timeout_seconds")}</Label>
            <Input id="profile-timeout" data-field="timeoutSeconds" data-key="profile:timeout" inputMode="numeric" value={draft.timeoutSeconds} maxLength={6} autoComplete="off" disabled={disabled} onChange={(e) => change({ timeoutSeconds: e.target.value })} />
            {problem("timeoutSeconds")}
          </div>
        </div>
        <div className="cm-editor-field">
          <Label htmlFor="profile-url">{t("web.editor.profile.api_url")}</Label>
          <Input id="profile-url" data-field="baseUrl" data-key="profile:baseUrl" type="url" value={draft.baseUrl} maxLength={2048} autoComplete="off" spellCheck={false} disabled={disabled}
            aria-invalid={errors["baseUrl"] !== undefined} onChange={(e) => change({ baseUrl: e.target.value })} />
          {problem("baseUrl")}
          <p className="cm-editor-hint">{t("web.editor.profile.address_change_removes_keys")}</p>
        </div>
      </section>
    </>
  );
}
