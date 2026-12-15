// What happens when the person turns managed agents on or off, checks them, changes their settings, looks at an agent, cancels
// one or copies a result. Free of `vscode` so the rules are testable: every question is a native Quick Pick or Input Box (never
// a modal), the gateway is called only after an explicit choice, enabling needs the terms to be accepted with Cancel as the
// default answer, dismissing does nothing, and no message claims more than the gateway reported (an agent is "cancelled" only
// when the gateway said so). No secret exists in this contract. Text from the gateway or from ChatGPT is neutralised before it
// is put in a label.
import { t } from "../i18n.js";
import type { UiState } from "./models.js";
import { shown } from "./oauth-consent.js";
import type { Choice } from "./operations-flow.js";
import {
  AGENT_ID, browserLabel, managedTerms, MAX_AGENTS_LIMIT, PAGE_LIMIT, STATE_INFO, ADAPTERS, canCancel, canDelete, cancelOutcome, firstProblem, isTerminal, parseManagedAgent, parseManagedAgentPage, parseManagedCancel, parseManagedCheck, parseManagedDelete, unreadable,
  type Adapter, type ManagedAgent, type ManagedStatus,
} from "./managed.js";
import { agentTitle } from "./presentation/managed-page.js";
import { ago } from "./presentation/copy.js";

export interface ManagedFlowUi {
  choose<T>(title: string, placeholder: string, items: Choice<T>[]): Promise<T | undefined>;
  /** A Quick Pick yes/no with Cancel as the default. */
  confirm(title: string, detail: string, button: string): Promise<boolean>;
  /** An Input Box; `undefined` when dismissed. The validator returns a message or `undefined`. */
  input(opts: { title: string; prompt: string; value?: string; validate(v: string): string | undefined }): Promise<string | undefined>;
  info(message: string): void;
  warn(message: string): void;
  copy(text: string): Promise<void>;
  /** Shows a progress notification while `work` runs. */
  progress<T>(title: string, work: () => Promise<T>): Promise<T>;
}

export interface ManagedFlowDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  ui: ManagedFlowUi;
  /** The facts as last fetched. */
  state(): UiState;
  /** Fetches the managed topics (status and agents) so a decision is made on current facts. */
  refresh(): Promise<void>;
  /** Opens the Control Center page of one agent. */
  openAgent(agentId: string): void;
  now(): number;
}

const statusOf = async (d: ManagedFlowDeps): Promise<ManagedStatus | undefined> => { await d.refresh(); return d.state().managed; };
const reasonOf = (e: unknown): string => shown(e instanceof Error ? e.message : t("ui.managed_flow.the_request_failed"), 240);

/** Sends `managed.configure`. A refusal is shown as what the gateway said and nothing changes; returns whether it was accepted. */
async function configure(d: ManagedFlowDeps, patch: Record<string, unknown>, failure: string): Promise<boolean> {
  try {
    await d.gateway("managed.configure", patch);
  } catch (e) {
    d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(e) }));
    await d.refresh().catch(() => undefined);
    return false;
  }
  await d.refresh();
  return true;
}

/** The connector name rule of the gateway: at most 64 characters, no control characters. */
export function validateConnectorName(input: string): string | undefined {
  const s = input.trim();
  if (s === "") return t("ui.managed_flow.enter_the_name_of_your_connector");
  if (s.length > 64) return t("ui.managed_flow.use_at_most_64_characters");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) return t("ui.managed_flow.use_plain_text_on_one_line");
  return undefined;
}

/** The optional connector app id: a plain identifier, or empty for none. */
export function validateAppId(input: string): string | undefined {
  const s = input.trim();
  if (s === "") return undefined;
  if (s.length > 128 || !/^[A-Za-z0-9_\-:/.]+$/.test(s)) return t("ui.managed_flow.use_letters_digits_and_only_at");
  return undefined;
}

export function validateProfileFolder(input: string): string | undefined {
  const s = input.trim();
  if (s.length > 1024) return t("ui.managed_flow.that_path_is_too_long");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) return t("ui.managed_flow.use_a_plain_path_on_one_label");
  return undefined;
}

async function askConnectorName(d: ManagedFlowDeps, current: string): Promise<string | undefined> {
  const text = await d.ui.input({
    title: t("ui.managed_flow.codemcp_managed_agents_connector"),
    prompt: t("ui.managed_flow.the_name_of_your_codemcp_connector"),
    ...(current !== "" ? { value: current } : {}),
    validate: validateConnectorName,
  });
  return text === undefined || validateConnectorName(text) !== undefined ? undefined : text.trim();
}

/** Asks for the optional app id: `undefined` when dismissed, `""` when left empty (clears it). */
async function askAppId(d: ManagedFlowDeps, current: string): Promise<string | undefined> {
  const text = await d.ui.input({
    title: t("ui.managed_flow.codemcp_managed_agents_connector_app_id"),
    prompt: t("ui.managed_flow.an_extra_way_to_recognise_the"),
    ...(current !== "" ? { value: current } : {}),
    validate: validateAppId,
  });
  return text === undefined || validateAppId(text) !== undefined ? undefined : text.trim();
}

/** Turns managed agents on after the terms were read and accepted; the gateway hears `acknowledgeTerms` only after that answer. */
export async function enableManaged(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (status === undefined) { d.ui.warn(t("ui.managed_flow.the_gateway_has_not_reported_the")); return; }
  if (status.enabled) { d.ui.info(t("ui.managed_flow.managed_agents_are_already_on")); return; }
  let name: string | undefined;
  if (status.config.connectorName === "") {
    name = await askConnectorName(d, "");
    if (name === undefined) return;
  }
  const accepted = await d.ui.confirm(t("ui.managed_flow.turn_on_managed_agents"), `${managedTerms()} ${t("ui.managed_flow.nothing_starts_until_an_mcp_client")}`, t("ui.managed_flow.i_understand_enable"));
  if (!accepted) return;
  const patch: Record<string, unknown> = { enabled: true, acknowledgeTerms: true, ...(name !== undefined ? { connectorName: name } : {}) };
  if (!(await configure(d, patch, t("ui.managed_flow.managed_agents_were_not_turned_on")))) return;
  const after = d.state().managed;
  const problem = after === undefined ? undefined : firstProblem(after);
  d.ui.info(`${t("ui.managed_flow.managed_agents_are_on")}${problem !== undefined ? ` ${t("ui.managed_flow.not_ready_yet", { problem })}` : ""} ${t("ui.managed_flow.nothing_was_opened_or_sent_use")}`);
}

export async function disableManaged(d: ManagedFlowDeps): Promise<boolean> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.info(t("ui.managed_flow.managed_agents_are_already_off")); return true; }
  const running = status.agents.running + status.agents.queued;
  const detail = `${t("ui.managed_flow.no_new_managed_agent_can_start")} ${running > 0 ? (t("ui.managed_flow.agents_are_still_running_or_queued", { count: running })) : t("ui.managed_flow.no_agent_is_running")} ${t("ui.managed_flow.your_connector_browser_and_sign_in")}`;
  if (!(await d.ui.confirm(t("ui.managed_flow.turn_off_managed_agents"), detail, t("common.turn_off")))) return false;
  if (!(await configure(d, { enabled: false }, t("ui.managed_flow.managed_agents_were_not_turned_off")))) return false;
  d.ui.info(t("ui.managed_flow.managed_agents_are_off"));
  return true;
}

/** Runs the non-sending preflight (about 30 seconds) behind a progress notification and says what it found. */
export async function checkReadiness(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.warn(t("ui.managed_flow.turn_managed_agents_on_before_checking")); return; }
  const result = await d.ui.progress(t("ui.managed_flow.codemcp_checking_managed_agents_no_message"), async () => {
    const r = parseManagedCheck(await d.gateway("managed.check", {}));
    if (!r) throw unreadable(t("ui.managed_flow.a_readiness_result"));
    return r;
  });
  await d.refresh();
  const failed = result.readiness.filter((r) => !r.ok);
  if (result.ready && failed.length === 0) { d.ui.info(t("ui.managed_flow.managed_agents_are_ready_the_browser")); return; }
  const after = d.state().managed;
  d.ui.warn(`${t("ui.managed_flow.managed_agents_are_not_ready")}${after !== undefined ? (firstProblem(after) !== undefined ? `: ${firstProblem(after)}` : "") : ""}. ${t("ui.managed_flow.open_the_control_center_managed_agents")}`);
}

export async function configureConnector(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const name = await askConnectorName(d, status?.config.connectorName ?? "");
  if (name === undefined) return;
  const appId = await askAppId(d, status?.config.connectorAppId ?? "");
  if (appId === undefined) return;
  if (!(await configure(d, { connectorName: name, connectorAppId: appId === "" ? null : appId }, t("ui.managed_flow.the_connector_was_not_saved")))) return;
  d.ui.info(t("ui.managed_flow.the_connector_is_it_is_not", { value: shown(name, 64) }));
}

export async function chooseBrowser(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const current = status?.config.adapter;
  const picked = await d.ui.choose<Adapter>(t("ui.managed_flow.codemcp_browser_for_managed_agents"), t("ui.managed_flow.choose_where_managed_agents_open_chatgpt"), ADAPTERS.map((a): Choice<Adapter> => ({
    label: browserLabel(a).label, description: a === current ? t("ui.browser_settings.current") : "", detail: browserLabel(a).detail, value: a,
  })));
  if (picked === undefined) return;
  if (picked === current) { d.ui.info(t("ui.managed_flow.that_browser_is_already_chosen")); return; }
  if (!(await configure(d, { adapter: picked }, t("ui.managed_flow.the_browser_was_not_changed")))) return;
  d.ui.info(t("ui.managed_flow.managed_agents_will_use_the_sign", { label: browserLabel(picked).label }));
}

export async function setProfileFolder(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const text = await d.ui.input({
    title: t("ui.managed_flow.codemcp_chrome_profile_folder_for_managed"),
    prompt: t("ui.managed_flow.the_folder_of_the_one_chrome"),
    ...(status?.config.userDataDir ? { value: status.config.userDataDir } : {}),
    validate: validateProfileFolder,
  });
  if (text === undefined || validateProfileFolder(text) !== undefined) return;
  const folder = text.trim();
  if (!(await configure(d, { userDataDir: folder === "" ? null : folder }, t("ui.managed_flow.the_profile_folder_was_not_saved")))) return;
  d.ui.info(folder === "" ? t("ui.managed_flow.codemcp_chooses_the_chrome_profile_folder") : `${t("ui.managed_flow.the_chrome_profile_folder_is", { value: shown(folder, 200) })}${status?.config.adapter === "integrated" ? ` ${t("ui.managed_flow.it_applies_only_when_the_browser")}` : ""}`);
}

export async function setMaxAgents(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const current = status?.config.maxAgents;
  const picked = await d.ui.choose<number>(t("ui.managed_flow.codemcp_managed_agents_running_at_once"), t("ui.managed_flow.choose_how_many_may_run_at"), Array.from({ length: MAX_AGENTS_LIMIT }, (_, i): Choice<number> => ({
    label: String(i + 1), description: i + 1 === current ? t("ui.browser_settings.current") : "", detail: i === 0 ? t("ui.managed_flow.one_at_a_time") : t("ui.managed_flow.up_to_chat_tabs_at_once", { value: i + 1 }), value: i + 1,
  })));
  if (picked === undefined) return;
  if (picked === current) { d.ui.info(t("ui.managed_flow.that_is_already_the_limit")); return; }
  if (!(await configure(d, { maxAgents: picked }, t("ui.managed_flow.the_limit_was_not_changed")))) return;
  d.ui.info(t("ui.managed_flow.up_to_managed_agents_run_at", { count: picked }));
}

// ------------------------------------------------------------------------------------------------ agents

export function agentChoice(a: ManagedAgent, now: number): Choice<string> {
  const info = STATE_INFO[a.state];
  return {
    label: `${a.depth > 0 ? "↳ " : ""}${agentTitle(a, 60)}`,
    description: t("ui.managed_flow.attempt_turn", { label: info.label, attempt: a.attempt, turn: a.turn }),
    detail: `${t("ui.managed_flow.value_updated_updated", { value: a.parentId === null ? t("ui.managed_flow.managed_autonomous") : t("ui.managed_flow.managed_autonomous_subagent"), updated: ago(now - a.updatedMs) })}${a.statusReason !== "" ? ` · ${shown(a.statusReason, 100)}` : ""}`,
    value: a.id,
  };
}

async function agentList(d: ManagedFlowDeps): Promise<ManagedAgent[]> {
  const page = parseManagedAgentPage(await d.gateway("agents.managed.list", { offset: 0, limit: PAGE_LIMIT }));
  if (!page) throw unreadable(t("ui.managed_flow.a_list_of_managed_agents"));
  return page.agents;
}

async function agentGet(d: ManagedFlowDeps, id: string): Promise<ManagedAgent | undefined> {
  if (!AGENT_ID.test(id)) return undefined;
  try {
    const a = parseManagedAgent(await d.gateway("agents.managed.get", { agentId: id }));
    if (!a) throw unreadable(t("ui.managed_flow.a_managed_agent"));
    return a;
  } catch (e) {
    if (e instanceof Error && /no such managed agent/i.test(e.message)) return undefined;
    throw e;
  }
}

/** The Quick Pick of agents; choosing one opens its details in the Control Center. */
export async function showAgents(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.info(t("ui.managed_flow.managed_agents_are_off_turn_them")); return; }
  const agents = await agentList(d);
  if (agents.length === 0) { d.ui.info(t("ui.managed_flow.no_managed_agent_has_run_yet")); return; }
  const id = await d.ui.choose<string>(t("ui.managed_flow.codemcp_managed_agents_autonomous"), t("ui.managed_flow.choose_an_agent_to_see_its"), [
    { label: t("ui.managed_flow.managed_agents", { count: agents.length }), description: t("ui.managed_flow.chat_tasks_that_you_send_yourself"), separator: true },
    ...agents.map((a) => agentChoice(a, d.now())),
  ]);
  if (id !== undefined) d.openAgent(id);
}

/** Cancels one agent after a confirmation; the message afterwards is the outcome the gateway reported, never more. */
export async function cancelAgent(d: ManagedFlowDeps, agentId: string | undefined): Promise<void> {
  let id = agentId;
  if (id === undefined) {
    const cancellable = (await agentList(d)).filter((a) => canCancel(a.state));
    if (cancellable.length === 0) { d.ui.info(t("ui.managed_flow.no_managed_agent_is_running_or")); return; }
    id = cancellable.length === 1 ? cancellable[0]?.id : await d.ui.choose<string>(t("ui.managed_flow.codemcp_cancel_a_managed_agent"), t("ui.managed_flow.choose_an_agent_you_are_asked"), cancellable.map((a) => agentChoice(a, d.now())));
    if (id === undefined) return;
  }
  const agent = await agentGet(d, id);
  if (!agent) { d.ui.warn(t("ui.managed_flow.that_managed_agent_no_longer_exists")); await d.refresh(); return; }
  if (isTerminal(agent.state)) { d.ui.info(t("ui.managed_flow.that_agent_has_already_ended", { value: STATE_INFO[agent.state].label.toLowerCase() })); return; }
  const title = agentTitle(agent, 60);
  if (!(await d.ui.confirm(t("ui.managed_flow.cancel_the_managed_agent", { title }), t("ui.managed_flow.codemcp_withdraws_its_access_and_closes"), t("ui.managed_flow.cancel_agent")))) return;
  const out = parseManagedCancel(await d.gateway("agents.managed.cancel", { agentId: agent.id }));
  await d.refresh();
  if (!out) { d.ui.warn(t("ui.managed_flow.cancel_was_sent_but_the_gateway")); return; }
  const outcome = cancelOutcome(out);
  if (outcome.confirmed) d.ui.info(outcome.text);
  else d.ui.warn(outcome.text);
}

/** Removes one agent that never ran, after a confirmation. The gateway refuses anything else, so the page cannot delete a record of real work. */
export async function deleteAgent(d: ManagedFlowDeps, agentId: string | undefined): Promise<void> {
  let id = agentId;
  if (id === undefined) {
    const deletable = (await agentList(d)).filter((a) => canDelete(a));
    if (deletable.length === 0) { d.ui.info(t("ui.managed_flow.no_managed_agent_can_be_deleted")); return; }
    id = deletable.length === 1 ? deletable[0]?.id : await d.ui.choose<string>(t("ui.managed_flow.codemcp_delete_a_managed_agent"), t("ui.managed_flow.choose_an_agent_that_has_not_run"), deletable.map((a) => agentChoice(a, d.now())));
    if (id === undefined) return;
  }
  const agent = await agentGet(d, id);
  if (!agent) { d.ui.warn(t("ui.managed_flow.that_managed_agent_no_longer_exists")); await d.refresh(); return; }
  if (!canDelete(agent)) { d.ui.warn(t("ui.managed_flow.only_an_agent_that_has_not_run")); return; }
  const title = agentTitle(agent, 60);
  if (!(await d.ui.confirm(t("ui.managed_flow.delete_the_managed_agent", { title }), t("ui.managed_flow.it_has_not_run_it_is_removed"), t("ui.managed_flow.delete_agent")))) return;
  const out = parseManagedDelete(await d.gateway("agents.managed.delete", { agentId: agent.id }));
  await d.refresh();
  if (!out) { d.ui.warn(t("ui.managed_flow.delete_was_sent_but_the_gateway")); return; }
  d.ui.info(t("ui.managed_flow.the_managed_agent_was_deleted"));
}

/** Copies the canonical result (what the child reported through agent_complete); never the untrusted ChatGPT reply. */
export async function copyResult(d: ManagedFlowDeps, agentId: string | undefined): Promise<void> {
  let id = agentId;
  if (id === undefined) {
    const withResult = (await agentList(d)).filter((a) => a.result !== null);
    if (withResult.length === 0) { d.ui.info(t("ui.managed_flow.no_managed_agent_has_reported_a")); return; }
    id = withResult.length === 1 ? withResult[0]?.id : await d.ui.choose<string>(t("ui.managed_flow.codemcp_copy_a_managed_agent_s"), t("ui.managed_flow.choose_an_agent"), withResult.map((a) => agentChoice(a, d.now())));
    if (id === undefined) return;
  }
  const agent = await agentGet(d, id);
  if (!agent) { d.ui.warn(t("ui.managed_flow.that_managed_agent_no_longer_exists")); return; }
  if (agent.result === null) { d.ui.warn(t("ui.managed_flow.that_agent_has_not_reported_a")); return; }
  const text = agent.result.resultMarkdown !== "" ? agent.result.resultMarkdown : agent.result.summary;
  await d.ui.copy(text);
  d.ui.info(t("ui.managed_flow.copied_the_result_it_is_what"));
}
