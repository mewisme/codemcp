// The custom gateway template editor: a name, a protocol and a base URL, saved without any key. No vscode import.
import { t } from "../../../i18n.js";
import { FAMILIES, FAMILY_LABEL, faultText, validateBaseUrl, validateName, type Family, type Template } from "../../model-api.js";
import type { ModelApiFlowDeps } from "../../model-api-flow.js";
import { normalizedUrl, providersOf, saveTemplate } from "../../profile-flow.js";
import { shown } from "../../oauth-consent.js";
import { templateKey } from "../../resource-lock.js";
import type { EditorAdapter, Loaded } from "../adapter.js";
import type { ReviewModel, ReviewRow } from "../protocol.js";

export interface GatewayDraft { label: string; family: Family; baseUrl: string }

export interface GatewayPageData {
  mode: "create" | "edit";
  families: { value: Family; label: string }[];
  /** Profiles made from this template: they keep their own copy of the address. */
  profiles: string[];
  /** The gateway's digest of what was loaded; the save names it. */
  revision: string;
}

/** A key after its usual prefix. Words joined by dashes (`sk-telecom-gateway`) are a name: a key has digits or both letter cases. */
const holdsKey = (v: string): boolean =>
  [...v.matchAll(/\b(?:sk|key|ghp|gho|xox[abp])[-_]([\w-]{12,})/gi)].some(([, rest = ""]) => /\d/.test(rest) || (/[a-z]/.test(rest) && /[A-Z]/.test(rest)));

/** Keys and passwords must never reach a draft: they are only typed into a masked dialog. */
export const holdsSecret = (v: string): boolean =>
  holdsKey(v)
  || /\bAIza[\w-]{20,}|\bBearer\s+\S{8,}/i.test(v)
  || /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(v.trim())
  || /[?&#](?:api[-_]?key|key|token|secret|password|access[-_]?token)=/i.test(v);

/** A plain record with exactly these string fields, none too long and none holding a secret. */
export function textFields<K extends string>(raw: unknown, limits: Record<K, number>): Record<K, string> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const keys = Object.keys(limits) as K[];
  if (Object.keys(raw).some((k) => !(keys as string[]).includes(k))) return undefined;
  const out = {} as Record<K, string>;
  for (const k of keys) {
    const v: unknown = Reflect.get(raw, k);
    if (typeof v !== "string" || v.length > limits[k] || holdsSecret(v)) return undefined;
    out[k] = v;
  }
  return out;
}

const customOf = (d: ModelApiFlowDeps, id: string): Template | undefined => d.state().endpoints?.templates.find((p) => p.id === id && !p.builtIn);
const moved = (saved: GatewayDraft, draft: GatewayDraft): boolean => saved.family !== draft.family || normalizedUrl(saved.baseUrl) !== normalizedUrl(draft.baseUrl);
const rows = (saved: GatewayDraft, draft: GatewayDraft): ReviewRow[] => [
  { label: t("editor.gateway.name"), current: saved.label, proposed: draft.label, changed: saved.label !== draft.label },
  { label: t("presentation.model_api_page.protocol"), current: FAMILY_LABEL(saved.family), proposed: FAMILY_LABEL(draft.family), changed: saved.family !== draft.family },
  { label: t("presentation.model_api_page.address"), current: saved.baseUrl, proposed: draft.baseUrl, changed: saved.baseUrl !== draft.baseUrl },
];

/** What saving a moved gateway leaves behind; `undefined` when nothing needs a confirmation. */
function consent(draft: GatewayDraft, loaded: Loaded<GatewayDraft>): { impact: string; review: ReviewModel } | undefined {
  const data = loaded.data as GatewayPageData;
  const next: GatewayDraft = { ...draft, label: draft.label.trim(), baseUrl: draft.baseUrl.trim() };
  if (data.mode !== "edit" || validateBaseUrl(next.baseUrl) !== undefined || !moved(loaded.draft, next)) return undefined;
  const review: ReviewModel = {
    title: t("editor.gateway.review_title"),
    note: t("editor.gateway.review_note"),
    rows: rows(loaded.draft, next),
    ...(data.profiles.length > 0 ? { warnings: [{ tone: "warn" as const, title: t("ui.profile_flow.profiles_keep_their_old_address", { count: data.profiles.length }), text: data.profiles.map((p) => shown(p, 48)).join(", ") }] } : {}),
    confirmLabel: t("editor.gateway.save"),
  };
  return { impact: JSON.stringify(review), review };
}

export function createGatewayAdapter(d: ModelApiFlowDeps & Pick<EditorAdapter, "watch">): EditorAdapter<GatewayDraft> {
  return {
    kind: "gateway",
    consent,
    ...(d.watch ? { watch: d.watch } : {}),
    home: { route: "subagent", tab: "models" },
    identity: (target) => target.id ?? "new",
    resourceKey: (target) => (target.id === undefined ? "gateway:new" : templateKey(target.id)),
    async load(target) {
      await d.refresh();
      const state = d.state().endpoints;
      if (!state) throw new Error(t("ui.model_api_flow.the_gateway_has_not_reported_the_model_endpoints"));
      if (state.fault !== null) throw new Error(faultText(state.fault));
      const saved = target.id === undefined ? undefined : customOf(d, target.id);
      if (target.id !== undefined && !saved) return { gone: t("ui.profile_flow.that_provider_no_longer_exists") };
      const draft: GatewayDraft = saved ? { label: saved.label, family: saved.family, baseUrl: saved.baseUrl } : { label: "", family: "openai-chat", baseUrl: "" };
      const data: GatewayPageData = { mode: saved ? "edit" : "create", families: FAMILIES.map((f) => ({ value: f, label: FAMILY_LABEL(f) })), profiles: saved?.profiles ?? [], revision: saved?.revision ?? "" };
      return {
        draft,
        data,
        revision: saved ? JSON.stringify([saved.revision, saved.label, saved.family, saved.baseUrl]) : "new",
        title: saved ? shown(saved.label, 80) : t("editor.gateway.create_title"),
        crumb: t("editor.gateway.crumb"),
      };
    },
    decode(raw) {
      if (typeof raw !== "object" || raw === null) return undefined;
      const { family, ...rest } = raw as Record<string, unknown>;
      const text = textFields(rest, { label: 120, baseUrl: 2048 });
      if (!text || !(FAMILIES as readonly unknown[]).includes(family)) return undefined;
      return { label: text.label, family: family as Family, baseUrl: text.baseUrl };
    },
    describe(draft) {
      const name = validateName(draft.label);
      const bad = validateBaseUrl(draft.baseUrl);
      return {
        primary: t("editor.gateway.save"),
        disabled: name !== undefined || bad !== undefined,
        // A field still empty is not a mistake yet.
        errors: { ...(draft.label.trim() !== "" && name !== undefined ? { label: name } : {}), ...(draft.baseUrl !== "" && bad !== undefined ? { baseUrl: bad } : {}) },
        footnote: t("editor.gateway.footnote"),
      };
    },
    compare: (current, mine) => rows(current.draft, mine),
    async submit({ target, draft, loaded, confirmed }) {
      const data = loaded.data as GatewayPageData;
      const next: GatewayDraft = { ...draft, label: draft.label.trim(), baseUrl: draft.baseUrl.trim() };
      const asked = confirmed ? undefined : consent(draft, loaded);
      if (asked) return { type: "review", review: asked.review };
      const saved = await saveTemplate(d, { id: target.id ?? "", ...next }, target.id === undefined ? undefined : data.revision);
      if (!saved || !providersOf(d.state().endpoints ?? { templates: [] }).some((p) => p.id === saved.id)) return { type: "errors", banner: { tone: "error", title: t("ui.profile_flow.the_provider_was_not_saved") } };
      return { type: "done", created: saved.id, focus: { route: "subagent", tab: `templates:${saved.id}`, id: saved.id } };
    },
  };
}
