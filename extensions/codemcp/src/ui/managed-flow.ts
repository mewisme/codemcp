// What happens when the person turns managed agents on or off, checks them, changes their settings, looks at an agent, cancels
// one or copies a result. Free of `vscode` so the rules are testable: every question is a native Quick Pick or Input Box (never
// a modal), the gateway is called only after an explicit choice, enabling needs the terms to be accepted with Cancel as the
// default answer, dismissing does nothing, and no message claims more than the gateway reported (an agent is "cancelled" only
// when the gateway said so). No secret exists in this contract. Text from the gateway or from ChatGPT is neutralised before it
// is put in a label.
import { tr } from "../i18n.js";
import type { UiState } from "./models.js";
import { shown } from "./oauth-consent.js";
import type { Choice } from "./operations-flow.js";
import {
  AGENT_ID, browserLabel, managedTerms, MAX_AGENTS_LIMIT, PAGE_LIMIT, STATE_INFO, ADAPTERS, canCancel, cancelOutcome, firstProblem, isTerminal, parseManagedAgent, parseManagedAgentPage, parseManagedCancel, parseManagedCheck, unreadable,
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
const reasonOf = (e: unknown): string => shown(e instanceof Error ? e.message : tr("the request failed"), 240);

/** Sends `managed.configure`. A refusal is shown as what the gateway said and nothing changes; returns whether it was accepted. */
async function configure(d: ManagedFlowDeps, patch: Record<string, unknown>, failure: string): Promise<boolean> {
  try {
    await d.gateway("managed.configure", patch);
  } catch (e) {
    d.ui.warn(tr("{0}: {1}", failure, reasonOf(e)));
    await d.refresh().catch(() => undefined);
    return false;
  }
  await d.refresh();
  return true;
}

/** The connector name rule of the gateway: at most 64 characters, no control characters. */
export function validateConnectorName(input: string): string | undefined {
  const s = input.trim();
  if (s === "") return tr("Enter the name of your connector, exactly as ChatGPT shows it.");
  if (s.length > 64) return tr("Use at most 64 characters.");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) return tr("Use plain text on one line.");
  return undefined;
}

/** The optional connector app id: a plain identifier, or empty for none. */
export function validateAppId(input: string): string | undefined {
  const s = input.trim();
  if (s === "") return undefined;
  if (s.length > 128 || !/^[A-Za-z0-9_\-:/.]+$/.test(s)) return tr("Use letters, digits and _ - : / . only (at most 128), or leave it empty.");
  return undefined;
}

export function validateProfileFolder(input: string): string | undefined {
  const s = input.trim();
  if (s.length > 1024) return tr("That path is too long.");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) return tr("Use a plain path on one line.");
  return undefined;
}

async function askConnectorName(d: ManagedFlowDeps, current: string): Promise<string | undefined> {
  const text = await d.ui.input({
    title: tr("CodeMCP: managed agents connector"),
    prompt: tr("The name of your CodeMCP connector as it appears in the ChatGPT composer (required)."),
    ...(current !== "" ? { value: current } : {}),
    validate: validateConnectorName,
  });
  return text === undefined || validateConnectorName(text) !== undefined ? undefined : text.trim();
}

/** Asks for the optional app id: `undefined` when dismissed, `""` when left empty (clears it). */
async function askAppId(d: ManagedFlowDeps, current: string): Promise<string | undefined> {
  const text = await d.ui.input({
    title: tr("CodeMCP: managed agents connector app id (optional)"),
    prompt: tr("An extra way to recognise the connector's chip in ChatGPT. Leave it empty if you do not know it."),
    ...(current !== "" ? { value: current } : {}),
    validate: validateAppId,
  });
  return text === undefined || validateAppId(text) !== undefined ? undefined : text.trim();
}

/** Turns managed agents on after the terms were read and accepted; the gateway hears `acknowledgeTerms` only after that answer. */
export async function enableManaged(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (status === undefined) { d.ui.warn(tr("The gateway has not reported the managed agents state, so they cannot be turned on yet.")); return; }
  if (status.enabled) { d.ui.info(tr("Managed agents are already on.")); return; }
  let name: string | undefined;
  if (status.config.connectorName === "") {
    name = await askConnectorName(d, "");
    if (name === undefined) return;
  }
  const accepted = await d.ui.confirm(tr("Turn on managed agents?"), `${managedTerms()} ${tr("Nothing starts until an MCP client asks for a managed agent.")}`, tr("I understand, enable"));
  if (!accepted) return;
  const patch: Record<string, unknown> = { enabled: true, acknowledgeTerms: true, ...(name !== undefined ? { connectorName: name } : {}) };
  if (!(await configure(d, patch, tr("Managed agents were not turned on")))) return;
  const after = d.state().managed;
  const problem = after === undefined ? undefined : firstProblem(after);
  d.ui.info(`${tr("Managed agents are on.")}${problem !== undefined ? ` ${tr("Not ready yet: {0}.", problem)}` : ""} ${tr("Nothing was opened or sent. Use Check readiness to verify the browser, the sign-in and the connector.")}`);
}

export async function disableManaged(d: ManagedFlowDeps): Promise<boolean> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.info(tr("Managed agents are already off.")); return true; }
  const running = status.agents.running + status.agents.queued;
  const detail = `${tr("No new managed agent can start.")} ${running > 0 ? (running === 1 ? tr("1 agent is still running or queued and is not stopped by this: cancel it from the Managed agents page.") : tr("{0} agents are still running or queued and are not stopped by this: cancel them from the Managed agents page.", running)) : tr("No agent is running.")} ${tr("Your connector, browser and sign-in settings are kept.")}`;
  if (!(await d.ui.confirm(tr("Turn off managed agents?"), detail, tr("Turn off")))) return false;
  if (!(await configure(d, { enabled: false }, tr("Managed agents were not turned off")))) return false;
  d.ui.info(tr("Managed agents are off."));
  return true;
}

/** Runs the non-sending preflight (about 30 seconds) behind a progress notification and says what it found. */
export async function checkReadiness(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.warn(tr("Turn managed agents on before checking them.")); return; }
  const result = await d.ui.progress(tr("CodeMCP: checking managed agents (no message is sent; this can take about 30 seconds)…"), async () => {
    const r = parseManagedCheck(await d.gateway("managed.check", {}));
    if (!r) throw unreadable(tr("a readiness result"));
    return r;
  });
  await d.refresh();
  const failed = result.readiness.filter((r) => !r.ok);
  if (result.ready && failed.length === 0) { d.ui.info(tr("Managed agents are ready: the browser, the ChatGPT sign-in and the connector were verified.")); return; }
  const after = d.state().managed;
  d.ui.warn(`${tr("Managed agents are not ready")}${after !== undefined ? (firstProblem(after) !== undefined ? `: ${firstProblem(after)}` : "") : ""}. ${tr("Open the Control Center → Managed Agents for each check.")}`);
}

export async function configureConnector(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const name = await askConnectorName(d, status?.config.connectorName ?? "");
  if (name === undefined) return;
  const appId = await askAppId(d, status?.config.connectorAppId ?? "");
  if (appId === undefined) return;
  if (!(await configure(d, { connectorName: name, connectorAppId: appId === "" ? null : appId }, tr("The connector was not saved")))) return;
  d.ui.info(tr("The connector is “{0}”. It is not verified yet: use Check readiness.", shown(name, 64)));
}

export async function chooseBrowser(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const current = status?.config.adapter;
  const picked = await d.ui.choose<Adapter>(tr("CodeMCP: browser for managed agents"), tr("Choose where managed agents open ChatGPT (Escape does nothing)"), ADAPTERS.map((a): Choice<Adapter> => ({
    label: browserLabel(a).label, description: a === current ? tr("current") : "", detail: browserLabel(a).detail, value: a,
  })));
  if (picked === undefined) return;
  if (picked === current) { d.ui.info(tr("That browser is already chosen.")); return; }
  if (!(await configure(d, { adapter: picked }, tr("The browser was not changed")))) return;
  d.ui.info(tr("Managed agents will use the {0}. Sign in to ChatGPT there yourself if you have not, then use Check readiness.", browserLabel(picked).label));
}

export async function setProfileFolder(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const text = await d.ui.input({
    title: tr("CodeMCP: Chrome profile folder for managed agents"),
    prompt: tr("The folder of the one Chrome profile managed agents use (installed browser only). Leave it empty to let CodeMCP choose."),
    ...(status?.config.userDataDir ? { value: status.config.userDataDir } : {}),
    validate: validateProfileFolder,
  });
  if (text === undefined || validateProfileFolder(text) !== undefined) return;
  const folder = text.trim();
  if (!(await configure(d, { userDataDir: folder === "" ? null : folder }, tr("The profile folder was not saved")))) return;
  d.ui.info(folder === "" ? tr("CodeMCP chooses the Chrome profile folder.") : `${tr("The Chrome profile folder is {0}.", shown(folder, 200))}${status?.config.adapter === "integrated" ? ` ${tr("It applies only when the browser is the Chrome profile.")}` : ""}`);
}

export async function setMaxAgents(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  const current = status?.config.maxAgents;
  const picked = await d.ui.choose<number>(tr("CodeMCP: managed agents running at once"), tr("Choose how many may run at the same time (Escape does nothing)"), Array.from({ length: MAX_AGENTS_LIMIT }, (_, i): Choice<number> => ({
    label: String(i + 1), description: i + 1 === current ? tr("current") : "", detail: i === 0 ? tr("One at a time.") : tr("Up to {0} chat tabs at once.", i + 1), value: i + 1,
  })));
  if (picked === undefined) return;
  if (picked === current) { d.ui.info(tr("That is already the limit.")); return; }
  if (!(await configure(d, { maxAgents: picked }, tr("The limit was not changed")))) return;
  d.ui.info(picked === 1 ? tr("Up to 1 managed agent runs at once.") : tr("Up to {0} managed agents run at once.", picked));
}

// ------------------------------------------------------------------------------------------------ agents

export function agentChoice(a: ManagedAgent, now: number): Choice<string> {
  const info = STATE_INFO[a.state];
  return {
    label: `${a.depth > 0 ? "↳ " : ""}${agentTitle(a, 60)}`,
    description: tr("{0} · attempt {1} · turn {2}", info.label, a.attempt, a.turn),
    detail: `${tr("{0} · updated {1}", a.parentId === null ? tr("Managed (autonomous)") : tr("Managed (autonomous) subagent"), ago(now - a.updatedMs))}${a.statusReason !== "" ? ` · ${shown(a.statusReason, 100)}` : ""}`,
    value: a.id,
  };
}

async function agentList(d: ManagedFlowDeps): Promise<ManagedAgent[]> {
  const page = parseManagedAgentPage(await d.gateway("agents.managed.list", { offset: 0, limit: PAGE_LIMIT }));
  if (!page) throw unreadable(tr("a list of managed agents"));
  return page.agents;
}

async function agentGet(d: ManagedFlowDeps, id: string): Promise<ManagedAgent | undefined> {
  if (!AGENT_ID.test(id)) return undefined;
  try {
    const a = parseManagedAgent(await d.gateway("agents.managed.get", { agentId: id }));
    if (!a) throw unreadable(tr("a managed agent"));
    return a;
  } catch (e) {
    if (e instanceof Error && /no such managed agent/i.test(e.message)) return undefined;
    throw e;
  }
}

/** The Quick Pick of agents; choosing one opens its details in the Control Center. */
export async function showAgents(d: ManagedFlowDeps): Promise<void> {
  const status = await statusOf(d);
  if (status?.enabled !== true) { d.ui.info(tr("Managed agents are off. Turn them on first.")); return; }
  const agents = await agentList(d);
  if (agents.length === 0) { d.ui.info(tr("No managed agent has run yet. An MCP client starts one with agent_spawn.")); return; }
  const id = await d.ui.choose<string>(tr("CodeMCP: managed agents (autonomous)"), tr("Choose an agent to see its details (Escape does nothing)"), [
    { label: agents.length === 1 ? tr("1 managed agent") : tr("{0} managed agents", agents.length), description: tr("Chat tasks that you send yourself are listed under Chat Tasks"), separator: true },
    ...agents.map((a) => agentChoice(a, d.now())),
  ]);
  if (id !== undefined) d.openAgent(id);
}

/** Cancels one agent after a confirmation; the message afterwards is the outcome the gateway reported, never more. */
export async function cancelAgent(d: ManagedFlowDeps, agentId: string | undefined): Promise<void> {
  let id = agentId;
  if (id === undefined) {
    const cancellable = (await agentList(d)).filter((a) => canCancel(a.state));
    if (cancellable.length === 0) { d.ui.info(tr("No managed agent is running or waiting.")); return; }
    id = cancellable.length === 1 ? cancellable[0]?.id : await d.ui.choose<string>(tr("CodeMCP: cancel a managed agent"), tr("Choose an agent. You are asked to confirm next."), cancellable.map((a) => agentChoice(a, d.now())));
    if (id === undefined) return;
  }
  const agent = await agentGet(d, id);
  if (!agent) { d.ui.warn(tr("That managed agent no longer exists.")); await d.refresh(); return; }
  if (isTerminal(agent.state)) { d.ui.info(tr("That agent has already ended ({0}).", STATE_INFO[agent.state].label.toLowerCase())); return; }
  const title = agentTitle(agent, 60);
  if (!(await d.ui.confirm(tr("Cancel the managed agent “{0}”?", title), tr("CodeMCP withdraws its access and closes its ChatGPT tab. It is reported as cancelled only once CodeMCP confirms it ended; until then the state can show recovering or unknown. Work it already did is not undone."), tr("Cancel agent")))) return;
  const out = parseManagedCancel(await d.gateway("agents.managed.cancel", { agentId: agent.id }));
  await d.refresh();
  if (!out) { d.ui.warn(tr("Cancel was sent, but the gateway's answer could not be read. Check the agent's state before relying on it.")); return; }
  const outcome = cancelOutcome(out);
  if (outcome.confirmed) d.ui.info(outcome.text);
  else d.ui.warn(outcome.text);
}

/** Copies the canonical result (what the child reported through agent_complete); never the untrusted ChatGPT reply. */
export async function copyResult(d: ManagedFlowDeps, agentId: string | undefined): Promise<void> {
  let id = agentId;
  if (id === undefined) {
    const withResult = (await agentList(d)).filter((a) => a.result !== null);
    if (withResult.length === 0) { d.ui.info(tr("No managed agent has reported a result yet.")); return; }
    id = withResult.length === 1 ? withResult[0]?.id : await d.ui.choose<string>(tr("CodeMCP: copy a managed agent's result"), tr("Choose an agent"), withResult.map((a) => agentChoice(a, d.now())));
    if (id === undefined) return;
  }
  const agent = await agentGet(d, id);
  if (!agent) { d.ui.warn(tr("That managed agent no longer exists.")); return; }
  if (agent.result === null) { d.ui.warn(tr("That agent has not reported a result, so there is nothing to copy.")); return; }
  const text = agent.result.resultMarkdown !== "" ? agent.result.resultMarkdown : agent.result.summary;
  await d.ui.copy(text);
  d.ui.info(tr("Copied the result. It is what the child agent reported itself; CodeMCP has not verified it."));
}
