// What the Plans buttons of the Control Center (and the Command Palette) do, free of `vscode` so the rules are testable. Every
// action here is the signed-in user's: the workspace host's `plans.call` runs the plan store as `user`, which is the only way
// to lock a decision, send a plan back or delete one. Approving is NOT here: it exists only on the review page
// (plans-review.ts), which shows the full plan first. Every id a button names is checked against what the store answers now.
import { workspaceIdentityHash } from "../workspace/plans.js";
import { t } from "../i18n.js";
import { COMMENT_ID, ITEM_ID, SESSION_HANDLE, isConflict, isPlanId, parsePlanList, parsePlanRead, parseSessions, type PlanSession, type PlanSummary } from "./plans.js";

export interface PlansFlowUi {
  /** A yes/no question: `true` only when the person chose `button`. */
  confirm(message: string, detail: string, button: string): Promise<boolean>;
  /** A question for text: the typed value, or `undefined` when cancelled. */
  /** A comment of several lines; `submit` labels the sending button. */
  input(o: { title: string; prompt: string; submit: string }): Promise<string | undefined>;
  /** Chooses one plan (a Command Palette run that named none). */
  pickPlan(plans: PlanSummary[], placeholder: string): Promise<string | undefined>;
  copy(text: string): Promise<void>;
  info(message: string): void;
  warn(message: string): void;
}

export interface PlansFlowDeps {
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  identity(): string | undefined;
  /** Fetches again what the Plans page shows. */
  refresh(): Promise<void>;
  ui: PlansFlowUi;
}

function bound(d: PlansFlowDeps): { identity: string; call: (method: string, args: Record<string, unknown>) => Promise<Record<string, unknown>> } {
  const identity = d.identity();
  if (identity === undefined) throw new Error(t("ui.plans_flow.no_workspace_is_active_in_this_window"));
  return { identity, call: (method, args) => d.host("plans.call", { identity, method, args }) };
}

/** The plan a command is about: the argument, or (from the Command Palette) the one the person picks among those that fit. */
export async function choosePlan(d: PlansFlowDeps, arg: string | undefined, fits: (p: PlanSummary) => boolean, placeholder: string): Promise<string | undefined> {
  if (arg !== undefined) return isPlanId(arg) ? arg : undefined;
  const { call } = bound(d);
  const plans = (parsePlanList(await call("list", { includeArchived: true, limit: 200 })) ?? []).filter(fits);
  if (plans.length === 0) { d.ui.info(t("ui.plans_flow.no_plan_fits_that")); return undefined; }
  return d.ui.pickPlan(plans, placeholder);
}

/** Runs one store call and answers a refusal for a changed plan in words instead of an error. */
async function change(d: PlansFlowDeps, run: () => Promise<unknown>, done: string): Promise<void> {
  try {
    await run();
    d.ui.info(done);
  } catch (e) {
    if (!isConflict(e)) throw e;
    d.ui.warn(t("ui.plans_flow.the_plan_changed_meanwhile_nothing_was_changed_look_again"));
  }
  await d.refresh().catch(() => undefined);
}

export async function lockDecision(d: PlansFlowDeps, target: string | undefined): Promise<void> {
  const [planId, decisionId] = (target ?? "").split(":");
  if (!isPlanId(planId) || decisionId === undefined || !ITEM_ID.test(decisionId)) throw new Error(t("ui.plans_flow.choose_a_decision_on_the_plans_page"));
  const { call } = bound(d);
  const read = parsePlanRead(await call("read", { planId }));
  const decision = read?.ledger.lockedDecisions.find((x) => x.id === decisionId);
  if (!read || !decision) throw new Error(t("ui.plans_flow.that_decision_is_no_longer_in_the_plan"));
  if (decision.source === "user") { d.ui.info(t("ui.plans_flow.you_already_locked_that_decision")); return; }
  const ok = await d.ui.confirm(t("ui.plans_flow.lock_this_decision", { id: decision.id }), t("ui.plans_flow.locking_marks_it_as_yours", { decision: decision.decision, why: decision.why }), t("ui.plans_flow.lock_decision"));
  if (!ok) return;
  await change(d, () => call("lock_decision", { planId, expectedLedgerVersion: read.ledgerVersion, decisionId }), t("ui.plans_flow.decision_locked", { id: decision.id }));
}

export async function commentPlan(d: PlansFlowDeps, arg: string | undefined): Promise<void> {
  const planId = await choosePlan(d, arg, (p) => !p.archived, t("ui.plans_flow.comment_on_which_plan"));
  if (planId === undefined) return;
  const { call } = bound(d);
  const text = await d.ui.input({ title: t("ui.plans_flow.comment_on_the_plan"), prompt: t("ui.plans_flow.the_agent_reads_your_comment_with_the_plan"), submit: t("presentation.plans_page.add_comment") });
  if (text === undefined || text.trim() === "") return;
  await change(d, () => call("comment", { planId, text: text.trim().slice(0, 4000) }), t("ui.plans_flow.comment_added"));
}

export async function resolveComment(d: PlansFlowDeps, target: string | undefined): Promise<void> {
  const [planId, commentId] = (target ?? "").split(":");
  if (!isPlanId(planId) || commentId === undefined || !COMMENT_ID.test(commentId)) throw new Error(t("ui.plans_flow.choose_a_comment_on_the_plans_page"));
  const { call } = bound(d);
  await change(d, () => call("resolve_comment", { planId, commentId }), t("ui.plans_flow.comment_resolved"));
}

export async function rejectPlan(d: PlansFlowDeps, arg: string | undefined): Promise<void> {
  const planId = await choosePlan(d, arg, (p) => p.status === "in_review", t("ui.plans_flow.send_back_which_plan"));
  if (planId === undefined) return;
  const { call } = bound(d);
  const comment = await d.ui.input({ title: t("ui.plans_flow.send_the_plan_back_to_draft"), prompt: t("ui.plans_flow.tell_the_agent_what_to_change_optional_press_escape_to_cancel"), submit: t("presentation.plans_page.reject") });
  if (comment === undefined) return;
  await change(d, () => call("reject", { planId, ...(comment.trim() !== "" ? { comment: comment.trim().slice(0, 4000) } : {}) }), t("ui.plans_flow.sent_back_to_draft"));
}

export async function archivePlan(d: PlansFlowDeps, arg: string | undefined, restore: boolean): Promise<void> {
  const planId = await choosePlan(d, arg, (p) => p.archived === restore, restore ? t("ui.plans_flow.restore_which_plan") : t("ui.plans_flow.archive_which_plan"));
  if (planId === undefined) return;
  const { call } = bound(d);
  await change(d, () => call(restore ? "restore" : "archive", { planId }), restore ? t("ui.plans_flow.plan_restored") : t("ui.plans_flow.plan_archived"));
}

export async function deletePlan(d: PlansFlowDeps, arg: string | undefined): Promise<void> {
  const planId = await choosePlan(d, arg, () => true, t("ui.plans_flow.delete_which_plan"));
  if (planId === undefined) return;
  const { call } = bound(d);
  const read = parsePlanRead(await call("read", { planId }));
  if (!read) throw new Error(t("ui.plans_flow.that_plan_no_longer_exists"));
  const ok = await d.ui.confirm(t("ui.plans_flow.delete_the_plan", { title: read.plan.title }), t("ui.plans_flow.every_revision_comment_and_progress_record_goes_with_it_this_cannot_be_undone"), t("ui.plans_flow.delete_plan"));
  if (!ok) return;
  await change(d, () => call("purge", { planId }), t("ui.plans_flow.plan_deleted"));
}

/** Copies the hand-off prompt of the approved revision: its pinned URI, both hashes, this workspace's label and the steps. */
export async function copyImplementPrompt(d: PlansFlowDeps, arg: string | undefined): Promise<void> {
  const planId = await choosePlan(d, arg, (p) => p.approved !== null, t("ui.plans_flow.copy_the_prompt_of_which_plan"));
  if (planId === undefined) return;
  const { identity, call } = bound(d);
  const read = parsePlanRead(await call("read", { planId }));
  if (!read) throw new Error(t("ui.plans_flow.that_plan_no_longer_exists"));
  if (!read.plan.approved) { d.ui.info(t("ui.plans_flow.approve_the_plan_first_the_prompt_names_the_approved_revision")); return; }
  const r = await call("implement_prompt", { planId, identity: workspaceIdentityHash(identity) });
  if (typeof r["prompt"] !== "string") throw new Error(t("ui.plans_flow.the_plan_store_sent_no_prompt"));
  await d.ui.copy(r["prompt"]);
  d.ui.info(t("ui.plans_flow.implement_prompt_copied", { revision: read.plan.approved.revision }));
}

// ------------------------------------------------------------------------------------------------ plan mode sessions

async function liveSession(d: PlansFlowDeps, handle: string | undefined): Promise<PlanSession> {
  if (handle === undefined || !SESSION_HANDLE.test(handle)) throw new Error(t("ui.plans_flow.choose_a_session_on_the_plans_page"));
  const sessions = parseSessions(await d.gateway("plansession.list", {})) ?? [];
  const s = sessions.find((x) => x.handle === handle);
  if (!s) throw new Error(t("ui.plans_flow.that_session_is_no_longer_in_plan_mode"));
  return s;
}

/** Ends Plan Mode for one session. The agent is not stopped and nothing it already started is cancelled; its calls just stop being restricted. */
export async function endSession(d: PlansFlowDeps, handle: string | undefined): Promise<void> {
  const s = await liveSession(d, handle);
  const ok = await d.ui.confirm(t("ui.plans_flow.end_plan_mode_for_this_session"), t("ui.plans_flow.its_next_calls_use_the_workspace_s_normal_permissions_nothing_is_stopped", { principal: s.principal, transport: s.transport }), t("ui.plans_flow.end_plan_mode"));
  if (!ok) return;
  await d.gateway("plansession.end", { handle: s.handle });
  d.ui.info(t("ui.plans_flow.plan_mode_ended"));
  await d.refresh().catch(() => undefined);
}

/** Lets the owner declare one waiting session the main agent, so it can write plans. */
export async function enrollSession(d: PlansFlowDeps, handle: string | undefined): Promise<void> {
  const s = await liveSession(d, handle);
  if (s.state !== "awaiting-enrollment") { d.ui.info(t("ui.plans_flow.that_session_does_not_need_enrolling")); return; }
  const ok = await d.ui.confirm(t("ui.plans_flow.enroll_this_session_as_the_main_agent"), t("ui.plans_flow.only_do_this_if_you_know_the_client_is_the_chat_you_are_talking_to", { principal: s.principal, transport: s.transport }), t("ui.plans_flow.enroll_session"));
  if (!ok) return;
  const r = await d.gateway("plansession.enroll", { handle: s.handle });
  if (r["done"] === true) d.ui.info(t("ui.plans_flow.session_enrolled"));
  else d.ui.warn(t("ui.plans_flow.the_session_could_not_be_enrolled_it_may_have_ended_or_changed"));
  await d.refresh().catch(() => undefined);
}
