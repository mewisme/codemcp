// The two forms of Model endpoints: the draft of a new profile (provider, name, key) and a saved provider (address and
// protocol, never a key). Nothing is written until the person sends the form; the key is held only in this component's state,
// never in the saved page state, and goes to the host once.
import * as React from "react";
import "@/theme/endpoints.css";
import type { Block } from "@/ui/presentation/blocks";
import { send } from "@/lib/bridge";
import { t } from "@/lib/i18n";
import { Icon } from "@/components/app/icon";
import { press } from "@/components/app/press";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Family } from "@/ui/backends";
import { enterSubmits } from "@/webview/control-center/submit-keys";

type Create = Extract<Block, { t: "endpointCreate" }>;
type Provider = Extract<Block, { t: "providerForm" }>;

export function EndpointCreateForm({ b }: { b: Create }) {
  const [selected, setSelected] = React.useState(b.selected ?? b.providers[0]?.id ?? "");
  const [name, setName] = React.useState("");
  // The key belongs to the address shown when it was typed; another provider or a changed address empties the field.
  const [typed, setTyped] = React.useState({ to: "", value: "" });
  const provider = b.providers.find((p) => p.id === selected);
  const to = provider === undefined ? "" : `${provider.family} ${provider.baseUrl}`;
  const key = typed.to === to ? typed.value : "";
  const required = provider?.builtIn !== false;
  const ready = provider !== undefined && (!required || key.trim() !== "");
  const groups = [
    { title: t("web.endpoints.providers"), items: b.providers.filter((p) => p.builtIn) },
    { title: t("web.endpoints.saved"), items: b.providers.filter((p) => !p.builtIn) },
  ];
  const submit = (): void => {
    if (ready) send({ type: "endpoint.create", templateId: selected, name, key, family: provider.family, baseUrl: provider.baseUrl });
  };
  return (
    <form className="cc-endpoint-create" onKeyDown={enterSubmits(submit)} aria-label={t("web.endpoints.add_profile")}>
      <div className="cc-endpoint-picker">
        <RadioGroup value={selected} onValueChange={(id) => { setSelected(id); setTyped({ to: "", value: "" }); }} aria-label={t("web.endpoints.providers")} className="cc-endpoint-providers">
          {groups.map((g) => g.items.length === 0 ? null : (
            <fieldset key={g.title} className="cc-endpoint-group">
              <legend>{g.title}</legend>
              <div className="cc-endpoint-options">
                {g.items.map((p) => (
                  <Label key={p.id} className="cc-endpoint-option" data-selected={p.id === selected ? "true" : undefined}>
                    <RadioGroupItem value={p.id} data-key={`provider:${p.id}`} />
                    <span className="min-w-0">
                      <span className="block">{p.label}</span>
                      {p.builtIn ? null : <span className="cc-endpoint-url">{p.baseUrl}</span>}
                    </span>
                  </Label>
                ))}
              </div>
            </fieldset>
          ))}
        </RadioGroup>
        <div className="cc-endpoint-links">
          <Button type="button" variant="ghost" size="sm" data-key="endpoint-custom" onClick={() => press(b.custom)}><Icon name={b.custom.icon} />{b.custom.label}</Button>
          <Button type="button" variant="ghost" size="sm" data-key="endpoint-manage" onClick={() => press(b.manage)}><Icon name={b.manage.icon} />{b.manage.label}</Button>
        </div>
      </div>
      <div className="cc-endpoint-fields">
        {provider === undefined ? null : <p className="cc-endpoint-provider"><strong>{provider.label}</strong><span className="cc-endpoint-url">{provider.baseUrl}</span></p>}
        <Label htmlFor="endpoint-name">{t("web.endpoints.profile_name")}</Label>
        <Input id="endpoint-name" data-key="endpoint-name" value={name} maxLength={120} autoComplete="off" placeholder={provider?.label ?? ""} onChange={(e) => setName(e.target.value)} />
        <Label htmlFor="endpoint-key">{required ? t("web.endpoints.api_key_required") : t("web.endpoints.api_key_optional")}</Label>
        <Input id="endpoint-key" data-key="endpoint-key" type="password" value={key} maxLength={4096} autoComplete="new-password" spellCheck={false} required={required} aria-describedby="endpoint-key-note" onChange={(e) => setTyped({ to, value: e.target.value })} />
        <p id="endpoint-key-note" className="cc-endpoint-note">{required ? t("web.endpoints.key_is_kept_in_secret_storage") : t("web.endpoints.key_can_be_added_later")}</p>
        <div className="cc-endpoint-footer">
          <Button type="button" variant="outline" data-key="endpoint-cancel" onClick={() => press(b.cancel)}>{b.cancel.label}</Button>
          <Button type="button" onClick={submit} data-key="endpoint-create" disabled={!ready}><Icon name="add" />{t("web.endpoints.create_profile")}</Button>
        </div>
        <p className="cc-endpoint-note">{t("web.endpoints.nothing_is_created_yet")}</p>
      </div>
    </form>
  );
}

export function ProviderForm({ b }: { b: Provider }) {
  const [label, setLabel] = React.useState(b.label);
  const [baseUrl, setBaseUrl] = React.useState(b.baseUrl);
  const [family, setFamily] = React.useState(b.family);
  const ready = label.trim() !== "" && baseUrl.trim() !== "";
  const submit = (): void => {
    if (ready) send({ type: "endpoint.template", id: b.id, label, family: family as Family, baseUrl });
  };
  return (
    <form className="cc-endpoint-fields cc-endpoint-provider-form" onKeyDown={enterSubmits(submit)} aria-label={t("web.endpoints.provider")}>
      <Label htmlFor="provider-name">{t("web.endpoints.provider_name")}</Label>
      <Input id="provider-name" data-key="provider-name" value={label} maxLength={120} autoComplete="off" onChange={(e) => setLabel(e.target.value)} />
      <Label htmlFor="provider-url">{t("web.endpoints.api_url")}</Label>
      <Input id="provider-url" data-key="provider-url" type="url" value={baseUrl} maxLength={2048} autoComplete="off" spellCheck={false} onChange={(e) => setBaseUrl(e.target.value)} />
      <Label htmlFor="provider-family">{t("web.endpoints.protocol")}</Label>
      <Select value={family} onValueChange={setFamily}>
        <SelectTrigger id="provider-family" data-key="provider-family"><SelectValue /></SelectTrigger>
        <SelectContent>{b.families.map((f) => <SelectItem key={f.value} value={f.value}>{f.label}</SelectItem>)}</SelectContent>
      </Select>
      <p className="cc-endpoint-note">{t("web.endpoints.only_name_protocol_and_address")}</p>
      <div className="cc-endpoint-footer">
        {b.remove ? <Button type="button" variant="destructive" data-key="provider-remove" onClick={() => press(b.remove!)}><Icon name={b.remove.icon} />{b.remove.label}</Button> : null}
        {b.createProfile ? <Button type="button" variant="outline" data-key="provider-create-profile" onClick={() => press(b.createProfile!)}><Icon name={b.createProfile.icon} />{b.createProfile.label}</Button> : null}
        <Button type="button" onClick={submit} data-key="provider-save" disabled={!ready}><Icon name="check" />{t("web.endpoints.save_gateway")}</Button>
      </div>
    </form>
  );
}
