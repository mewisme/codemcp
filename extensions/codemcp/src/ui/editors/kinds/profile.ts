// The model profile editor. Create: pick a provider and a name, then the key is asked in a masked dialog as the last step.
// Edit: the name, address and timeout of one profile; moving the address is reviewed and the keys are asked again. No vscode import.
import { t } from "../../../i18n.js";
import { FAMILY_LABEL, MAX_ENDPOINTS, validateBaseUrl, validateSecret, validateWholeNumber, type Endpoint, type Family } from "../../backends.js";
import type { BackendsFlowDeps } from "../../backends-flow.js";
import { createProfile, keyedAccounts, normalizedUrl, providersOf, updateProfile } from "../../profile-flow.js";
import { shown } from "../../oauth-consent.js";
import type { EditorAdapter, SubmitContext, Outcome } from "../adapter.js";
import type { ReviewRow } from "../protocol.js";
import { textFields } from "./gateway.js";

/** `templateId` is the provider of a new profile; `baseUrl` and `timeoutSeconds` belong to an existing one. */
export interface ProfileFormDraft { templateId: string; name: string; baseUrl: string; timeoutSeconds: string }

export interface ProfileProvider { id: string; label: string; family: Family; familyLabel: string; baseUrl: string; builtIn: boolean }

export type ProfilePageData =
  | { mode: "create"; providers: ProfileProvider[] }
  | { mode: "edit"; provider: string; familyLabel: string; keys: string[]; headers: string[] };

const validTimeout = validateWholeNumber(1, 600);
const secondsOf = (e: Endpoint): string => String(Math.round(e.timeoutMs / 1000));
const rows = (saved: ProfileFormDraft, draft: ProfileFormDraft): ReviewRow[] => [
  { label: t("ui.profile_flow.profile_name"), current: saved.name, proposed: draft.name, changed: saved.name !== draft.name },
  { label: t("presentation.backends_page.address"), current: saved.baseUrl, proposed: draft.baseUrl, changed: saved.baseUrl !== draft.baseUrl },
  { label: t("presentation.backends_page.timeout"), current: saved.timeoutSeconds, proposed: draft.timeoutSeconds, changed: saved.timeoutSeconds !== draft.timeoutSeconds },
];

export interface ProfileAdapterDeps extends BackendsFlowDeps {
  /** Opens a new gateway editor that hands what it saves back to the draft `origin`. */
  openGateway(origin: string): Promise<void>;
}

export function createProfileAdapter(d: ProfileAdapterDeps): EditorAdapter<ProfileFormDraft> {
  async function create({ target, draft, loaded, dialogs }: SubmitContext<ProfileFormDraft>): Promise<Outcome<ProfileFormDraft>> {
    const data = loaded.data as Extract<ProfilePageData, { mode: "create" }>;
    const provider = data.providers.find((p) => p.id === draft.templateId);
    if (!provider) return { type: "errors", errors: { templateId: t("ui.profile_flow.that_provider_no_longer_exists") } };
    if ((d.state().endpoints?.endpoints.length ?? 0) >= MAX_ENDPOINTS) return { type: "errors", banner: { tone: "error", title: t("ui.backends_flow.there_are_too_many_endpoints") } };
    // The destination is part of the question: the key is typed for exactly what the dialog names.
    const key = await dialogs.input({
      title: t("ui.profile_flow.api_key_of_provider", { provider: shown(provider.label, 60) }),
      prompt: `${t("editor.profile.key_goes_to", { address: shown(provider.baseUrl, 200), protocol: provider.familyLabel })} ${provider.builtIn ? t("ui.backends_flow.it_is_kept_in_the_editor_s_secret_storage_and_never_shown_again") : t("ui.profile_flow.leave_empty_to_add_the_key_later")}`,
      password: true,
      validate: (v) => (v.trim() === "" && !provider.builtIn ? undefined : validateSecret(v)),
    });
    if (key === undefined) return { type: "cancelled" };
    const id = await createProfile(d, { templateId: provider.id, name: draft.name, key, family: provider.family, baseUrl: provider.baseUrl });
    if (id === undefined) return { type: "errors", banner: { tone: "error", title: t("editor.profile.not_created"), text: t("editor.profile.not_created_detail") } };
    return { type: "done", created: id, focus: { route: "backends", tab: target.backend === undefined ? `open:${id}` : `from:${target.backend}:back` } };
  }

  async function edit({ target, draft, loaded, confirmed }: SubmitContext<ProfileFormDraft>): Promise<Outcome<ProfileFormDraft>> {
    const e = d.state().endpoints?.endpoints.find((x) => x.id === target.id);
    if (!e) return { type: "errors", banner: { tone: "error", title: t("ui.backends_flow.that_endpoint_no_longer_exists") } };
    const data = loaded.data as Extract<ProfilePageData, { mode: "edit" }>;
    const next = { ...draft, name: draft.name.trim(), baseUrl: draft.baseUrl.trim() };
    const moved = normalizedUrl(next.baseUrl) !== normalizedUrl(e.baseUrl);
    const timeoutMs = next.timeoutSeconds.trim() === secondsOf(e) ? e.timeoutMs : Number(next.timeoutSeconds.trim()) * 1000;
    const done: Outcome<ProfileFormDraft> = { type: "done", focus: { route: "backends", tab: `open:${e.id}` } };
    if (!moved && next.name === e.label && timeoutMs === e.timeoutMs) return done;
    if (moved && !confirmed) {
      const lost = [
        ...(data.keys.length > 0 ? [t("editor.profile.keys_asked_again", { names: data.keys.join(", ") })] : []),
        ...(data.headers.length > 0 ? [t("editor.profile.header_values_removed", { names: data.headers.join(", ") })] : []),
      ];
      return {
        type: "review",
        review: {
          title: t("ui.profile_flow.move_the_profile_to_a_new_address_question"),
          note: t("ui.profile_flow.its_keys_are_removed_and_you_enter_them_again", { address: shown(next.baseUrl, 200) }),
          rows: rows(loaded.draft, next),
          ...(lost.length > 0 ? { warnings: lost.map((title) => ({ tone: "warn" as const, title })) } : {}),
          confirmLabel: t("ui.profile_flow.change_address_and_remove_keys"),
        },
      };
    }
    if (!(await updateProfile(d, e.id, { label: next.name, baseUrl: moved ? next.baseUrl : e.baseUrl, timeoutMs }))) return { type: "errors", banner: { tone: "error", title: t("ui.profile_flow.the_profile_was_not_changed") } };
    return done;
  }

  return {
    kind: "profile",
    home: { route: "backends", tab: "endpoints" },
    identity: (target) => target.id ?? "new",
    async load(target) {
      await d.refresh();
      const state = d.state().endpoints;
      if (!state) throw new Error(t("ui.backends_flow.the_gateway_has_not_reported_the_model_endpoints"));
      const crumb = t("editor.profile.crumb");
      if (target.id === undefined) {
        const providers = providersOf(state).map((p): ProfileProvider => ({ id: p.id, label: p.label, family: p.family, familyLabel: FAMILY_LABEL(p.family), baseUrl: p.baseUrl, builtIn: p.builtIn }));
        const chosen = providers.find((p) => p.id === target.scope) ?? providers[0];
        const data: ProfilePageData = { mode: "create", providers };
        return { draft: { templateId: chosen?.id ?? "", name: "", baseUrl: "", timeoutSeconds: "" }, data, revision: "new", title: t("editor.profile.create_title"), crumb };
      }
      const e = state.endpoints.find((x) => x.id === target.id);
      if (!e) return { gone: t("ui.backends_flow.that_endpoint_no_longer_exists") };
      const data: ProfilePageData = {
        mode: "edit",
        provider: e.template?.label ?? t("presentation.endpoints_page.no_saved_provider"),
        familyLabel: FAMILY_LABEL(e.family),
        keys: keyedAccounts(d, e),
        headers: e.headers.filter((h) => h.hasSecret).map((h) => h.name),
      };
      return {
        draft: { templateId: "", name: e.label, baseUrl: e.baseUrl, timeoutSeconds: secondsOf(e) },
        data,
        revision: JSON.stringify([e.label, e.family, e.baseUrl, e.timeoutMs]),
        title: shown(e.label !== "" ? e.label : e.id, 80),
        crumb,
      };
    },
    decode: (raw) => textFields(raw, { templateId: 64, name: 120, baseUrl: 2048, timeoutSeconds: 6 }),
    describe(draft, loaded) {
      const data = loaded.data as ProfilePageData;
      if (data.mode === "create") {
        const provider = data.providers.find((p) => p.id === draft.templateId);
        return { primary: provider?.builtIn === false ? t("editor.profile.create") : t("editor.profile.enter_key_and_create"), disabled: !provider, footnote: t("editor.profile.nothing_created_yet") };
      }
      const errors: Record<string, string> = {};
      if (draft.name.trim() === "") errors["name"] = t("ui.profile_flow.use_at_most_120_characters");
      const url = validateBaseUrl(draft.baseUrl);
      if (url !== undefined) errors["baseUrl"] = url;
      const timeout = validTimeout(draft.timeoutSeconds);
      if (timeout !== undefined) errors["timeoutSeconds"] = timeout;
      return { primary: t("editor.profile.save"), disabled: Object.keys(errors).length > 0, errors };
    },
    compare: (current, mine) => (mine.templateId === "" ? rows(current.draft, mine) : []),
    submit: (ctx) => (ctx.target.id === undefined ? create(ctx) : edit(ctx)),
    async action(id, _arg, ctx) {
      if (id === "addGateway" && ctx.draftId !== undefined) await d.openGateway(ctx.draftId);
      return undefined;
    },
    receive: (draft, from, created) => (from === "gateway" ? { ...draft, templateId: created } : draft),
  };
}
