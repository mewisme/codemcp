// The editor side of the agent backends commands (rules in backends-flow.ts): the same dialogs as the managed-agents commands
// (the Control Center page's own when the page asked, the editor's otherwise), a hidden input for secrets, and one command per
// button of the Agent backends page. A command takes at most one target, checked here against its shape and by the flow against live facts.
import * as vscode from "vscode";
import { ACCOUNT_LABEL, ENDPOINT_ID, isBackendId } from "./backends.js";
import {
  addAccount, addModel, addPathDeny, checkBackend, disableBackend, discoverModels, editEndpoint, enableBackend, moveBackend, removeAccount, removeAccountKey, removePathDeny, setAccountKey,
  setBackendConcurrency, setConnectorName, setEffortCeiling, setModelCeiling, setBudget, setDefaultEffort, setFanout, setMaxAgents, setScopeCeiling, testEndpoint, toggleClaimGuard, toggleSpillover, type BackendsFlowDeps, type BackendsFlowUi,
} from "./backends-flow.js";
import { t } from "../i18n.js";
import { decodeEndpointMessage } from "./endpoint-messages.js";
import { addProfile, createProfile, removeProfile, removeTemplate, retryCleanup, saveTemplate } from "./profile-flow.js";
import { askInput } from "./flow-vscode.js";
import { vscodeManagedFlowUi } from "./managed-vscode.js";

export function vscodeBackendsFlowUi(): BackendsFlowUi {
  const base = vscodeManagedFlowUi();
  return { choose: base.choose, confirm: base.confirm, info: base.info, warn: base.warn, progress: base.progress, input: (o) => askInput(o) };
}

const word = (arg: unknown): string | undefined => (typeof arg === "string" ? arg : undefined);
const backendArg = (arg: unknown): string | undefined => { const v = word(arg); return v !== undefined && isBackendId(v) ? v : undefined; };
const endpointArg = (arg: unknown): string | undefined => { const v = word(arg); return v !== undefined && ENDPOINT_ID.test(v) ? v : undefined; };
const accountArg = (arg: unknown): string | undefined => { const v = word(arg); const i = v === undefined ? -1 : v.indexOf(":"); return v !== undefined && i > 0 && ENDPOINT_ID.test(v.slice(0, i)) && ACCOUNT_LABEL.test(v.slice(i + 1)) ? v : undefined; };
/** Registers every `codemcp.backends.*` command. `guard` reports a failure of a command as an error notification. */
export function registerBackendsCommands(d: BackendsFlowDeps, guard: (what: string, fn: () => Promise<void>) => () => Promise<void> ): vscode.Disposable[] {
  const reg = (id: string, what: string, run: (arg: unknown) => Promise<void>): vscode.Disposable => vscode.commands.registerCommand(`codemcp.backends.${id}`, (arg?: unknown) => guard(what, () => run(arg))());
  return [
    reg("enable", t("ui.backends_vscode.turn_the_backend_on"), (a) => enableBackend(d, backendArg(a))),
    reg("disable", t("ui.backends_vscode.turn_the_backend_off"), (a) => disableBackend(d, backendArg(a))),
    reg("check", t("ui.backends_vscode.check_the_backend"), (a) => checkBackend(d, backendArg(a))),
    reg("moveUp", t("ui.backends_vscode.move_the_backend"), (a) => moveBackend(d, backendArg(a), "up")),
    reg("moveDown", t("ui.backends_vscode.move_the_backend"), (a) => moveBackend(d, backendArg(a), "down")),
    reg("setScopeCeiling", t("ui.backends_vscode.set_the_scope_limit"), (a) => setScopeCeiling(d, backendArg(a))),
    reg("setBudget", t("ui.backends_vscode.set_the_budget"), (a) => setBudget(d, backendArg(a))),
    reg("setConnector", t("ui.backends_vscode.set_the_connector_name"), (a) => setConnectorName(d, backendArg(a))),
    reg("setConcurrency", t("ui.backends_vscode.set_how_many_agents_the_backend_runs_at_once"), (a) => setBackendConcurrency(d, backendArg(a))),
    reg("setModelCeiling", t("ui.backends_vscode.set_the_model_ceiling"), (a) => setModelCeiling(d, backendArg(a))),
    reg("setEffortCeiling", t("ui.backends_vscode.set_the_effort_ceiling"), (a) => setEffortCeiling(d, backendArg(a))),
    reg("setMaxAgents", t("ui.backends_vscode.set_how_many_agents_run_at_once"), () => setMaxAgents(d)),
    reg("setFanout", t("ui.backends_vscode.set_the_helper_agents_mode"), () => setFanout(d)),
    reg("toggleSpillover", t("ui.backends_vscode.change_the_spillover_setting"), () => toggleSpillover(d)),
    reg("toggleClaimGuard", t("ui.backends_vscode.change_the_claim_guard"), () => toggleClaimGuard(d)),
    reg("addPathDeny", t("ui.backends_vscode.deny_a_path_to_agents"), () => addPathDeny(d)),
    reg("removePathDeny", t("ui.backends_vscode.stop_denying_a_path"), () => removePathDeny(d)),
    reg("endpoint.add", t("ui.backends_vscode.add_the_model_endpoint"), async () => { await addProfile(d); }),
    // The forms of the Model endpoints page. The message is decoded again here: a command can be run by anything.
    vscode.commands.registerCommand("codemcp.backends.endpoint.submit", async (raw: unknown) => {
      const m = typeof raw === "object" && raw !== null ? decodeEndpointMessage(raw) : undefined;
      if (!m) return undefined;
      let done: string | undefined;
      await guard(t("ui.backends_vscode.add_the_model_endpoint"), async () => {
        done = m.type === "endpoint.create" ? await createProfile(d, m) : (await saveTemplate(d, m))?.id;
      })();
      return done;
    }),
    reg("template.remove", t("ui.backends_vscode.remove_the_saved_provider"), async (a) => { await removeTemplate(d, endpointArg(a)); }),
    reg("cleanup.retry", t("ui.backends_vscode.delete_leftover_secrets"), () => retryCleanup(d)),
    reg("endpoint.edit", t("ui.backends_vscode.edit_the_model_endpoint"), (a) => editEndpoint(d, endpointArg(a))),
    reg("endpoint.test", t("ui.backends_vscode.test_the_model_endpoint"), (a) => testEndpoint(d, endpointArg(a))),
    reg("endpoint.discover", t("ui.backends_vscode.find_the_models_of_the_endpoint"), (a) => discoverModels(d, endpointArg(a))),
    reg("endpoint.addModel", t("ui.backends_vscode.add_the_model"), (a) => addModel(d, endpointArg(a))),
    reg("endpoint.addAccount", t("ui.backends_vscode.add_the_account"), (a) => addAccount(d, endpointArg(a))),
    reg("endpoint.remove", t("ui.backends_vscode.remove_the_model_endpoint"), async (a) => { await removeProfile(d, endpointArg(a)); }),
    reg("account.setKey", t("ui.backends_vscode.set_the_api_key"), (a) => setAccountKey(d, accountArg(a))),
    reg("account.removeKey", t("ui.backends_vscode.remove_the_api_key"), (a) => removeAccountKey(d, accountArg(a))),
    reg("account.remove", t("ui.backends_vscode.remove_the_account"), (a) => removeAccount(d, accountArg(a))),
    reg("routing.setEffort", t("ui.backends_vscode.set_the_default_effort"), () => setDefaultEffort(d)),
  ];
}
