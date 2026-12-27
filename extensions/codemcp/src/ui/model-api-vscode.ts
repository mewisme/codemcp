// The editor side of the model endpoint commands (rules in model-api-flow.ts): the Control Center page's own dialogs when the page
// asked, the editor's otherwise, a hidden input for secrets, and one command per button of the Models & Providers section. A
// command takes at most one target, checked here against its shape and by the flow against live facts.
import * as vscode from "vscode";
import { WORKLOADS, WORKLOAD_LABEL, ACCOUNT_LABEL, ENDPOINT_ID } from "./model-api.js";
import {
  addAccount, addModel, editModel, removeModel, discoverModels, manageHeaders, pickEndpoint, setAccountLimit, removeAccount, removeAccountKey, setAccountKey,
  setDefaultEffort, testEndpoint, type ModelApiFlowDeps, type ModelApiFlowUi,
} from "./model-api-flow.js";
import { t } from "../i18n.js";
import { removeProfile, removeTemplate, retryCleanup } from "./profile-flow.js";
import { askFields, askInput } from "./flow-vscode.js";
import { vscodeOAuthFlowUi } from "./oauth-vscode.js";

export function vscodeModelApiFlowUi(): ModelApiFlowUi {
  const base = vscodeOAuthFlowUi();
  return {
    choose: base.choose, confirm: base.confirm, info: base.info, warn: base.warn, input: (o) => askInput(o), fields: (o) => askFields(o),
    progress: (title, work) => Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, () => work())),
  };
}

const word = (arg: unknown): string | undefined => (typeof arg === "string" ? arg : undefined);
const endpointArg = (arg: unknown): string | undefined => { const v = word(arg); return v !== undefined && ENDPOINT_ID.test(v) ? v : undefined; };
const modelArg = (arg: unknown): string | undefined => { const v = word(arg); const i = v === undefined ? -1 : v.indexOf(":"); return v !== undefined && i > 0 && ENDPOINT_ID.test(v.slice(0, i)) && v.length <= 300 ? v : undefined; };
const accountArg = (arg: unknown): string | undefined => { const v = word(arg); const i = v === undefined ? -1 : v.indexOf(":"); return v !== undefined && i > 0 && ENDPOINT_ID.test(v.slice(0, i)) && ACCOUNT_LABEL.test(v.slice(i + 1)) ? v : undefined; };
/** Registers every `codemcp.models.*` command. `guard` reports a failure of a command as an error notification. */
export function registerModelApiCommands(d: ModelApiFlowDeps, guard: (what: string, fn: () => Promise<void>) => () => Promise<void> ): vscode.Disposable[] {
  const reg = (id: string, what: string, run: (arg: unknown) => Promise<void>): vscode.Disposable => vscode.commands.registerCommand(`codemcp.models.${id}`, (arg?: unknown) => guard(what, () => run(arg))());
  return [
    reg("endpoint.add", t("ui.model_api_vscode.add_the_model_endpoint"), () => d.openEditor("profile", {})),
    // The argument is the saved provider the new profile starts from.
    reg("endpoint.addFrom", t("ui.model_api_vscode.add_the_model_endpoint"), async (a) => { const from = endpointArg(a); if (from !== undefined) await d.openEditor("profile", { scope: from }); }),
    reg("template.add", t("ui.model_api_vscode.add_a_gateway"), () => d.openEditor("gateway", {})),
    reg("template.edit", t("ui.model_api_vscode.edit_the_gateway"), async (a) => { const id = endpointArg(a); if (id !== undefined) await d.openEditor("gateway", { id }); }),
    reg("template.remove", t("ui.model_api_vscode.remove_the_saved_provider"), async (a) => { await removeTemplate(d, endpointArg(a)); }),
    reg("cleanup.retry", t("ui.model_api_vscode.delete_leftover_secrets"), () => retryCleanup(d)),
    reg("endpoint.edit", t("ui.model_api_vscode.edit_the_model_endpoint"), async (a) => {
      const e = await pickEndpoint(d, endpointArg(a), t("ui.model_api_flow.edit_an_endpoint"));
      if (e) await d.openEditor("profile", { id: e.id });
    }),
    reg("endpoint.headers", t("ui.model_api_vscode.change_the_extra_headers"), (a) => manageHeaders(d, endpointArg(a))),
    reg("account.setLimit", t("ui.model_api_vscode.change_the_account_limit"), (a) => setAccountLimit(d, accountArg(a))),
    reg("endpoint.test", t("ui.model_api_vscode.test_the_model_endpoint"), (a) => testEndpoint(d, endpointArg(a))),
    reg("endpoint.discover", t("ui.model_api_vscode.find_the_models_of_the_endpoint"), (a) => discoverModels(d, endpointArg(a))),
    reg("endpoint.addModel", t("ui.model_api_vscode.add_the_model"), (a) => addModel(d, endpointArg(a))),
    reg("model.edit", t("ui.model_api_vscode.edit_the_model"), (a) => editModel(d, modelArg(a))),
    reg("model.remove", t("ui.model_api_vscode.remove_the_model"), (a) => removeModel(d, modelArg(a))),
    reg("endpoint.addAccount", t("ui.model_api_vscode.add_the_account"), (a) => addAccount(d, endpointArg(a))),
    reg("endpoint.remove", t("ui.model_api_vscode.remove_the_model_endpoint"), async (a) => { await removeProfile(d, endpointArg(a)); }),
    reg("account.setKey", t("ui.model_api_vscode.set_the_api_key"), (a) => setAccountKey(d, accountArg(a))),
    reg("account.removeKey", t("ui.model_api_vscode.remove_the_api_key"), (a) => removeAccountKey(d, accountArg(a))),
    reg("account.remove", t("ui.model_api_vscode.remove_the_account"), (a) => removeAccount(d, accountArg(a))),
    reg("routing.setWorkload", t("ui.model_api_vscode.set_the_models_of_a_kind_of_work"), async () => {
      const work = await d.ui.choose(t("ui.model_api_vscode.set_the_models_of_a_kind_of_work"), "", WORKLOADS.map((w) => ({ label: WORKLOAD_LABEL(w), value: w })));
      if (work !== undefined) await d.openEditor("routing", { id: work, scope: work });
    }),
    reg("routing.setEffort", t("ui.model_api_vscode.set_the_default_effort"), () => setDefaultEffort(d)),
  ];
}
