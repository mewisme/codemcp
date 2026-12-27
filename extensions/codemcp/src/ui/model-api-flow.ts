// What happens when the person changes the model endpoints, their accounts and models, or the default effort. Free of `vscode` so
// the rules are testable. Every question goes through the dialog helpers (the Control Center page when the page asked,
// otherwise the editor's own), the gateway is called only after an
// explicit answer, removing anything asks first with a destructive button, and a secret is typed in a hidden field and travels
// only through `EndpointCredentials` (never through this file's gateway calls, state, settings or messages). A text from the
// gateway is neutralised before it is put in a message.
import { ProtocolError } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { endpointKey, withResource } from "./resource-lock.js";
import type { FieldsRequest } from "./page-dialogs.js";
import {
  MAX_ACCOUNT_REQUESTS, WORKLOADS, faultText, parseDiscovered, parseEndpointTest, unreadable, validateAccountLabel, validateHeaderName, validateSecret, validateWholeNumber,
  type Endpoint, type EndpointAccount, type EndpointModel, type EndpointsState, type Family,
} from "./model-api.js";
import { destinationOf, type EndpointCredentials } from "./endpoint-credentials.js";
import { askKey, connectAccount, keyTitle } from "./profile-flow.js";
import type { UiState } from "./models.js";
import type { EditorKind, EditorTarget } from "./editors/protocol.js";
import { shown } from "./oauth-consent.js";
import type { Choice } from "./operations-flow.js";

export interface ModelApiFlowUi {
  choose<T>(title: string, placeholder: string, items: Choice<T>[]): Promise<T | undefined>;
  /** A yes/no question with Cancel as the default; `button` names the confirming answer. */
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  /** A text question; `password` hides what is typed. `undefined` when dismissed. */
  input(opts: { title: string; prompt: string; value?: string; password?: boolean; validate(v: string): string | undefined }): Promise<string | undefined>;
  /** Several ordinary (never secret) fields of one question; the values in the order asked. */
  fields(opts: FieldsRequest): Promise<string[] | undefined>;
  info(message: string): void;
  warn(message: string): void;
  progress<T>(title: string, work: () => Promise<T>): Promise<T>;
}

export interface ModelApiFlowDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  ui: ModelApiFlowUi;
  /** The facts as last fetched. */
  state(): UiState;
  /** Fetches the endpoint list so a decision is made on current facts. */
  refresh(): Promise<void>;
  credentials: Pick<EndpointCredentials, "storeKey" | "deliverKey" | "setHeaderValue" | "removeKey" | "dropEndpoint" | "retryCleanup">;
  /** Opens the form editor tab of a multi-field flow. */
  openEditor(kind: EditorKind, target: EditorTarget): Promise<void>;
}

export const reasonOf = (e: unknown): string => shown(e instanceof Error ? e.message : t("common.the_request_failed"), 240);
const DEFAULT_CONCURRENCY = 4;

/** Sends one gateway request; a refusal is shown as what the gateway said and nothing changes. Returns the answer, or `undefined` after a refusal. */
export async function call(d: ModelApiFlowDeps, method: string, payload: Record<string, unknown>, failure: string, refused?: (e: unknown) => void): Promise<Record<string, unknown> | undefined> {
  try {
    const out = await d.gateway(method, payload);
    await d.refresh();
    return out;
  } catch (e) {
    refused?.(e);
    d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(e) }));
    await d.refresh().catch(() => undefined);
    return undefined;
  }
}

/** The endpoint list, for a change: undefined (after saying why) when it is not known or the gateway could not read its stored one. */
export async function endpointsOf(d: ModelApiFlowDeps): Promise<EndpointsState | undefined> {
  await d.refresh();
  const e = d.state().endpoints;
  if (e === undefined) d.ui.warn(t("ui.model_api_flow.the_gateway_has_not_reported_the_model_endpoints"));
  else if (e.fault !== null) d.ui.warn(faultText(e.fault));
  return e?.fault === null ? e : undefined;
}

// ------------------------------------------------------------------------------------------------ endpoints

const wireModel = (m: EndpointModel): Record<string, unknown> => ({
  id: m.id,
  ...(m.contextWindow !== null ? { contextWindow: m.contextWindow } : {}),
  ...(m.maxOutput !== null ? { maxOutput: m.maxOutput } : {}),
  capabilities: {
    ...(m.capabilities.tools !== null ? { tools: m.capabilities.tools } : {}), ...(m.capabilities.images !== null ? { images: m.capabilities.images } : {}), ...(m.capabilities.thinking !== null ? { thinking: m.capabilities.thinking } : {}),
    // Only levels the owner entered: what the provider said is the gateway's to keep.
    ...(m.effort.from === "override" ? { effortLevels: m.effort.levels } : {}),
  },
});
/** An endpoint definition on the wire. */
export interface WireEndpoint {
  id: string; label: string; family: Family; baseUrl: string; timeoutMs: number; anthropicVersion?: string;
  headers: { name: string }[];
  accounts: { label: string; maxConcurrent: number }[];
  models: Record<string, unknown>[];
}
/** The non-secret fields of an endpoint, as `model.endpoint.upsert` takes them. Header NAMES only; no value exists here. */
export const wireEndpoint = (e: Endpoint): WireEndpoint => ({
  id: e.id, label: e.label, family: e.family, baseUrl: e.baseUrl, timeoutMs: e.timeoutMs,
  ...(e.anthropicVersion !== "" ? { anthropicVersion: e.anthropicVersion } : {}),
  headers: e.headers.map((h) => ({ name: h.name })),
  accounts: e.accounts.map((a) => ({ label: a.label, maxConcurrent: a.maxConcurrent })),
  // Only what you entered or changed: the models the provider lists are the gateway's own to keep.
  models: e.models.filter((m) => m.source !== "discovered").map(wireModel),
});

/** What writing needs; `gateway` may answer anything, the endpoint list is read again afterwards. */
export interface EndpointWriteDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<unknown>;
  state(): UiState;
  refresh(): Promise<void>;
}

/** `gone`: the endpoint was removed meanwhile (it is never made again). `conflict`: it was changed meanwhile; nothing was written. */
export type WriteOutcome = "saved" | "gone" | "conflict";

/** The endpoint as it is now, or `undefined` when it no longer exists. Throws when the list cannot be read. */
export async function freshEndpoint(d: Pick<EndpointWriteDeps, "state" | "refresh">, id: string): Promise<Endpoint | undefined> {
  await d.refresh();
  const known = d.state().endpoints;
  if (!known) throw new Error(t("ui.model_api_flow.the_gateway_has_not_reported_the_model_endpoints"));
  if (known.fault !== null) throw new Error(faultText(known.fault));
  return known.endpoints.find((e) => e.id === id);
}

/** Writes over the definition `read`, which the gateway refuses when it is not the stored one. Call inside the endpoint's turn. */
export async function putEndpoint(d: EndpointWriteDeps, read: Endpoint, next: WireEndpoint): Promise<WriteOutcome> {
  try {
    await d.gateway("model.endpoint.upsert", { endpoint: next, create: false, expectedRevision: read.revision });
  } catch (e) {
    await d.refresh().catch(() => undefined);
    // A list the gateway could not read says nothing about what exists.
    const now = d.state().endpoints;
    if (now?.fault === null && !now.endpoints.some((x) => x.id === read.id)) return "gone";
    if (e instanceof ProtocolError && e.code === "Conflict") return "conflict";
    throw e;
  }
  await d.refresh().catch(() => undefined);
  return "saved";
}

/** Why a write was refused, after what did not happen. */
export const refusedText = (outcome: Exclude<WriteOutcome, "saved">, failure: string): string =>
  outcome === "gone" ? t("ui.model_api_flow.that_endpoint_no_longer_exists") : t("common.failure_detail", { failure, detail: t("ui.model_api_flow.changed_elsewhere") });

/** A removal whose answer never came may still have been made: true when the endpoint no longer has what the write dropped. */
function removalTook(d: EndpointWriteDeps, error: unknown, read: Endpoint, next: Endpoint): boolean {
  if (error instanceof ProtocolError && error.code === "InvalidRequest") return false;
  const now = d.state().endpoints?.endpoints.find((e) => e.id === read.id);
  if (!now) return false;
  const accounts = read.accounts.filter((a) => !next.accounts.some((x) => x.label === a.label));
  const headers = read.headers.filter((h) => !next.headers.some((x) => x.name === h.name));
  return accounts.length + headers.length > 0
    && !accounts.some((a) => now.accounts.some((x) => x.label === a.label))
    && !headers.some((h) => now.headers.some((x) => x.name === h.name));
}

/**
 * One change of one endpoint: takes its turn, reads it again and applies `change` to what is stored now. `change` answers
 * `undefined` when what it would change was changed meanwhile. `after` runs in the same turn, on the definition that was read.
 * Says what went wrong and returns false when nothing was written.
 */
export function changeEndpoint(
  d: ModelApiFlowDeps, id: string, failure: string,
  change: (fresh: Endpoint) => Endpoint | undefined | Promise<Endpoint | undefined>,
  after?: (read: Endpoint) => Promise<void>,
): Promise<boolean> {
  return withResource(endpointKey(id), async () => {
    try {
      const fresh = await freshEndpoint(d, id);
      const next = fresh === undefined ? undefined : await change(fresh);
      const outcome = fresh === undefined ? "gone" : next === undefined ? "conflict" : await putEndpoint(d, fresh, wireEndpoint(next)).catch((e: unknown) => {
        if (!removalTook(d, e, fresh, next)) throw e;
        return "saved" as const;
      });
      if (outcome !== "saved") { d.ui.warn(refusedText(outcome, failure)); return false; }
      await after?.(fresh!);
      return true;
    } catch (e) {
      d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(e) }));
      await d.refresh().catch(() => undefined);
      return false;
    }
  });
}

export async function pickEndpoint(d: ModelApiFlowDeps, id: string | undefined, title: string): Promise<Endpoint | undefined> {
  const s = await endpointsOf(d);
  if (!s) return undefined;
  if (id !== undefined) {
    const e = s.endpoints.find((x) => x.id === id);
    if (!e) d.ui.warn(t("ui.model_api_flow.that_endpoint_no_longer_exists"));
    return e;
  }
  if (s.endpoints.length === 0) { d.ui.info(t("presentation.model_api_page.no_model_endpoint_yet")); return undefined; }
  if (s.endpoints.length === 1) return s.endpoints[0];
  const picked = await d.ui.choose<string>(title, t("ui.model_api_flow.choose_an_endpoint"), s.endpoints.map((e) => ({ label: shown(e.label !== "" ? e.label : e.id, 60), description: shown(e.id, 48), value: e.id })));
  return s.endpoints.find((e) => e.id === picked);
}

const splitTarget = (target: string): [string, string] | undefined => { const i = target.indexOf(":"); return i > 0 ? [target.slice(0, i), target.slice(i + 1)] : undefined; };

const secretPrompt = (what: string): { title: string; prompt: string; password: true; validate: typeof validateSecret } => ({ title: what, prompt: t("ui.model_api_flow.it_is_kept_in_the_editor_s_secret_storage_and_never_shown_again"), password: true, validate: validateSecret });


/** Tests the endpoint (one request to the provider; nothing is sent to a model). */
export async function testEndpoint(d: ModelApiFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.model_api_flow.test_an_endpoint"));
  if (!e) return;
  let account: string | undefined;
  if (e.accounts.length > 1) {
    account = await d.ui.choose<string>(t("ui.model_api_flow.test_with_which_account"), t("ui.model_api_flow.choose_an_account"), e.accounts.map((a) => ({ label: shown(a.label, 32), value: a.label })));
    if (account === undefined) return;
  }
  await testWith(d, e, account ?? e.accounts[0]?.label);
}

async function testWith(d: ModelApiFlowDeps, e: Endpoint, account: string | undefined): Promise<void> {
  try {
    const r = await d.ui.progress(t("ui.model_api_flow.testing_endpoint", { endpoint: shown(e.id, 48) }), async () => {
      const out = parseEndpointTest(await d.gateway("model.endpoint.test", { endpoint: e.id, ...(account !== undefined ? { account } : {}) }));
      if (!out) throw unreadable(t("ui.model_api_flow.a_test_result"));
      return out;
    });
    await d.refresh();
    if (r.ok) d.ui.info(r.modelCount === null ? t("ui.model_api_flow.the_endpoint_answered") : t("ui.model_api_flow.the_endpoint_answered_and_lists_models", { count: r.modelCount }));
    else d.ui.warn(t("ui.model_api_flow.the_endpoint_did_not_answer_well", { detail: [r.errorClass !== "" ? shown(r.errorClass, 40) : "", r.message !== "" ? shown(r.message, 200) : ""].filter(Boolean).join(": ") || t("ui.model_api_flow.no_detail") }));
  } catch (err) { d.ui.warn(t("common.failure_detail", { failure: t("ui.model_api_flow.the_test_failed"), detail: reasonOf(err) })); }
}

/** Asks the provider which models it serves; the gateway keeps the answer next to the models you entered. */
export async function discoverModels(d: ModelApiFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.model_api_flow.find_models_of_an_endpoint"));
  if (!e) return;
  try {
    const out = await d.ui.progress(t("ui.model_api_flow.finding_models", { endpoint: shown(e.id, 48) }), async () => {
      const raw = await d.gateway("model.endpoint.discover", { endpoint: e.id });
      const found = parseDiscovered(raw);
      if (raw["ok"] === false) return { failed: [raw["errorClass"], raw["message"]].filter((x): x is string => typeof x === "string" && x !== "").map((x) => shown(x, 200)).join(": ") };
      if (!found) throw unreadable(t("ui.model_api_flow.a_list_of_models"));
      return { count: found.length };
    });
    await d.refresh();
    if ("failed" in out) d.ui.warn(t("common.failure_detail", { failure: t("ui.model_api_flow.the_models_could_not_be_listed"), detail: out.failed || t("ui.model_api_flow.no_detail") }));
    else d.ui.info(t("ui.model_api_flow.found_models", { count: out.count }));
  } catch (err) { d.ui.warn(t("common.failure_detail", { failure: t("ui.model_api_flow.the_models_could_not_be_listed"), detail: reasonOf(err) })); }
}

/** Registers a model the provider does not list (or lists wrongly): its facts are typed in the model editor. */
export async function addModel(d: ModelApiFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.model_api_flow.add_a_model_to_an_endpoint"));
  if (e) await d.openEditor("model", { scope: e.id });
}

async function pickModel(d: ModelApiFlowDeps, e: Endpoint, title: string): Promise<EndpointModel | undefined> {
  if (e.models.length === 0) { d.ui.info(t("presentation.model_api_page.no_model_yet")); return undefined; }
  const picked = await d.ui.choose<string>(title, t("ui.model_api_flow.choose_a_model"), e.models.map((m) => ({ label: shown(m.id, 100), description: m.source === "manual" ? t("presentation.model_api_page.added_by_you") : m.source === "override" ? t("presentation.model_api_page.changed_by_you") : t("presentation.model_api_page.found_at_the_provider"), value: m.id })));
  return e.models.find((m) => m.id === picked);
}

/** The model a button names (`endpoint:model`), else the one picked from the lists. */
async function modelOf(d: ModelApiFlowDeps, target: string | undefined, title: string): Promise<{ endpoint: Endpoint; model: EndpointModel } | undefined> {
  const named = target === undefined ? undefined : splitTarget(target);
  const endpoint = await pickEndpoint(d, named?.[0], title);
  if (!endpoint) return undefined;
  if (!named) {
    const picked = await pickModel(d, endpoint, title);
    return picked ? { endpoint, model: picked } : undefined;
  }
  const model = endpoint.models.find((m) => m.id === named[1]);
  if (!model) { d.ui.warn(t("ui.model_editor.that_model_no_longer_exists")); return undefined; }
  return { endpoint, model };
}

export async function editModel(d: ModelApiFlowDeps, target: string | undefined): Promise<void> {
  const hit = await modelOf(d, target, t("ui.model_api_flow.change_what_is_known_about_a_model"));
  if (hit) await d.openEditor("model", { scope: hit.endpoint.id, id: hit.model.id });
}

export async function removeModel(d: ModelApiFlowDeps, target: string | undefined): Promise<void> {
  const hit = await modelOf(d, target, t("ui.model_api_flow.remove_a_model"));
  if (!hit) return;
  const { endpoint: e, model: m } = hit;
  if (!(await d.ui.confirm(t("ui.model_api_flow.remove_the_model_question", { model: shown(m.id, 80) }), t("ui.model_api_flow.a_model_the_provider_lists_comes_back_the_next_time_you_find_models"), t("ui.model_api_flow.remove_model")))) return;
  if (await changeEndpoint(d, e.id, t("ui.model_api_flow.the_model_was_not_removed"), (fresh) => ({ ...fresh, models: fresh.models.filter((x) => x.id !== m.id) }))) d.ui.info(t("ui.model_api_flow.model_removed", { model: shown(m.id, 80) }));
}

async function addHeader(d: ModelApiFlowDeps, e: Endpoint): Promise<void> {
  const typed = await d.ui.input({ title: t("ui.model_api_flow.header_name"), prompt: t("ui.model_api_flow.the_name_of_an_extra_header_sent_with_every_request"), validate: (v) => (e.headers.some((h) => h.name.toLowerCase() === v.trim().toLowerCase()) ? t("ui.model_api_flow.that_header_exists") : validateHeaderName(v)) });
  if (typed === undefined) return;
  // The gateway keeps header names in lower case; the secret key is derived from the same spelling.
  const name = typed.trim().toLowerCase();
  const value = await d.ui.input(secretPrompt(t("ui.model_api_flow.value_of_header", { name: shown(name, 64) })));
  if (value === undefined) return;
  const failure = t("ui.model_api_flow.the_header_was_not_added");
  await changeEndpoint(d, e.id, failure,
    (fresh) => (fresh.headers.some((h) => h.name === name) ? undefined : { ...fresh, headers: [...fresh.headers, { name, hasSecret: false }] }),
    async () => {
      try {
        // Bound to the address the value was typed for; the gateway refuses it when the profile is elsewhere by now.
        await d.credentials.setHeaderValue(e.id, name, value, destinationOf(e));
      } catch (err) {
        // Takes back only the header just added.
        if (await takeBack(d, e.id, (now) => ({ ...now, headers: now.headers.filter((h) => h.name !== name) }), t("ui.model_api_flow.the_header_was_not_removed"))) {
          await d.credentials.dropEndpoint({ id: e.id, accounts: [], headers: [{ name }] });
          d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(err) }));
        } else d.ui.warn(t("common.failure_detail", { failure: t("ui.model_api_flow.the_header_was_added_without_a_value"), detail: reasonOf(err) }));
        return;
      }
      d.ui.info(t("ui.model_api_flow.the_header_was_added"));
      await d.refresh().catch(() => undefined);
    });
}

/** Takes back what a change just added, in the turn that added it. False (after saying why) when it is still stored. */
async function takeBack(d: ModelApiFlowDeps, id: string, without: (now: Endpoint) => Endpoint, failure: string): Promise<boolean> {
  try {
    const now = await freshEndpoint(d, id);
    if (!now) return true;
    const outcome = await putEndpoint(d, now, wireEndpoint(without(now)));
    if (outcome !== "conflict") return true;
    d.ui.warn(refusedText(outcome, failure));
  } catch (e) {
    d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(e) }));
  }
  return false;
}

/** Stores and sends a header value in the endpoint's turn, for a header that still exists. */
async function storeHeader(d: ModelApiFlowDeps, e: Endpoint, name: string, value: string): Promise<void> {
  await withResource(endpointKey(e.id), async () => {
    try {
      const fresh = await freshEndpoint(d, e.id);
      if (!fresh?.headers.some((h) => h.name === name)) { d.ui.warn(refusedText(fresh ? "conflict" : "gone", t("ui.model_api_flow.the_header_was_not_added"))); return; }
      await d.credentials.setHeaderValue(e.id, name, value, destinationOf(e));
      d.ui.info(t("ui.model_api_flow.the_header_value_was_saved"));
    } catch (err) { d.ui.warn(reasonOf(err)); }
    await d.refresh().catch(() => undefined);
  });
}

async function pickHeader(d: ModelApiFlowDeps, e: Endpoint, title: string): Promise<string | undefined> {
  if (e.headers.length === 0) { d.ui.info(t("ui.model_api_flow.this_endpoint_has_no_extra_headers")); return undefined; }
  return d.ui.choose<string>(title, t("ui.model_api_flow.choose_a_header"), e.headers.map((h) => ({ label: shown(h.name, 64), value: h.name })));
}

async function changeHeader(d: ModelApiFlowDeps, e: Endpoint): Promise<void> {
  const name = await pickHeader(d, e, t("ui.model_api_flow.change_a_header_value"));
  if (name === undefined) return;
  const value = await d.ui.input(secretPrompt(t("ui.model_api_flow.value_of_header", { name: shown(name, 64) })));
  if (value === undefined) return;
  await storeHeader(d, e, name, value);
}

async function removeHeader(d: ModelApiFlowDeps, e: Endpoint): Promise<void> {
  const name = await pickHeader(d, e, t("ui.model_api_flow.remove_a_header"));
  if (name === undefined) return;
  if (!(await d.ui.confirm(t("ui.model_api_flow.remove_the_header_question", { name: shown(name, 64) }), t("ui.model_api_flow.its_value_is_removed_from_this_editor_and_the_gateway"), t("ui.model_api_flow.remove_header")))) return;
  // The secret is erased here only after the gateway took the change (and dropped its own copy): a refused write loses nothing.
  if (await changeEndpoint(d, e.id, t("ui.model_api_flow.the_header_was_not_removed"),
    (fresh) => ({ ...fresh, headers: fresh.headers.filter((h) => h.name !== name) }),
    () => eraseStored(d, { id: e.id, accounts: [], headers: [{ name }] }),
  )) d.ui.info(t("ui.model_api_flow.the_header_was_removed"));
}

/** Adds, changes or removes an extra header of a profile; a value is typed in a hidden field. */
export async function manageHeaders(d: ModelApiFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.model_api_flow.edit_an_endpoint"));
  if (!e) return;
  const what = await d.ui.choose<"add" | "change" | "remove">(t("ui.model_api_flow.headers_of_endpoint", { endpoint: shown(e.id, 48) }), t("ui.model_api_flow.what_do_you_want_to_change"), [
    { label: t("ui.model_api_flow.add_a_header"), value: "add" },
    ...(e.headers.length === 0 ? [] : [{ label: t("ui.model_api_flow.change_a_header_value"), value: "change" as const }, { label: t("ui.model_api_flow.remove_a_header"), value: "remove" as const }]),
  ]);
  if (what === "add") await addHeader(d, e);
  else if (what === "change") await changeHeader(d, e);
  else if (what === "remove") await removeHeader(d, e);
}

export async function setAccountLimit(d: ModelApiFlowDeps, target: string | undefined): Promise<void> {
  const a = await accountOf(d, target, t("ui.model_api_flow.change_an_account_s_limit"));
  if (!a) return;
  const current = a.endpoint.accounts.find((x) => x.label === a.label)!.maxConcurrent;
  const raw = await d.ui.input({ title: t("ui.model_api_flow.requests_at_once"), prompt: t("ui.model_api_flow.how_many_requests_this_account_may_have_in_flight"), value: String(current), validate: validateWholeNumber(1, MAX_ACCOUNT_REQUESTS) });
  if (raw === undefined) return;
  if (await changeEndpoint(d, a.endpoint.id, t("ui.model_api_flow.the_limit_was_not_changed"), (fresh) => (
    // The limit the person saw must still be the stored one.
    fresh.accounts.some((x) => x.label === a.label && x.maxConcurrent === current)
      ? { ...fresh, accounts: fresh.accounts.map((x) => (x.label === a.label ? { ...x, maxConcurrent: Number(raw.trim()) } : x)) }
      : undefined
  ))) d.ui.info(t("ui.model_api_flow.the_limit_was_changed"));
}

// ------------------------------------------------------------------------------------------------ accounts

export async function addAccount(d: ModelApiFlowDeps, id: string | undefined): Promise<void> {
  const e = await pickEndpoint(d, id, t("ui.model_api_flow.add_an_account_to_an_endpoint"));
  if (!e) return;
  const answers = await d.ui.fields({
    title: t("ui.model_api_flow.add_an_account_to_an_endpoint"),
    prompt: t("ui.model_api_flow.a_label_for_the_account_a_key_is_asked_next"),
    fields: [
      { label: t("ui.model_api_flow.account_label"), value: "", validate: (v) => validateAccountLabel(v) ?? (e.accounts.some((a) => a.label === v.trim()) ? t("ui.model_api_flow.that_account_exists") : undefined) },
      { label: t("ui.model_api_flow.requests_at_once"), value: String(DEFAULT_CONCURRENCY), validate: validateWholeNumber(1, MAX_ACCOUNT_REQUESTS) },
    ],
  });
  if (answers === undefined) return;
  const [label, limit] = answers as [string, string];
  const account: EndpointAccount = { label: label.trim(), maxConcurrent: Number(limit.trim()), hasKey: false, health: { state: "healthy", untilMs: null, reason: "", inFlight: 0 }, discovery: { state: "never", fetchedAtMs: null, expiresAtMs: null, refreshing: false, errorClass: "", message: "", modelCount: null } };
  // The key is asked before anything is written, so dismissing it leaves no empty account behind.
  const key = await d.ui.input(secretPrompt(keyTitle(e.id, account.label)));
  if (key === undefined) return;
  let stored = false;
  await changeEndpoint(d, e.id, t("ui.model_api_flow.the_account_was_not_added"),
    (fresh) => (fresh.accounts.some((a) => a.label === account.label) ? undefined : { ...fresh, accounts: [...fresh.accounts, account] }),
    async () => {
      try {
        await d.credentials.storeKey(e.id, account.label, key, destinationOf(e));
        stored = true;
      } catch (err) {
        d.ui.warn(reasonOf(err));
        // Takes back only the account just added.
        await takeBack(d, e.id, (now) => ({ ...now, accounts: now.accounts.filter((a) => a.label !== account.label) }), t("ui.model_api_flow.the_account_was_not_removed"));
      }
    });
  if (stored) await connectAccount(d, e.id, account.label);
}

async function accountOf(d: ModelApiFlowDeps, target: string | undefined, title: string): Promise<{ endpoint: Endpoint; label: string; hasKey: boolean } | undefined> {
  const s = await endpointsOf(d);
  if (!s) return undefined;
  if (target !== undefined) {
    const p = splitTarget(target);
    const endpoint = p && s.endpoints.find((x) => x.id === p[0]);
    const account = endpoint && p ? endpoint.accounts.find((a) => a.label === p[1]) : undefined;
    if (!endpoint || !account) { d.ui.warn(t("ui.model_api_flow.that_account_no_longer_exists")); return undefined; }
    return { endpoint, label: account.label, hasKey: account.hasKey };
  }
  const all = s.endpoints.flatMap((e) => e.accounts.map((a) => ({ endpoint: e, label: a.label, hasKey: a.hasKey })));
  if (all.length === 0) { d.ui.info(t("presentation.model_api_page.no_account_yet")); return undefined; }
  const picked = await d.ui.choose<number>(title, t("ui.model_api_flow.choose_an_account"), all.map((a, i) => ({ label: `${shown(a.endpoint.id, 48)} / ${shown(a.label, 32)}`, value: i })));
  return picked === undefined ? undefined : all[picked];
}

export async function setAccountKey(d: ModelApiFlowDeps, target: string | undefined): Promise<void> {
  const a = await accountOf(d, target, t("ui.model_api_flow.set_the_key_of_an_account"));
  if (a) await askKey(d, a.endpoint.id, a.label);
}

export async function removeAccountKey(d: ModelApiFlowDeps, target: string | undefined): Promise<void> {
  const a = await accountOf(d, target, t("ui.model_api_flow.remove_the_key_of_an_account"));
  if (!a) return;
  if (!(await d.ui.confirm(t("ui.model_api_flow.remove_the_key_of_account_question", { account: shown(a.label, 32) }), t("ui.model_api_flow.the_key_is_removed_from_this_editor_and_the_gateway_the_account_cannot_be_used_until_you_add_a_key"), t("ui.model_api_flow.remove_key")))) return;
  await withResource(endpointKey(a.endpoint.id), async () => {
    try { await d.credentials.removeKey(a.endpoint.id, a.label); } catch (err) { d.ui.warn(reasonOf(err)); await d.refresh().catch(() => undefined); return; }
    await d.refresh();
    d.ui.info(t("ui.model_api_flow.the_key_was_removed"));
  });
}

export async function removeAccount(d: ModelApiFlowDeps, target: string | undefined): Promise<void> {
  const a = await accountOf(d, target, t("ui.model_api_flow.remove_an_account"));
  if (!a) return;
  if (!(await d.ui.confirm(t("ui.model_api_flow.remove_the_account_question", { account: shown(a.label, 32) }), t("ui.model_api_flow.the_account_and_its_key_are_removed"), t("ui.model_api_flow.remove_account")))) return;
  if (await changeEndpoint(d, a.endpoint.id, t("ui.model_api_flow.the_account_was_not_removed"),
    (fresh) => ({ ...fresh, accounts: fresh.accounts.filter((x) => x.label !== a.label) }),
    () => eraseStored(d, { id: a.endpoint.id, accounts: [{ label: a.label }], headers: [] }),
  )) d.ui.info(t("ui.model_api_flow.the_account_was_removed"));
}

/** Deletes this editor's copies of what a write just removed; those that cannot be deleted are kept for a retry and reported. */
async function eraseStored(d: ModelApiFlowDeps, what: Parameters<EndpointCredentials["dropEndpoint"]>[0]): Promise<void> {
  const left = await d.credentials.dropEndpoint(what);
  if (left > 0) d.ui.warn(t("ui.profile_flow.removed_but_secrets_remain", { count: left }));
}

// ------------------------------------------------------------------------------------------------ what applies to every kind of work

/** Sets the effort used when a model has no effort of its own. Empty means the provider's default. */
export async function setDefaultEffort(d: ModelApiFlowDeps): Promise<void> {
  const s = await endpointsOf(d);
  if (!s) return;
  const raw = await d.ui.input({ title: t("ui.model_api_flow.default_effort"), prompt: t("ui.model_api_flow.the_reasoning_effort_as_the_provider_names_it_leave_empty_for_its_default"), ...(s.defaultEffort !== null ? { value: s.defaultEffort } : {}), validate: (v) => (v.trim().length <= 32 && ![...v].some((c) => (c.codePointAt(0) ?? 0) < 32) ? undefined : t("ui.model_api_flow.use_a_short_word")) });
  if (raw === undefined) return;
  const workloads: Record<string, unknown> = {};
  for (const w of WORKLOADS) workloads[w] = s.workloads[w].map((r) => ({ endpoint: r.endpoint, model: r.model, ...(r.effort !== null ? { effort: r.effort } : {}) }));
  // The whole policy is written, so the gateway refuses it when the routing changed while the question was open.
  await call(d, "model.routing.set", { workloads, defaultEffort: raw.trim() === "" ? null : raw.trim(), revision: s.routing.revision }, t("ui.model_api_flow.the_default_effort_was_not_changed"));
}
