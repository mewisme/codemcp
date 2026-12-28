// The life of a model profile and of the saved providers it is made from. Free of `vscode`; the dialog helpers and the gateway
// are injected. The fields are filled in the profile and gateway form editors; nothing is written until they are submitted; a key that cannot be stored removes the profile that
// was just made (and nothing else); a key that cannot be delivered or a provider that refuses it keeps the profile, with Retry
// and Edit key. A key is bound to the address it was typed for (see endpoint-credentials.ts).
import { t } from "../i18n.js";
import {
  MAX_ENDPOINTS, PROVIDER_PRESETS, WORKLOADS, WORKLOAD_LABEL, parseDiscovered, parseRemovePreview, unreadable, MAX_NAME, validateBaseUrl, validateName, validateSecret,
  type Endpoint, type EndpointsState, type Family, type RemovePreview, type Template, type Workload,
} from "./model-api.js";
import { call, endpointsOf, freshEndpoint, pickEndpoint, putEndpoint, reasonOf, refusedText, wireEndpoint, type ModelApiFlowDeps, type WriteOutcome } from "./model-api-flow.js";
import { endpointKey, templateKey, withResource } from "./resource-lock.js";
import { ProtocolError } from "@codemcp/protocol";
import { destinationOf, keyOfAccount, keyOfHeader } from "./endpoint-credentials.js";
import { shown } from "./oauth-consent.js";
import type { Choice } from "./operations-flow.js";

const DEFAULT_ACCOUNT = "main";
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 120_000;

/** A new profile as the owner drafted it. `family` and `baseUrl` are what the owner was shown; `key` is empty only for a custom provider saved for later. */
export interface ProfileDraft { templateId: string; name: string; key: string; family: Family; baseUrl: string }

/** The providers to pick from: what the gateway lists, else the built-in presets (a gateway that lists no templates). */
export function providersOf(s: Pick<EndpointsState, "templates">): Template[] {
  return s.templates.length > 0 ? s.templates : PROVIDER_PRESETS.map((p): Template => ({ ...p, builtIn: true, profiles: [], revision: "", creationId: "" }));
}

const freeId = (base: string, taken: ReadonlySet<string>): { id: string; n: number } => {
  let n = 1;
  while (taken.has(n === 1 ? base : `${base}-${n}`)) n += 1;
  return { id: n === 1 ? base : `${base}-${n}`, n };
};
const slug = (label: string): string => label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28).replace(/-+$/, "") || "gateway";

const secretPrompt = (title: string): { title: string; prompt: string; password: true; validate: typeof validateSecret } => ({ title, prompt: t("ui.model_api_flow.it_is_kept_in_the_editor_s_secret_storage_and_never_shown_again"), password: true, validate: validateSecret });
export const keyTitle = (endpoint: string, account: string): string => t("ui.model_api_flow.api_key_for_account_on_endpoint", { account: shown(account, 32), endpoint: shown(endpoint, 48) });

// ------------------------------------------------------------------------------------------------ deliver and discover

type Recovery = "retry" | "editKey";

/** Asks what to do after a failure; a rejected key puts Edit key first. Dismissing keeps the profile as it is. */
function recover(d: ModelApiFlowDeps, title: string, detail: string, authFailure: boolean): Promise<Recovery | undefined> {
  const items: Choice<Recovery>[] = [{ label: t("ui.profile_flow.retry"), value: "retry" }, { label: t("ui.profile_flow.edit_key"), value: "editKey" }];
  return d.ui.choose<Recovery>(title, detail, authFailure ? items.reverse() : items);
}

/** Sends the stored key and finds the models with it, offering Retry and Edit key until it works or the owner stops. */
export async function connectAccount(d: ModelApiFlowDeps, endpoint: string, account: string): Promise<void> {
  for (;;) {
    let failure: { title: string; detail: string; auth: boolean };
    let delivered = false;
    try {
      if ((await d.credentials.deliverKey(endpoint, account)) === "detached") {
        await d.refresh();
        d.ui.info(t("ui.model_api_flow.the_key_was_saved_and_will_be_sent_when_the_gateway_is_attached"));
        return;
      }
      delivered = true;
      const raw = await d.ui.progress(t("ui.model_api_flow.finding_models", { endpoint: shown(endpoint, 48) }), () => d.gateway("model.endpoint.discover", { endpoint, account }));
      await d.refresh();
      if (raw["ok"] !== false) {
        const found = parseDiscovered(raw);
        if (!found) throw unreadable(t("ui.model_api_flow.a_list_of_models"));
        const state = d.state().endpoints?.endpoints.find((e) => e.id === endpoint)?.state;
        d.ui.info(state === "discovered" ? t("ui.profile_flow.found_models_none_usable", { count: found.length }) : t("ui.profile_flow.ready_with_models", { count: found.length }));
        return;
      }
      const errorClass = typeof raw["errorClass"] === "string" ? raw["errorClass"] : "";
      const message = typeof raw["message"] === "string" ? raw["message"] : "";
      failure = { title: t("ui.profile_flow.the_key_was_delivered_but_models_could_not_be_listed"), detail: [errorClass, message].filter(Boolean).map((x) => shown(x, 200)).join(": ") || t("ui.model_api_flow.no_detail"), auth: errorClass === "auth" || errorClass === "permission" };
    } catch (e) {
      await d.refresh().catch(() => undefined);
      failure = { title: delivered ? t("ui.profile_flow.the_key_was_delivered_but_models_could_not_be_listed") : t("ui.profile_flow.the_key_was_saved_but_not_accepted"), detail: reasonOf(e), auth: false };
    }
    const next = await recover(d, failure.title, failure.detail, failure.auth);
    if (next === undefined) { d.ui.warn(t("common.failure_detail", { failure: failure.title, detail: failure.detail })); return; }
    if (next === "editKey" && !(await askAndStoreKey(d, endpoint, account))) return;
  }
}

/** Asks for a key in a hidden field and stores it for the address the profile had when asked. False when dismissed or not stored. */
async function askAndStoreKey(d: ModelApiFlowDeps, endpoint: string, account: string): Promise<boolean> {
  let e: Endpoint | undefined;
  try { e = await freshEndpoint(d, endpoint); } catch (err) { d.ui.warn(reasonOf(err)); return false; }
  if (!e) { d.ui.warn(t("ui.model_api_flow.that_endpoint_no_longer_exists")); return false; }
  const to = destinationOf(e);
  const value = await d.ui.input(secretPrompt(keyTitle(endpoint, account)));
  if (value === undefined) return false;
  return withResource(endpointKey(endpoint), async () => {
    try {
      // Removed while the key was typed: nothing is stored for what no longer exists.
      const now = await freshEndpoint(d, endpoint);
      if (!now?.accounts.some((a) => a.label === account)) { d.ui.warn(now ? t("ui.model_api_flow.that_account_no_longer_exists") : t("ui.model_api_flow.that_endpoint_no_longer_exists")); return false; }
      await d.credentials.storeKey(endpoint, account, value, to);
    } catch (err) { d.ui.warn(reasonOf(err)); await d.refresh().catch(() => undefined); return false; }
    return true;
  });
}

/** Adds or replaces the key of an account, then delivers it and finds the models. */
export async function askKey(d: ModelApiFlowDeps, endpoint: string, account: string): Promise<void> {
  if (await askAndStoreKey(d, endpoint, account)) await connectAccount(d, endpoint, account);
}

// ------------------------------------------------------------------------------------------------ create

/** Creates the profile of a confirmed draft. Returns its id, or `undefined` when nothing was created. */
export async function createProfile(d: ModelApiFlowDeps, draft: ProfileDraft): Promise<string | undefined> {
  const s = await endpointsOf(d);
  if (!s) return undefined;
  if (s.endpoints.length >= MAX_ENDPOINTS) { d.ui.warn(t("ui.model_api_flow.there_are_too_many_endpoints")); return undefined; }
  const template = providersOf(s).find((x) => x.id === draft.templateId);
  if (!template) { d.ui.warn(t("ui.profile_flow.that_provider_no_longer_exists")); return undefined; }
  if (template.family !== draft.family || template.baseUrl !== draft.baseUrl) { d.ui.warn(t("ui.profile_flow.that_provider_changed_enter_the_key_again")); return undefined; }
  const key = draft.key.trim();
  if (key === "" && template.builtIn) { d.ui.warn(t("ui.profile_flow.a_key_is_required_for_provider", { provider: shown(template.label, 60) })); return undefined; }
  if (key !== "") { const bad = validateSecret(key); if (bad !== undefined) { d.ui.warn(bad); return undefined; } }
  const taken = new Set(s.endpoints.map((e) => e.id));
  const { id, n } = freeId(template.id, taken);
  const name = draft.name.trim();
  if (name !== "") { const bad = validateName(name); if (bad !== undefined) { d.ui.warn(bad); return undefined; } }
  const suffix = n === 1 ? "" : ` ${n}`;
  const label = name || [...template.label].slice(0, MAX_NAME - suffix.length).join("") + suffix;
  const endpoint = { id, label, family: template.family, baseUrl: template.baseUrl, timeoutMs: DEFAULT_TIMEOUT_MS, headers: [], accounts: [{ label: DEFAULT_ACCOUNT, maxConcurrent: DEFAULT_CONCURRENCY }], models: [] };
  const made = await withResource(endpointKey(id), async () => {
    let refused = false;
    const sent = await call(d, "model.endpoint.upsert", { endpoint, create: true, templateId: template.id }, t("ui.model_api_flow.the_endpoint_was_not_added"),
      (e) => { refused = e instanceof ProtocolError && e.code === "InvalidRequest"; });
    // A refusal made nothing here: a profile with this id is someone else's.
    if (refused) return false;
    const found = d.state().endpoints?.endpoints.find((e) => e.id === id);
    // An answer that never came does not mean nothing was made: adopt exactly the keyless profile just asked for, so a retry cannot make a second one.
    if (sent === undefined && (!found || found.label !== label || found.family !== template.family || found.baseUrl !== template.baseUrl || found.accounts.some((a) => a.hasKey))) return false;
    if (key === "") return true;
    try {
      await d.credentials.storeKey(id, DEFAULT_ACCOUNT, key, destinationOf(template));
    } catch (e) {
      await rollbackCreate(d, id, found?.revision ?? "", reasonOf(e));
      return false;
    }
    return true;
  });
  if (!made) return undefined;
  if (key === "") { d.ui.info(t("ui.profile_flow.profile_saved_pending_key", { profile: shown(label, 60) })); return id; }
  d.ui.info(t("ui.model_api_flow.endpoint_added", { endpoint: shown(label, 60) }));
  await connectAccount(d, id, DEFAULT_ACCOUNT);
  return id;
}

/** The key of a profile that was just made could not be stored: remove that profile and nothing else. */
async function rollbackCreate(d: ModelApiFlowDeps, id: string, revision: string, why: string): Promise<void> {
  // Only the profile as it was made: one changed since is not this window's to remove, nor are its keys.
  const removed = (await call(d, "model.endpoint.remove", { id, ...(revision !== "" ? { expectedRevision: revision } : {}) }, t("ui.profile_flow.the_new_profile_could_not_be_removed"))) !== undefined;
  if (removed) await d.credentials.dropEndpoint({ id, accounts: [{ label: DEFAULT_ACCOUNT }], headers: [] }).catch(() => undefined);
  d.ui.warn(removed ? t("ui.profile_flow.the_key_was_not_saved_so_no_profile_was_created", { detail: why }) : t("ui.profile_flow.the_key_was_not_saved_the_profile_remains_without_a_key", { detail: why }));
}

// ------------------------------------------------------------------------------------------------ edit

export interface ProfileChange { label: string; baseUrl: string; timeoutMs: number }

/** The accounts of a profile that hold a key, here or at the gateway. */
export const keyedAccounts = (d: ModelApiFlowDeps, e: Endpoint): string[] =>
  e.accounts.filter((a) => a.hasKey || d.state().endpointSecrets?.saved.includes(keyOfAccount(e.id, a.label)) === true).map((a) => a.label);

/** The headers of a profile that hold a value, here or at the gateway. */
export const keyedHeaders = (d: ModelApiFlowDeps, e: Endpoint): string[] =>
  e.headers.filter((h) => h.hasSecret || d.state().endpointSecrets?.saved.includes(keyOfHeader(e.id, h.name)) === true).map((h) => h.name);

/** What the person changed a profile from, with the secrets a move was said to delete. */
export interface ProfileSeen extends ProfileChange { creationId: string; keys: readonly string[]; headers: readonly string[] }

const sameNames = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Changes a profile's own properties in one write over what is stored now; everything else (models, accounts, headers) stays
 * as it is stored. `seen` is what the person changed them from: when that is no longer stored, nothing is written. A key never
 * follows a profile to another address: after a move every stored secret is deleted and the keys are asked for again. The
 * caller has already had the move confirmed.
 */
export async function updateProfile(d: ModelApiFlowDeps, id: string, change: ProfileChange, seen: ProfileSeen): Promise<WriteOutcome | "failed"> {
  const failure = t("ui.profile_flow.the_profile_was_not_changed");
  let keyed: string[] | undefined;
  let left = 0;
  let outcome: WriteOutcome;
  try {
    outcome = await withResource(endpointKey(id), async (): Promise<WriteOutcome> => {
      const e = await freshEndpoint(d, id);
      if (!e) return "gone";
      if (e.creationId !== seen.creationId || e.label !== seen.label || e.baseUrl !== seen.baseUrl || e.timeoutMs !== seen.timeoutMs) return "conflict";
      const moved = normalizedUrl(change.baseUrl) !== normalizedUrl(e.baseUrl);
      const held = moved ? keyedAccounts(d, e) : undefined;
      // A move deletes every stored secret: only those the review listed.
      if (held && !(sameNames(held, seen.keys) && sameNames(keyedHeaders(d, e), seen.headers))) return "conflict";
      const written = await putEndpoint(d, e, wireEndpoint({ ...e, ...change }));
      if (written === "saved" && held) { keyed = held; left = await d.credentials.dropEndpoint(e); }
      return written;
    });
  } catch (e) {
    d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(e) }));
    return "failed";
  }
  if (outcome !== "saved") { d.ui.warn(refusedText(outcome, failure)); return outcome; }
  if (!keyed) { d.ui.info(t("ui.profile_flow.profile_saved", { profile: shown(change.label, 60) })); return outcome; }
  if (left > 0) d.ui.warn(t("ui.profile_flow.removed_but_secrets_remain", { count: left }));
  d.ui.info(t("ui.model_api_flow.the_address_was_changed"));
  for (const account of keyed) await askKey(d, id, account);
  return outcome;
}

// ------------------------------------------------------------------------------------------------ saved providers

export interface TemplateDraft { id: string; label: string; family: Family; baseUrl: string }

/** The address as the gateway keeps it (lowercase scheme and host, no default port, no trailing slash). `v` has passed `validateBaseUrl`. */
export const normalizedUrl = (v: string): string => new URL(v.trim()).href.replace(/\/+$/, "");

/**
 * Saves a custom provider (no key). Returns it, or `undefined` when nothing was saved. `expected` is the revision the draft was
 * made from; a provider changed or removed since is not written over or made again.
 */
export function saveTemplate(d: ModelApiFlowDeps, draft: TemplateDraft, expected?: string): Promise<Template | undefined> {
  return draft.id === "" ? writeTemplate(d, draft, expected) : withResource(templateKey(draft.id), () => writeTemplate(d, draft, expected));
}

async function writeTemplate(d: ModelApiFlowDeps, draft: TemplateDraft, expected: string | undefined): Promise<Template | undefined> {
  const s = await endpointsOf(d);
  if (!s) return undefined;
  const label = draft.label.trim();
  const bad = validateName(label) ?? validateBaseUrl(draft.baseUrl);
  if (bad !== undefined) { d.ui.warn(bad); return undefined; }
  const providers = providersOf(s);
  const existing = draft.id === "" ? undefined : providers.find((p) => p.id === draft.id);
  if (draft.id !== "" && (!existing || existing.builtIn)) { d.ui.warn(t("ui.profile_flow.that_provider_no_longer_exists")); return undefined; }
  const id = existing?.id ?? freeId(slug(label), new Set([...providers.map((p) => p.id), ...PROVIDER_PRESETS.map((p) => p.id)])).id;
  const template = { id, label, family: draft.family, baseUrl: normalizedUrl(draft.baseUrl) };
  if ((await call(d, "model.template.upsert", { template, ...(existing ? { create: false, expectedRevision: expected ?? existing.revision } : { create: true }) }, t("ui.profile_flow.the_provider_was_not_saved"))) === undefined) {
    // As for a profile: a lost answer must not lead to a second copy on retry.
    const now = d.state().endpoints?.templates.find((p) => p.id === id);
    if (!now || now.label !== template.label || now.family !== template.family || now.baseUrl !== template.baseUrl) return undefined;
  }
  if (existing && existing.profiles.length > 0 && (existing.baseUrl !== template.baseUrl || existing.family !== template.family)) d.ui.info(t("ui.profile_flow.profiles_keep_their_old_address", { count: existing.profiles.length }));
  else d.ui.info(t("ui.profile_flow.provider_saved", { provider: shown(label, 60) }));
  const saved = d.state().endpoints?.templates.find((p) => p.id === id);
  return { ...template, builtIn: false, profiles: existing?.profiles ?? [], revision: saved?.revision ?? "", creationId: saved?.creationId ?? "" };
}

export async function removeTemplate(d: ModelApiFlowDeps, id: string | undefined): Promise<boolean> {
  const s = await endpointsOf(d);
  if (!s) return false;
  const custom = providersOf(s).filter((p) => !p.builtIn);
  const picked = id ?? (await d.ui.choose<string>(t("ui.profile_flow.remove_a_saved_provider"), t("ui.profile_flow.choose_a_provider"), custom.map((p) => ({ label: shown(p.label, 60), description: shown(p.baseUrl, 200), value: p.id }))));
  if (picked === undefined) return false;
  const template = custom.find((p) => p.id === picked);
  if (!template) { d.ui.warn(t("ui.profile_flow.that_provider_no_longer_exists")); return false; }
  const detail = template.profiles.length === 0 ? t("ui.profile_flow.no_profile_uses_it") : t("ui.profile_flow.profiles_made_from_it_stay", { count: template.profiles.length, names: template.profiles.map((p) => shown(p, 48)).join(", ") });
  if (!(await d.ui.confirm(t("ui.profile_flow.remove_the_provider_question", { provider: shown(template.label, 60) }), detail, t("ui.profile_flow.remove_provider")))) return false;
  const done = await withResource(templateKey(template.id), async (): Promise<boolean | "changed"> => {
    const now = await endpointsOf(d);
    if (!now) return false;
    const stored = providersOf(now).find((p) => p.id === template.id && !p.builtIn);
    // The profiles named in the question must still be the ones made from it.
    if (stored && !sameNames(stored.profiles, template.profiles)) return "changed";
    return (await call(d, "model.template.remove", { id: template.id, ...(template.revision !== "" ? { expectedRevision: template.revision } : {}) }, t("ui.profile_flow.the_provider_was_not_removed"))) !== undefined;
  });
  if (done !== "changed") return done;
  d.ui.warn(t("ui.profile_flow.what_removing_it_affects_changed"));
  return removeTemplate(d, template.id);
}

// ------------------------------------------------------------------------------------------------ remove a profile

/** What removing the profile does, in the words of the confirmation. */
function impactText(d: ModelApiFlowDeps, e: Endpoint, p: RemovePreview): string {
  const saved = d.state().endpointSecrets?.saved ?? [];
  const lines: string[] = [];
  lines.push(t("ui.profile_flow.impact_accounts", { count: p.accounts.length, keys: p.accounts.filter((a) => a.hasKey || saved.includes(keyOfAccount(e.id, a.label))).length }));
  if (p.headers.length > 0) lines.push(t("ui.profile_flow.impact_headers", { names: p.headers.map((h) => shown(h.name, 64)).join(", ") }));
  if (p.manualModels.length > 0) lines.push(t("ui.profile_flow.impact_manual_models", { names: p.manualModels.map((m) => shown(m, 80)).join(", ") }));
  if (p.cachedModels > 0) lines.push(t("ui.profile_flow.impact_cached_models", { count: p.cachedModels }));
  if (p.routing.length === 0) lines.push(t("ui.profile_flow.impact_no_routes"));
  for (const r of p.routing) {
    const work = (WORKLOADS as readonly string[]).includes(r.workload) ? WORKLOAD_LABEL(r.workload as Workload) : shown(r.workload, 32);
    const next = r.remaining[r.position] ?? r.remaining[r.remaining.length - 1];
    lines.push(r.usesGatewaySelection ? t("ui.profile_flow.impact_route_gateway", { work, model: shown(r.model, 80) })
      : r.position === 0 && next ? t("ui.profile_flow.impact_route_next_first", { work, model: shown(r.model, 80), next: `${shown(next.endpoint, 48)} / ${shown(next.model, 80)}` })
      : t("ui.profile_flow.impact_route_fallback", { work, model: shown(r.model, 80), position: r.position + 1 }));
  }
  lines.push(p.template ? t("ui.profile_flow.impact_provider_kept", { provider: shown(p.template.label, 60) }) : t("ui.profile_flow.impact_no_provider"));
  return lines.join("\n");
}

/** What removing `e` affects now: the preview and the words of the confirmation. */
async function removalImpact(d: ModelApiFlowDeps, e: Endpoint): Promise<{ preview: RemovePreview; text: string }> {
  const preview = parseRemovePreview(await d.gateway("model.endpoint.removePreview", { id: e.id }));
  if (!preview) throw unreadable(t("ui.profile_flow.what_removing_the_profile_affects"));
  return { preview, text: impactText(d, e, preview) };
}

/** Removes a profile after showing what it affects. Returns true when it was removed. */
export async function removeProfile(d: ModelApiFlowDeps, id: string | undefined): Promise<boolean> {
  const e = await pickEndpoint(d, id, t("ui.model_api_flow.remove_an_endpoint"));
  if (!e) return false;
  const failure = t("ui.model_api_flow.the_endpoint_was_not_removed");
  let shownImpact: { preview: RemovePreview; text: string };
  try { shownImpact = await removalImpact(d, e); } catch (err) { d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(err) })); return false; }
  const name = shown(e.label !== "" ? e.label : e.id, 60);
  if (!(await d.ui.confirm(t("ui.model_api_flow.remove_the_endpoint_question", { endpoint: name }), `${shownImpact.text} ${t("ui.model_api_flow.running_subagents_that_may_use_it_are_cancelled")}`, t("ui.model_api_flow.remove_endpoint")))) return false;
  // Only what the confirmation described is removed: it is read again in this write's turn, and the gateway refuses a profile or routing changed since.
  const left = await withResource(endpointKey(e.id), async (): Promise<number | "changed" | undefined> => {
    try {
      const now = await freshEndpoint(d, e.id);
      if (!now) { d.ui.warn(t("ui.model_api_flow.that_endpoint_no_longer_exists")); return undefined; }
      const impact = await removalImpact(d, now);
      if (JSON.stringify(impact) !== JSON.stringify(shownImpact)) return "changed";
      await d.gateway("model.endpoint.remove", { id: now.id, ...(now.revision !== "" ? { expectedRevision: now.revision } : {}), expectedRoutingRevision: impact.preview.revision });
      await d.refresh().catch(() => undefined);
      return await d.credentials.dropEndpoint(now);
    } catch (err) {
      await d.refresh().catch(() => undefined);
      if (err instanceof ProtocolError && err.code === "Conflict") return "changed";
      d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(err) }));
      return undefined;
    }
  });
  if (left === "changed") {
    d.ui.warn(t("ui.profile_flow.what_removing_it_affects_changed"));
    return removeProfile(d, e.id);
  }
  if (left === undefined) return false;
  if (left === 0) d.ui.info(t("ui.model_api_flow.endpoint_removed", { endpoint: name }));
  else await offerCleanup(d, left);
  return true;
}

/** Says what could not be cleaned up and offers to try again; the Model endpoints page keeps the button until it is done. */
export async function offerCleanup(d: ModelApiFlowDeps, left: number): Promise<void> {
  const again = await d.ui.choose<boolean>(t("ui.profile_flow.removed_but_secrets_remain", { count: left }), t("ui.profile_flow.try_to_delete_them_again"), [{ label: t("ui.profile_flow.retry"), value: true }]);
  if (again === true) await retryCleanup(d);
  else d.ui.warn(t("ui.profile_flow.removed_but_secrets_remain", { count: left }));
}

export async function retryCleanup(d: ModelApiFlowDeps): Promise<void> {
  const left = await d.credentials.retryCleanup();
  await d.refresh().catch(() => undefined);
  if (left === 0) d.ui.info(t("ui.profile_flow.the_leftover_secrets_are_deleted"));
  else d.ui.warn(t("ui.profile_flow.removed_but_secrets_remain", { count: left }));
}
