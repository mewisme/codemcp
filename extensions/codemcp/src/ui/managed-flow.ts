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
  AGENT_ID, PAGE_LIMIT, STATE_INFO, anyBackendOn, canCancel, canDelete, cancelOutcome, isTerminal, parseManagedAgent, parseManagedAgentPage, parseManagedCancel, parseManagedDelete, unreadable,
  type ManagedAgent, type ManagedStatus,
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
  if (status === undefined || !anyBackendOn(status)) { d.ui.info(t("ui.managed_flow.managed_agents_are_off_turn_them")); return; }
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
