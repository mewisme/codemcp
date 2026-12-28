// The editor side of work plans: the `codemcp-plan:` files, the review page and every `codemcp.plans.*` command (rules in
// plans-flow.ts, plans-review.ts and plan-documents.ts). The Control Center buttons reach these commands through the action
// allowlist; each asks its own confirmation. Approving a plan exists only on the review page.
import * as vscode from "vscode";
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { askInput, confirmPick, pickItem } from "./flow-vscode.js";
import { decisionHtml } from "./decision-page.js";
import { openThemedPage } from "./approval-vscode.js";
import { PLAN_LATEST_SCHEME, PlanFileSystem, PlanLatestContent, planUri } from "./plan-fs.js";
import { PLAN_SCHEME, PlanConflict, PlanDocuments, planIdOfPath } from "./plan-documents.js";
import { archivePlan, choosePlan, commentPlan, copyImplementPrompt, deletePlan, endSession, lockDecision, rejectPlan, resolveComment, type PlansFlowDeps, type PlansFlowUi } from "./plans-flow.js";
import { PlanReviews, reviewView, type ReviewUi } from "./plans-review.js";
import type { PlanSummary } from "./plans.js";
import { t } from "../i18n.js";

export const PLAN_REVIEW_TYPE = "codemcp.planReview";

export interface PlansDeps {
  extensionUri: vscode.Uri;
  /** The workspace host (`plans.call` runs the plan store as the signed-in user). */
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  identity(): string | undefined;
  /** A label of this window's workspace for the review page. */
  workspaceLabel(): string;
  /** Fetches again what the Plans page shows. */
  refresh(): Promise<void>;
  log(line: string): void;
}

const say = (level: "info" | "warn", text: string): void => {
  void (level === "warn" ? vscode.window.showWarningMessage(t("common.codemcp_codemcp", { codemcp: text })) : vscode.window.showInformationMessage(t("common.codemcp_codemcp", { codemcp: text })));
};

function vscodeReviewUi(extensionUri: vscode.Uri): ReviewUi {
  return {
    open(model, onMessage, signal) {
      const title = t("ui.plans_vscode.review_plan", { title: model.title.length > 50 ? `${model.title.slice(0, 49)}.` : model.title });
      const page = openThemedPage(extensionUri, PLAN_REVIEW_TYPE, title, (ctx) => decisionHtml(ctx, reviewView(model)), onMessage, signal);
      return { panel: page.token, closed: page.closed, reveal: () => { page.panel.reveal(undefined, false); } };
    },
    say,
  };
}

const vscodeFlowUi = (): PlansFlowUi => ({
  confirm: (message, detail, button) => confirmPick(message, detail, button),
  input: (o) => askInput({ ...o, multiline: true }),
  pickPlan: async (plans: PlanSummary[], placeholder) => (await pickItem(plans.map((p) => ({ label: p.title, description: `${p.project !== undefined ? `${p.project} · ` : ""}${p.status} · ${p.planId}`, planId: p.planId })), { placeHolder: placeholder }))?.planId,
  copy: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
  info: (m) => { say("info", m); },
  warn: (m) => { say("warn", m); },
});

/** A string a button or the Command Palette passed (an id, never anything else). */
const word = (arg: unknown): string | undefined => (typeof arg === "string" ? arg : undefined);

/** Registers the plan files, their conflict handling, the review page and the commands (the Control Center's buttons reach the commands by id). */
export function registerPlans(context: vscode.ExtensionContext, d: PlansDeps): void {
  const call = (method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const identity = d.identity();
    if (identity === undefined) return Promise.reject(new Error(t("ui.plans_vscode.no_workspace_is_active_in_this_window")));
    return d.host("plans.call", { identity, method, args });
  };
  const docs = new PlanDocuments(call);
  const flow: PlansFlowDeps = { host: d.host, gateway: d.gateway, identity: d.identity, refresh: d.refresh, ui: vscodeFlowUi() };
  const reviews = new PlanReviews({ host: d.host, gateway: d.gateway, identity: d.identity, workspaceLabel: d.workspaceLabel, ui: vscodeReviewUi(d.extensionUri), refresh: d.refresh, log: d.log });

  const guard = (what: string, fn: () => Promise<void>) => async (): Promise<void> => {
    try { await fn(); } catch (e) { void vscode.window.showErrorMessage(t("common.codemcp_could_not", { what, detail: sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed")) })); }
  };
  const cmd = (id: string, what: string, run: (arg: unknown) => Promise<void>): vscode.Disposable => vscode.commands.registerCommand(`codemcp.plans.${id}`, (arg?: unknown) => guard(what, () => run(arg))());

  /** A failed save: offer to compare with the latest revision or to reload it. The buffer was not touched. */
  const conflict = (e: PlanConflict): void => {
    const why = e.loadedRevision === undefined ? t("ui.plan_fs.your_edits_are_based_on_an_unknown_revision") : t("ui.plans_vscode.the_plan_changed_since_you_opened_it_your_edits_are_kept");
    void vscode.window.showErrorMessage(why, t("ui.plans_vscode.compare_or_reload")).then((pick) => {
      if (pick !== undefined) void vscode.commands.executeCommand("codemcp.plans.resolveConflict", e.planId);
    });
  };
  const fs = new PlanFileSystem(docs, conflict);

  const edit = async (arg: unknown): Promise<void> => {
    const planId = await choosePlan(flow, word(arg), (p) => !p.archived, t("ui.plans_vscode.edit_which_plan"));
    if (planId === undefined) return;
    await vscode.window.showTextDocument(planUri(planId), { preview: false });
  };

  /** The person's explicit choice after a comparison: their text becomes the next revision after the one they compared it with. */
  const saveOnTop = async (planId: string): Promise<void> => {
    const revision = docs.comparedRevision(planId);
    if (revision === undefined) return;
    if (!(await confirmPick(t("ui.plans_vscode.save_your_text_over_revision", { revision }), t("ui.plans_vscode.your_text_replaces_the_latest_revision_which_stays_in_the_history"), t("ui.plans_vscode.save_my_text")))) return;
    const uri = planUri(planId);
    const doc = await vscode.workspace.openTextDocument(uri);
    const text = doc.getText();
    try {
      await docs.writeOnCompared(planId, text);
    } catch (e) {
      if (!(e instanceof PlanConflict)) throw e;
      conflict(e);
      return;
    }
    // The store has the text now: the editor takes it back as saved, unless something more was typed meanwhile.
    if (doc.getText() === text) {
      await vscode.window.showTextDocument(uri, { preview: false });
      await vscode.commands.executeCommand("workbench.action.files.revert", uri);
    }
    await d.refresh().catch(() => undefined);
  };

  const resolveConflict = async (arg: unknown): Promise<void> => {
    const planId = word(arg) ?? planIdOfPath(vscode.window.activeTextEditor?.document.uri.path ?? "");
    const uri = planId === undefined ? undefined : planUri(planId);
    if (planId === undefined || uri === undefined) return;
    const compare = t("ui.plans_vscode.compare_with_the_latest_revision");
    const reload = t("ui.plans_vscode.reload_the_latest_revision_and_discard_my_edits");
    const compared = docs.comparedRevision(planId);
    // Saving on top is offered only for a revision the person has seen beside their text.
    const save = compared === undefined ? [] : [{ label: t("ui.plans_vscode.save_my_text_on_top_of_revision", { revision: compared }), id: "save" }];
    const choice = await vscode.window.showQuickPick([{ label: compare, id: "compare" }, ...save, { label: reload, id: "reload" }], { title: t("ui.plans_vscode.the_plan_changed_since_you_opened_it"), placeHolder: t("ui.plans_vscode.your_edits_stay_in_the_editor_until_you_choose_reload") });
    if (choice === undefined) return;
    if (choice.id === "compare") {
      const latest = await docs.latest(planId);
      const left = vscode.Uri.from({ scheme: PLAN_LATEST_SCHEME, path: uri.path, query: String(Date.now()) });
      await vscode.commands.executeCommand("vscode.diff", left, uri, t("ui.plans_vscode.latest_revision_vs_your_edit", { revision: latest.revision, id: planId }));
      const button = t("ui.plans_vscode.save_my_text_on_top_of_revision", { revision: latest.revision });
      if ((await vscode.window.showInformationMessage(t("ui.plans_vscode.compare_then_save_your_text_or_reload"), button)) === button) await saveOnTop(planId);
      return;
    }
    if (choice.id === "save") { await saveOnTop(planId); return; }
    if (await confirmPick(t("ui.plans_vscode.discard_your_edits_and_reload"), t("ui.plans_vscode.the_editor_shows_the_latest_revision_again_what_you_typed_is_lost"), t("ui.plans_vscode.reload_the_latest_revision"))) {
      await vscode.window.showTextDocument(uri, { preview: false });
      await vscode.commands.executeCommand("workbench.action.files.revert", uri);
    }
  };

  context.subscriptions.push(
    fs,
    { dispose: () => { reviews.dispose(); } },
    vscode.workspace.registerFileSystemProvider(PLAN_SCHEME, fs, { isCaseSensitive: true }),
    vscode.workspace.registerTextDocumentContentProvider(PLAN_LATEST_SCHEME, new PlanLatestContent(docs)),
    vscode.workspace.onDidCloseTextDocument((doc) => { if (doc.uri.scheme === PLAN_SCHEME) { const id = planIdOfPath(doc.uri.path); if (id !== undefined) docs.forget(id); } }),
    cmd("edit", t("ui.plans_vscode.edit_the_plan"), edit),
    cmd("resolveConflict", t("ui.plans_vscode.resolve_the_plan_conflict"), resolveConflict),
    cmd("review", t("ui.plans_vscode.review_the_plan"), async (arg) => {
      const planId = await choosePlan(flow, word(arg), (p) => p.status === "in_review", t("ui.plans_vscode.review_which_plan"));
      if (planId !== undefined) await reviews.review(planId);
    }),
    cmd("lockDecision", t("ui.plans_vscode.lock_the_decision"), (arg) => lockDecision(flow, word(arg))),
    cmd("comment", t("ui.plans_vscode.comment_on_the_plan"), (arg) => commentPlan(flow, word(arg))),
    cmd("resolveComment", t("ui.plans_vscode.resolve_the_comment"), (arg) => resolveComment(flow, word(arg))),
    cmd("reject", t("ui.plans_vscode.send_the_plan_back"), (arg) => rejectPlan(flow, word(arg))),
    cmd("archive", t("ui.plans_vscode.archive_the_plan"), (arg) => archivePlan(flow, word(arg), false)),
    cmd("restore", t("ui.plans_vscode.restore_the_plan"), (arg) => archivePlan(flow, word(arg), true)),
    cmd("delete", t("ui.plans_vscode.delete_the_plan"), (arg) => deletePlan(flow, word(arg))),
    cmd("copyImplementPrompt", t("ui.plans_vscode.copy_the_implement_prompt"), (arg) => copyImplementPrompt(flow, word(arg))),
    cmd("session.end", t("ui.plans_vscode.end_plan_mode"), (arg) => endSession(flow, word(arg))),
  );
}
