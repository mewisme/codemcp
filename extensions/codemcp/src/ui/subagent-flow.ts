// What happens when the person cancels a subagent run or changes the limits every run is held to. Free of `vscode` so the rules
// are testable. The gateway is called only after an explicit choice, a run is "cancelled" only when the gateway said so, and
// settings the gateway could not read are never written over. Nothing here starts a run: only an MCP client does.
import { ProtocolError } from "@codemcp/protocol";
import { t } from "../i18n.js";
import { BUDGET_KEYS, BUDGET_LABEL, faultText, unreadable, validatePathPattern, validateWholeNumber, type BudgetKey } from "./model-api.js";
import { reasonOf, type ModelApiFlowUi } from "./model-api-flow.js";
import type { UiState } from "./models.js";
import { scopeInfo } from "./oauth.js";
import { shown } from "./oauth-consent.js";
import { workspaceName } from "./presentation/selectors.js";
import { MAX_PATH_DENY, RUN_SCOPES, isActive, isRunId, parseRun, parseRuns, parseSettingsReview, parseSubagentStatus, removeAndCancelButton, scopeWords, stateInfo, type Run, type SettingsReview, type SubagentConfig, type SubagentStatus } from "./subagent.js";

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

type Patch = Partial<SubagentConfig>;
interface Change {
  /** The change of the settings as they are now; undefined when they already say it. */
  patch(now: SubagentConfig): Patch | undefined;
  /** Whether to go on, on what the gateway says now. `again` after a write was refused because the settings or the runs had changed. */
  ask(r: SettingsReview, again: boolean): Promise<boolean>;
  /** Nothing is left to change. */
  already(): void;
}

/**
 * Makes one change. What the person is asked about is read after they chose, and the gateway writes only while it still holds:
 * the same settings, and the same runs that end. Otherwise nothing was written and the question is asked again on what is there
 * now. Returns the settings the gateway answered with, or undefined when nothing was changed (a refusal was shown).
 */
async function change(d: SubagentFlowDeps, opened: SubagentConfig, c: Change): Promise<SubagentStatus | undefined> {
  let now = opened;
  let again = false;
  try {
    for (;;) {
      const patch = c.patch(now);
      if (!patch) { c.already(); return undefined; }
      const r = parseSettingsReview(await d.gateway("subagent.review", { patch }));
      if (!r) throw unreadable(t("ui.subagent_flow.the_settings"));
      now = r.config;
      // A list is written whole: it is made again from the settings that were just read.
      if (JSON.stringify(c.patch(now)) !== JSON.stringify(patch)) continue;
      if (!(await c.ask(r, again))) return undefined;
      let answer: Record<string, unknown>;
      try {
        answer = await d.gateway("subagent.configure", { patch, expectedRevision: r.revision, expectedRuns: r.endsRuns.map((x) => x.runId) });
      } catch (e) {
        if (!(e instanceof ProtocolError) || e.code !== "Conflict") throw e;
        again = true;
        await d.refresh().catch(() => undefined);
        continue;
      }
      const out = parseSubagentStatus(answer);
      if (!out) throw unreadable(t("ui.subagent_flow.the_settings"));
      await d.refresh().catch(() => undefined);
      return out;
    }
  } catch (e) {
    const detail = e instanceof ProtocolError && e.code === "UnknownMethod" ? t("ui.subagent_flow.restart_the_older_gateway") : reasonOf(e);
    d.ui.warn(t("common.failure_detail", { failure: t("ui.subagent_flow.the_setting_was_not_changed"), detail }));
    await d.refresh().catch(() => undefined);
    return undefined;
  }
}

/** The part of a question that says why it is asked a second time. */
const askedAgain = (again: boolean): string[] => (again ? [t("ui.subagent_flow.changed_while_you_decided"), ""] : []);

const MAX_NAMED_RUNS = 5;
/** Which unfinished runs a change ends, by name while they are few. */
function endsText(runs: SettingsReview["endsRuns"]): string[] {
  if (runs.length === 0) return [];
  return [
    t("ui.subagent_flow.runs_will_be_cancelled", { count: runs.length }),
    ...runs.slice(0, MAX_NAMED_RUNS).map((r) => `• ${runTitle(r)}`),
    ...(runs.length > MAX_NAMED_RUNS ? [`• ${t("ui.subagent_flow.and_more_runs", { more: runs.length - MAX_NAMED_RUNS })}`] : []),
  ];
}

export async function enableSubagent(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  if (await change(d, s.config, {
    patch: (now) => (now.enabled ? undefined : { enabled: true }),
    ask: async () => true,
    already: () => d.ui.info(t("ui.subagent_flow.already_on")),
  })) d.ui.info(t("ui.subagent_flow.is_on"));
}

export async function disableSubagent(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  if (await change(d, s.config, {
    patch: (now) => (now.enabled ? { enabled: false } : undefined),
    ask: (r, again) => d.ui.confirm(t("ui.subagent_flow.turn_off_question"), [...askedAgain(again), t("ui.subagent_flow.no_new_run_can_start"), ...endsText(r.endsRuns)].join("\n"), t("common.turn_off")),
    already: () => d.ui.info(t("ui.subagent_flow.already_off")),
  })) d.ui.info(t("ui.subagent_flow.is_off"));
}

const CEILINGS: readonly string[][] = RUN_SCOPES.map((_, i) => RUN_SCOPES.slice(0, i + 1));
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

const without = (a: readonly string[], b: readonly string[]): string[] => RUN_SCOPES.filter((x) => a.includes(x) && !b.includes(x));
const lower = (xs: readonly string[]): string => scopeWords(xs).toLocaleLowerCase();

/** The question about a new ceiling: what it is, what it becomes, what that allows, and which runs end. */
function askCeiling(d: SubagentFlowDeps, picked: readonly string[], r: SettingsReview, again: boolean): Promise<boolean> {
  const now = r.config.scopeCeiling;
  const added = without(picked, now);
  const removed = without(now, picked);
  const ends = r.endsRuns.length > 0;
  const title = removed.length === 0 ? t("ui.subagent_flow.raise_ceiling_question") : added.length === 0 ? t("ui.subagent_flow.lower_ceiling_question") : t("ui.subagent_flow.change_ceiling_question");
  const button = removed.length === 0 ? t("ui.subagent_flow.add_scopes_button", { scopes: lower(added) })
    : added.length > 0 ? (ends ? t("ui.subagent_flow.change_and_cancel_runs") : t("ui.subagent_flow.change_ceiling_button"))
      : ends ? removeAndCancelButton(removed) : t("ui.subagent_flow.remove_scopes_button", { scopes: lower(removed) });
  return d.ui.confirm(title, [
    ...askedAgain(again),
    t("ui.subagent_flow.applies_in_every_workspace", { workspace: workspaceName(d.state().snapshot) }),
    "",
    t("ui.subagent_flow.ceiling_now", { scopes: scopeWords(now) }),
    ...(added.length > 0 ? [t("ui.subagent_flow.ceiling_added", { scopes: scopeWords(added) })] : []),
    ...(removed.length > 0 ? [t("ui.subagent_flow.ceiling_removed", { scopes: scopeWords(removed) })] : []),
    t("ui.subagent_flow.ceiling_new", { scopes: scopeWords(picked) }),
    "",
    ...(added.length > 0 ? [t("ui.subagent_flow.runs_may_then_ask_to"), ...added.map((x) => `• ${scopeInfo(x).help}`), ""] : []),
    ...(ends ? endsText(r.endsRuns) : [t("ui.subagent_flow.no_unfinished_run_is_cancelled")]),
    "",
    t("ui.subagent_flow.a_maximum_not_a_grant"),
  ].join("\n"), button);
}

/** The ceiling is no longer the one the choice was made on: says what the choice would do to the new one. */
function askMovedCeiling(d: SubagentFlowDeps, picked: readonly string[], seen: readonly string[], now: readonly string[]): Promise<boolean> {
  const added = without(picked, now);
  const removed = without(now, picked);
  return d.ui.confirm(t("ui.subagent_flow.ceiling_changed_title"), [
    t("ui.subagent_flow.changed_elsewhere_choice_not_saved"),
    "",
    t("ui.subagent_flow.when_you_opened_this", { value: scopeWords(seen) }),
    t("ui.subagent_flow.value_now", { value: scopeWords(now) }),
    t("ui.subagent_flow.you_chose", { value: scopeWords(picked) }),
    "",
    ...(added.length > 0 ? [t("ui.subagent_flow.your_choice_would_add", { scopes: scopeWords(added) })] : []),
    ...(removed.length > 0 ? [t("ui.subagent_flow.your_choice_would_remove", { scopes: scopeWords(removed) })] : []),
    t("ui.subagent_flow.review_the_new_limit"),
  ].join("\n"), t("ui.subagent_flow.review_permissions"));
}

/**
 * Sets the most a run may be granted. Asks before anything is added and before runs end; a ceiling that changed since the list was
 * opened is shown first, and then the change is always asked about.
 */
export async function setScopeCeiling(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  let seen = s.config.scopeCeiling;
  const picked = await d.ui.choose<string[]>(t("ui.subagent_flow.scope_ceiling"), t("ui.subagent_flow.the_most_a_run_may_be_granted"), CEILINGS.map((c) => ({ label: scopeWords(c), selected: same(c, seen), description: same(c, seen) ? t("ui.model_api_flow.current") : "", value: c })));
  if (picked === undefined || same(picked, seen)) return;
  const is = (scopes: readonly string[]): void => d.ui.info(t("ui.subagent_flow.scope_ceiling_is_now", { scopes: scopeWords(scopes) }));
  const out = await change(d, s.config, {
    patch: (now) => (same(picked, now.scopeCeiling) ? undefined : { scopeCeiling: picked }),
    ask: async (r, again) => {
      const now = r.config.scopeCeiling;
      const moved = !same(now, seen);
      if (moved && !(await askMovedCeiling(d, picked, seen, now))) return false;
      seen = now;
      if (!moved && !again && without(picked, now).length === 0 && r.endsRuns.length === 0) return true;
      return askCeiling(d, picked, r, again && !moved);
    },
    already: () => is(picked),
  });
  if (out) is(out.config.scopeCeiling);
}

const number = (n: number | undefined): string => (n === undefined ? "" : n.toLocaleString("en-US"));

/** Writes one number; asks first when it is no longer the one the person was shown. */
function changeNumber(d: SubagentFlowDeps, s: SubagentStatus, label: string, next: number, of: (c: SubagentConfig) => number | undefined, patch: Patch): Promise<SubagentStatus | undefined> {
  let seen = of(s.config);
  return change(d, s.config, {
    patch: (now) => (of(now) === next ? undefined : patch),
    ask: async (r) => {
      const now = of(r.config);
      if (now === seen) return true;
      const ok = await d.ui.confirm(t("ui.subagent_flow.value_changed_title", { setting: label }), [
        t("ui.subagent_flow.changed_elsewhere_choice_not_saved"),
        "",
        t("ui.subagent_flow.when_you_opened_this", { value: number(seen) }),
        t("ui.subagent_flow.value_now", { value: number(now) }),
        t("ui.subagent_flow.you_chose", { value: number(next) }),
      ].join("\n"), t("ui.subagent_flow.change_to_button", { value: number(next) }));
      seen = now;
      return ok;
    },
    already: () => undefined,
  });
}

/** Sets one limit of the default budget of a run. */
export async function setBudget(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  const budget = s.config.budget;
  const key = await d.ui.choose<BudgetKey>(t("ui.subagent_flow.budget_of_a_run"), t("ui.subagent_flow.what_a_run_may_use"), BUDGET_KEYS.map((k) => ({ label: BUDGET_LABEL(k), description: number(budget[k]), value: k })));
  if (key === undefined) return;
  const raw = await d.ui.input({ title: BUDGET_LABEL(key), prompt: t("ui.model_api_flow.enter_the_new_ceiling_as_a_whole_number"), ...(budget[key] !== undefined ? { value: String(budget[key]) } : {}), validate: validateWholeNumber(1, s.limits.budget[key] ?? Number.MAX_SAFE_INTEGER) });
  if (raw === undefined) return;
  const next = Number(raw.trim());
  if (await changeNumber(d, s, BUDGET_LABEL(key), next, (c) => c.budget[key], { budget: { [key]: next } })) d.ui.info(t("ui.model_api_flow.budget_changed"));
}

export async function setMaxRunning(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  const max = Math.max(1, s.limits.maxRunning);
  const raw = await d.ui.input({ title: t("ui.subagent_flow.runs_at_once"), prompt: t("ui.subagent_flow.how_many_runs_may_work_at_the_same_time", { max }), value: String(s.config.maxRunning), validate: validateWholeNumber(1, max) });
  if (raw === undefined) return;
  const next = Number(raw.trim());
  await changeNumber(d, s, t("ui.subagent_flow.runs_at_once"), next, (c) => c.maxRunning, { maxRunning: next });
}

export async function addPathDeny(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  const list = s.config.pathDeny;
  if (list.length >= MAX_PATH_DENY) { d.ui.warn(t("ui.model_api_flow.the_list_is_full")); return; }
  const raw = await d.ui.input({ title: t("ui.subagent_flow.deny_a_path"), prompt: t("ui.model_api_flow.a_pattern_relative_to_the_workspace_root"), validate: (v) => validatePathPattern(v) ?? (list.includes(v.trim()) ? t("ui.model_api_flow.that_pattern_is_already_listed") : undefined) });
  if (raw === undefined) return;
  const path = raw.trim();
  await change(d, s.config, {
    patch: (now) => (now.pathDeny.includes(path) ? undefined : { pathDeny: [...now.pathDeny, path] }),
    ask: async (r, again) => r.endsRuns.length === 0
      || d.ui.confirm(t("ui.subagent_flow.deny_the_path_question", { path: shown(path, 120) }), [...askedAgain(again), ...endsText(r.endsRuns)].join("\n"), t("ui.subagent_flow.change_and_cancel_runs")),
    already: () => d.ui.info(t("ui.model_api_flow.that_pattern_is_already_listed")),
  });
}

export async function removePathDeny(d: SubagentFlowDeps): Promise<void> {
  const s = await current(d);
  if (!s) return;
  const list = s.config.pathDeny;
  if (list.length === 0) { d.ui.info(t("ui.subagent_flow.no_path_is_denied")); return; }
  const pattern = await d.ui.choose<string>(t("ui.model_api_flow.remove_a_denied_path"), t("ui.model_api_flow.choose_the_pattern_to_remove"), list.map((p) => ({ label: shown(p, 120), value: p })));
  if (pattern === undefined) return;
  await change(d, s.config, {
    patch: (now) => (now.pathDeny.includes(pattern) ? { pathDeny: now.pathDeny.filter((p) => p !== pattern) } : undefined),
    ask: (_r, again) => d.ui.confirm(t("ui.model_api_flow.stop_denying_the_path", { path: shown(pattern, 120) }), [...askedAgain(again), t("ui.subagent_flow.runs_may_reach_it_again")].join("\n"), t("ui.model_api_flow.remove_the_path")),
    already: () => d.ui.info(t("ui.subagent_flow.the_path_is_no_longer_denied")),
  });
}
