// What happens when the person cancels a subagent run or changes the limits every run is held to. Free of `vscode` so the rules
// are testable. The gateway is called only after an explicit choice, a run is "cancelled" only when the gateway said so, and
// settings the gateway could not read are never written over. Nothing here starts a run: only an MCP client does.
import { t } from "../i18n.js";
import { BUDGET_KEYS, BUDGET_LABEL, faultText, unreadable, validatePathPattern, validateWholeNumber, type BudgetKey } from "./model-api.js";
import { reasonOf, type ModelApiFlowUi } from "./model-api-flow.js";
import type { UiState } from "./models.js";
import { shown } from "./oauth-consent.js";
import { MAX_PATH_DENY, RUN_SCOPES, isActive, isRunId, parseRun, parseRuns, parseSubagentStatus, stateInfo, type Run, type SubagentStatus } from "./subagent.js";

export interface SubagentFlowDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  ui: Pick<ModelApiFlowUi, "choose" | "confirm" | "input" | "info" | "warn">;
  /** The facts as last fetched. */
  state(): UiState;
  /** Fetches the status and the runs so a decision is made on current facts. */
  refresh(): Promise<void>;
}

export const runTitle = (r: Pick<Run, "title" | "runId">, max = 80): string => (r.title.trim() !== "" ? shown(r.title, max) : r.runId.slice(0, 12));

// ------------------------------------------------------------------------------------------------ runs

/** Cancels one run after a confirmation; the message afterwards is the state the gateway reported, never more. */
export async function cancelRun(d: SubagentFlowDeps, runId: string | undefined): Promise<void> {
  const list = parseRuns(await d.gateway("subagent.runs", {}));
  if (!list) throw unreadable(t("ui.subagent_flow.a_list_of_runs"));
  const active = list.runs.filter((r) => isActive(r.state));
  let run: Run | undefined;
  if (runId !== undefined) {
    run = isRunId(runId) ? list.runs.find((r) => r.runId === runId) : undefined;
    if (!run) { d.ui.warn(t("ui.subagent_flow.that_run_is_no_longer_known")); await d.refresh(); return; }
    if (!isActive(run.state)) { d.ui.info(t("ui.subagent_flow.that_run_has_already_ended", { state: stateInfo(run.state).label })); await d.refresh(); return; }
  } else {
    if (active.length === 0) { d.ui.info(t("ui.subagent_flow.no_run_is_running_or_queued")); return; }
    const id = await d.ui.choose<string>(t("ui.subagent_flow.cancel_a_run"), t("ui.subagent_flow.choose_a_run"), active.map((r) => ({ label: runTitle(r), description: stateInfo(r.state).label, detail: r.runId, value: r.runId })));
    run = active.find((r) => r.runId === id);
    if (!run) return;
  }
  if (!(await d.ui.confirm(t("ui.subagent_flow.cancel_the_run_question", { title: runTitle(run) }), t("ui.subagent_flow.what_it_already_did_stays"), t("ui.subagent_flow.cancel_run")))) return;
  const after = parseRun(await d.gateway("subagent.cancel", { runId: run.runId }));
  await d.refresh();
  if (!after) { d.ui.warn(t("ui.subagent_flow.cancel_was_sent_but_the_answer_could_not_be_read")); return; }
  if (after.state === "cancelled") d.ui.info(t("ui.subagent_flow.the_run_was_cancelled"));
  else if (after.state === "unknown") d.ui.warn(t("ui.subagent_flow.cancelled_but_the_outcome_is_unknown"));
  else if (isActive(after.state)) d.ui.warn(t("ui.subagent_flow.cancel_requested_not_confirmed_yet"));
  else d.ui.info(t("ui.subagent_flow.that_run_has_already_ended", { state: stateInfo(after.state).label }));
}

// ------------------------------------------------------------------------------------------------ limits

/** The settings for a change: undefined (after saying why) when they are not known or the gateway could not read its stored ones. */
async function current(d: SubagentFlowDeps): Promise<SubagentStatus | undefined> {
  await d.refresh();
  const s = d.state().subagent;
  if (!s) { d.ui.warn(t("ui.subagent_flow.the_gateway_has_not_reported_the_settings")); return undefined; }
  if (s.fault !== null) { d.ui.warn(faultText(s.fault)); return undefined; }
  return s;
}

/** Writes one change. Returns the settings the gateway answered with, or undefined after a refusal was shown. */
async function configure(d: SubagentFlowDeps, patch: Record<string, unknown>): Promise<SubagentStatus | undefined> {
  const failure = t("ui.subagent_flow.the_setting_was_not_changed");
  try {
    const out = parseSubagentStatus(await d.gateway("subagent.configure", { patch }));
    if (!out) throw unreadable(t("ui.subagent_flow.the_settings"));
    await d.refresh().catch(() => undefined);
    return out;
  } catch (e) {
    d.ui.warn(t("common.failure_detail", { failure, detail: reasonOf(e) }));
    await d.refresh().catch(() => undefined);
    return undefined;
  }
}

const unfinished = (s: SubagentStatus): number => s.running + s.queued;

export async function enableSubagent(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  if (s.config.enabled) { d.ui.info(t("ui.subagent_flow.already_on")); return; }
  if (await configure(d, { enabled: true })) d.ui.info(t("ui.subagent_flow.is_on"));
}

export async function disableSubagent(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  if (!s.config.enabled) { d.ui.info(t("ui.subagent_flow.already_off")); return; }
  const busy = unfinished(s);
  if (!(await d.ui.confirm(t("ui.subagent_flow.turn_off_question"), [t("ui.subagent_flow.no_new_run_can_start"), ...(busy > 0 ? [t("ui.subagent_flow.runs_will_be_cancelled", { count: busy })] : [])].join(" "), t("common.turn_off")))) return;
  if (await configure(d, { enabled: false })) d.ui.info(t("ui.subagent_flow.is_off"));
}

const CEILINGS: readonly string[][] = RUN_SCOPES.map((_, i) => RUN_SCOPES.slice(0, i + 1));
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

/** Sets the most a run may be granted. Widening it to commands or the network asks first, and so does taking a scope away while runs work: the gateway cancels those that hold it. */
export async function setScopeCeiling(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  const now = s.config.scopeCeiling;
  const picked = await d.ui.choose<string[]>(t("ui.subagent_flow.scope_ceiling"), t("ui.subagent_flow.the_most_a_run_may_be_granted"), CEILINGS.map((c) => ({ label: c.join(", "), selected: same(c, now), description: same(c, now) ? t("ui.model_api_flow.current") : "", value: c })));
  if (picked === undefined || same(picked, now)) return;
  const widening = picked.some((x) => (x === "execute" || x === "network") && !now.includes(x));
  if (widening && !(await d.ui.confirm(t("ui.subagent_flow.let_runs_do_more_question"), t("ui.subagent_flow.runs_may_be_granted", { scopes: picked.join(", ") }), t("ui.model_api_flow.allow_this")))) return;
  const narrowing = now.some((x) => !picked.includes(x));
  if (narrowing && unfinished(s) > 0 && !(await d.ui.confirm(t("ui.subagent_flow.let_runs_do_less_question"), t("ui.subagent_flow.runs_that_hold_more_are_cancelled", { scopes: picked.join(", ") }), t("ui.subagent_flow.change_and_cancel_runs")))) return;
  if (await configure(d, { scopeCeiling: picked })) d.ui.info(t("ui.subagent_flow.scope_ceiling_is_now", { scopes: picked.join(", ") }));
}

/** Sets one limit of the default budget of a run. */
export async function setBudget(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  const budget = s.config.budget;
  const key = await d.ui.choose<BudgetKey>(t("ui.subagent_flow.budget_of_a_run"), t("ui.subagent_flow.what_a_run_may_use"), BUDGET_KEYS.map((k) => ({ label: BUDGET_LABEL(k), description: budget[k] === undefined ? "" : budget[k].toLocaleString("en-US"), value: k })));
  if (key === undefined) return;
  const raw = await d.ui.input({ title: BUDGET_LABEL(key), prompt: t("ui.model_api_flow.enter_the_new_ceiling_as_a_whole_number"), ...(budget[key] !== undefined ? { value: String(budget[key]) } : {}), validate: validateWholeNumber(1, s.limits.budget[key] ?? Number.MAX_SAFE_INTEGER) });
  if (raw === undefined) return;
  if (await configure(d, { budget: { [key]: Number(raw.trim()) } })) d.ui.info(t("ui.model_api_flow.budget_changed"));
}

export async function setMaxRunning(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  const max = Math.max(1, s.limits.maxRunning);
  const raw = await d.ui.input({ title: t("ui.subagent_flow.runs_at_once"), prompt: t("ui.subagent_flow.how_many_runs_may_work_at_the_same_time", { max }), value: String(s.config.maxRunning), validate: validateWholeNumber(1, max) });
  if (raw !== undefined) await configure(d, { maxRunning: Number(raw.trim()) });
}

export async function addPathDeny(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  const list = s.config.pathDeny;
  if (list.length >= MAX_PATH_DENY) { d.ui.warn(t("ui.model_api_flow.the_list_is_full")); return; }
  const raw = await d.ui.input({ title: t("ui.subagent_flow.deny_a_path"), prompt: t("ui.model_api_flow.a_pattern_relative_to_the_workspace_root"), validate: (v) => validatePathPattern(v) ?? (list.includes(v.trim()) ? t("ui.model_api_flow.that_pattern_is_already_listed") : undefined) });
  if (raw === undefined) return;
  const busy = unfinished(s);
  if (busy > 0 && !(await d.ui.confirm(t("ui.subagent_flow.deny_the_path_question", { path: shown(raw.trim(), 120) }), t("ui.subagent_flow.runs_will_be_cancelled", { count: busy }), t("ui.subagent_flow.change_and_cancel_runs")))) return;
  await changePaths(d, (now) => (now.includes(raw.trim()) ? now : [...now, raw.trim()]));
}

export async function removePathDeny(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  const list = s.config.pathDeny;
  if (list.length === 0) { d.ui.info(t("ui.subagent_flow.no_path_is_denied")); return; }
  const pattern = await d.ui.choose<string>(t("ui.model_api_flow.remove_a_denied_path"), t("ui.model_api_flow.choose_the_pattern_to_remove"), list.map((p) => ({ label: shown(p, 120), value: p })));
  if (pattern === undefined) return;
  if (!(await d.ui.confirm(t("ui.model_api_flow.stop_denying_the_path", { path: shown(pattern, 120) }), t("ui.subagent_flow.runs_may_reach_it_again"), t("ui.model_api_flow.remove_the_path")))) return;
  await changePaths(d, (now) => now.filter((p) => p !== pattern));
}

/** The whole list is written, so it is read again first: a path another window denied meanwhile stays denied. */
async function changePaths(d: SubagentFlowDeps, change: (now: readonly string[]) => readonly string[]): Promise<void> {
  const s = await current(d);
  if (s) await configure(d, { pathDeny: change(s.config.pathDeny) });
}
