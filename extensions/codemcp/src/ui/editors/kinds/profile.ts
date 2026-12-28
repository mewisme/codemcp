// The model profile editor. Create: pick a provider and a name, then the key is asked in a masked dialog as the last step.
// Edit: the name, address and timeout of one profile; moving the address is reviewed and the keys are asked again. No vscode import.
import { t } from "../../../i18n.js";
import { FAMILY_LABEL, MAX_ENDPOINTS, faultText, isEndpointId, validateBaseUrl, validateName, validateSecret, validateWholeNumber, type Endpoint, type Family } from "../../model-api.js";
import type { ModelApiFlowDeps } from "../../model-api-flow.js";
import { createProfile, keyedAccounts, keyedHeaders, normalizedUrl, providersOf, updateProfile } from "../../profile-flow.js";
import { shown } from "../../oauth-consent.js";
import { endpointKey } from "../../resource-lock.js";
import type { EditorAdapter, Loaded, SubmitContext, Outcome } from "../adapter.js";
import type { ReviewModel, ReviewRow } from "../protocol.js";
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
  { label: t("presentation.model_api_page.address"), current: saved.baseUrl, proposed: draft.baseUrl, changed: saved.baseUrl !== draft.baseUrl },
  { label: t("presentation.model_api_page.timeout"), current: saved.timeoutSeconds, proposed: draft.timeoutSeconds, changed: saved.timeoutSeconds !== draft.timeoutSeconds },
];

export interface ProfileAdapterDeps extends ModelApiFlowDeps {
  /** Opens a new gateway editor that hands what it saves back to the draft `origin`. */
  openGateway(origin: string): Promise<void>;
  /** Calls `listener` when the endpoint list changed. */
  watch?(listener: () => void): { dispose(): void };
}

export function createProfileAdapter(d: ProfileAdapterDeps): EditorAdapter<ProfileFormDraft> {
  async function create({ draft, loaded, dialogs }: SubmitContext<ProfileFormDraft>): Promise<Outcome<ProfileFormDraft>> {
    const data = loaded.data as Extract<ProfilePageData, { mode: "create" }>;
    const provider = data.providers.find((p) => p.id === draft.templateId);
    if (!provider) return { type: "errors", errors: { templateId: t("ui.profile_flow.that_provider_no_longer_exists") } };
    if ((d.state().endpoints?.endpoints.length ?? 0) >= MAX_ENDPOINTS) return { type: "errors", banner: { tone: "error", title: t("ui.model_api_flow.there_are_too_many_endpoints") } };
    // A gateway of your own may work without a key; a preset provider never does.
    const keyless = provider.builtIn ? false : await dialogs.choose<boolean>(t("editor.profile.key_choice_title", { provider: shown(provider.label, 60) }), t("editor.profile.key_choice_note", { address: shown(provider.baseUrl, 200) }), [
      { label: t("editor.profile.create_with_key"), value: false },
      { label: t("editor.profile.create_without_key"), description: t("editor.profile.create_without_key_detail"), value: true },
    ], t("editor.profile.continue"));
    if (keyless === undefined) return { type: "cancelled" };
    // The destination is part of the question: the key is typed for exactly what the dialog names.
    const key = keyless ? "" : await dialogs.input({
      title: t("ui.profile_flow.api_key_of_provider", { provider: shown(provider.label, 60) }),
      prompt: `${t("editor.profile.key_goes_to", { address: shown(provider.baseUrl, 200), protocol: provider.familyLabel })} ${t("ui.model_api_flow.it_is_kept_in_the_editor_s_secret_storage_and_never_shown_again")}`,
      password: true,
      validate: validateSecret,
    });
    if (key === undefined) return { type: "cancelled" };
    const id = await createProfile(d, { templateId: provider.id, name: draft.name, key, family: provider.family, baseUrl: provider.baseUrl });
    if (id === undefined) return { type: "errors", banner: { tone: "error", title: t("editor.profile.not_created"), text: t("editor.profile.not_created_detail") } };
    return { type: "done", created: id, focus: { route: "subagent", tab: `open:${id}`, id } };
  }

  /** What moving a profile to another address takes with it; `undefined` when nothing needs a confirmation. */
  function consent(draft: ProfileFormDraft, loaded: Loaded<ProfileFormDraft>): { impact: string; review: ReviewModel } | undefined {
    const data = loaded.data as ProfilePageData;
    const next = { ...draft, name: draft.name.trim(), baseUrl: draft.baseUrl.trim() };
    if (data.mode !== "edit" || validateBaseUrl(next.baseUrl) !== undefined || normalizedUrl(next.baseUrl) === normalizedUrl(loaded.draft.baseUrl)) return undefined;
    const lost = [
      ...(data.keys.length > 0 ? [t("editor.profile.keys_asked_again", { names: data.keys.join(", ") })] : []),
      ...(data.headers.length > 0 ? [t("editor.profile.header_values_removed", { names: data.headers.join(", ") })] : []),
    ];
    const review: ReviewModel = {
      title: t("ui.profile_flow.move_the_profile_to_a_new_address_question"),
      note: t("ui.profile_flow.its_keys_are_removed_and_you_enter_them_again", { address: shown(next.baseUrl, 200) }),
      rows: rows(loaded.draft, next),
      ...(lost.length > 0 ? { warnings: lost.map((title) => ({ tone: "warn" as const, title })) } : {}),
      confirmLabel: t("ui.profile_flow.change_address_and_remove_keys"),
    };
    return { impact: JSON.stringify(review), review };
  }

  async function edit({ target, draft, loaded, confirmed }: SubmitContext<ProfileFormDraft>): Promise<Outcome<ProfileFormDraft>> {
    const e = d.state().endpoints?.endpoints.find((x) => x.id === target.id);
    const gone = { type: "errors", banner: { tone: "error", title: t("ui.model_api_flow.that_endpoint_no_longer_exists") } } as const;
    if (!e) return gone;
    const next = { ...draft, name: draft.name.trim(), baseUrl: draft.baseUrl.trim() };
    const moved = normalizedUrl(next.baseUrl) !== normalizedUrl(e.baseUrl);
    const timeoutMs = next.timeoutSeconds.trim() === secondsOf(e) ? e.timeoutMs : Number(next.timeoutSeconds.trim()) * 1000;
    const done: Outcome<ProfileFormDraft> = { type: "done", focus: { route: "subagent", tab: `open:${e.id}`, id: e.id } };
    if (!moved && next.name === e.label && timeoutMs === e.timeoutMs) return done;
    const asked = confirmed ? undefined : consent(draft, loaded);
    if (asked) return { type: "review", review: asked.review };
    const data = loaded.data as Extract<ProfilePageData, { mode: "edit" }>;
    const outcome = await updateProfile(d, e.id, { label: next.name, baseUrl: moved ? next.baseUrl : e.baseUrl, timeoutMs }, { creationId: e.creationId, label: e.label, baseUrl: e.baseUrl, timeoutMs: e.timeoutMs, keys: data.keys, headers: data.headers });
    if (outcome === "saved") return done;
    if (outcome === "gone") return gone;
    return { type: "errors", banner: outcome === "conflict" ? { tone: "warn", title: t("ui.model_api_flow.changed_elsewhere") } : { tone: "error", title: t("ui.profile_flow.the_profile_was_not_changed") } };
  }

  return {
    kind: "profile",
    consent,
    ...(d.watch ? { watch: d.watch } : {}),
    home: { route: "subagent", tab: "models" },
    identity: (target) => target.id ?? "new",
    resourceKey: (target) => (target.id === undefined ? "profile:new" : endpointKey(target.id)),
    async load(target) {
      await d.refresh();
      const state = d.state().endpoints;
      if (!state) throw new Error(t("ui.model_api_flow.the_gateway_has_not_reported_the_model_endpoints"));
      if (state.fault !== null) throw new Error(faultText(state.fault));
      const crumb = t("editor.profile.crumb");
      if (target.id === undefined) {
        const providers = providersOf(state).map((p): ProfileProvider => ({ id: p.id, label: p.label, family: p.family, familyLabel: FAMILY_LABEL(p.family), baseUrl: p.baseUrl, builtIn: p.builtIn }));
        const chosen = providers.find((p) => p.id === target.scope) ?? providers[0];
        const data: ProfilePageData = { mode: "create", providers };
        return { draft: { templateId: chosen?.id ?? "", name: "", baseUrl: "", timeoutSeconds: "" }, data, revision: "new", title: t("editor.profile.create_title"), crumb };
      }
      const e = state.endpoints.find((x) => x.id === target.id);
      if (!e) return { gone: t("ui.model_api_flow.that_endpoint_no_longer_exists") };
      const data: ProfilePageData = {
        mode: "edit",
        provider: e.template?.label ?? t("presentation.endpoints_page.no_saved_provider"),
        familyLabel: FAMILY_LABEL(e.family),
        keys: keyedAccounts(d, e),
        headers: keyedHeaders(d, e),
      };
      return {
        draft: { templateId: "", name: e.label, baseUrl: e.baseUrl, timeoutSeconds: secondsOf(e) },
        data,
        revision: JSON.stringify([e.creationId, e.label, e.family, e.baseUrl, e.timeoutMs]),
        title: shown(e.label !== "" ? e.label : e.id, 80),
        crumb,
      };
    },
    decode(raw) {
      if (typeof raw !== "object" || raw === null) return undefined;
      const { templateId, ...rest } = raw as Record<string, unknown>;
      const text = textFields(rest, { name: 120, baseUrl: 2048, timeoutSeconds: 6 });
      // An id picked from the list, not typed text: whatever a saved provider is called, it holds no key.
      if (!text || (templateId !== "" && !isEndpointId(templateId))) return undefined;
      return { templateId, ...text };
    },
    describe(draft, loaded) {
      const data = loaded.data as ProfilePageData;
      if (data.mode === "create") {
        const provider = data.providers.find((p) => p.id === draft.templateId);
        // Without a name the profile gets the one of its provider.
        const name = draft.name.trim() === "" ? undefined : validateName(draft.name);
        return { primary: provider?.builtIn === false ? t("editor.profile.create") : t("editor.profile.enter_key_and_create"), disabled: !provider || name !== undefined, footnote: t("editor.profile.nothing_created_yet"), ...(name !== undefined ? { errors: { name } } : {}) };
      }
      const errors: Record<string, string> = {};
      const name = validateName(draft.name);
      if (name !== undefined) errors["name"] = name;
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
