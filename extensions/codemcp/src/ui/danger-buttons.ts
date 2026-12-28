// Which confirming buttons end, remove or cut off something: the page shows their dialog with a danger icon and a danger button
// (a confirmation of a destructive action should look different from an ordinary one). A button is matched by comparing its text with
// `t(...)` of the same key; the list is built per call because the language can change.
import { t } from "../i18n.js";
import { removeAndCancelButtons } from "./subagent.js";

const dangerous = (): Set<string> => new Set([
  t("common.restart_gateway"),
  t("common.remove_token"),
  t("common.turn_off"),
  t("ui.activate.delete_key"),
  t("ui.activate.delete_token"),
  t("presentation.activity_page.clear_history"),
  t("presentation.telegram_page.remove_webhook"),
  t("ui.model_api_flow.remove_account"),
  t("ui.model_api_flow.remove_endpoint"),
  t("ui.model_api_flow.remove_header"),
  t("ui.model_api_flow.remove_key"),
  t("ui.model_api_flow.remove_model"),
  t("ui.model_api_flow.remove_the_path"),
  t("ui.profile_flow.change_address_and_remove_keys"),
  t("ui.profile_flow.remove_provider"),
  t("ui.browser_hub_flow.close_and_apply"),
  t("ui.browser_hub_flow.close_and_restart"),
  t("ui.browser_hub_flow.close_session"),
  t("ui.browser_hub_flow.close_tab"),
  t("ui.browser_hub_flow.delete_profile"),
  t("ui.browser_hub_flow.take_access_away"),
  t("ui.subagent_flow.cancel_run"),
  t("ui.subagent_flow.change_and_cancel_runs"),
  ...removeAndCancelButtons(),
  t("ui.oauth_flow.change_url"),
  t("ui.oauth_flow.delete_client"),
  t("ui.oauth_flow.delete_record"),
  t("ui.oauth_flow.revoke_all_clients"),
  t("ui.oauth_flow.revoke_client"),
  t("ui.oauth_flow.switch_address"),
  t("ui.oauth_flow.turn_oauth_off"),
  t("ui.auth_policy.off_button"),
  t("ui.panels.close_sessions"),
  t("ui.operations_flow.enable_full_control"),
  t("ui.operations_flow.i_checked_reconcile_workspace"),
  t("ui.operations_flow.stop_eligible_deactivate"),
  t("ui.operations_flow.stop_operation"),
  t("ui.telegram_flow.revoke_account"),
  t("ui.tokens_flow.revoke_button"),
  t("ui.tokens_flow.delete_button"),
  t("ui.tokens_flow.disable_legacy_button"),
  t("ui.tokens_flow.disable_anyway_button"),
  t("ui.tokens_flow.reset_button"),
]);

/** Whether the confirming `button` of a question belongs to a destructive action. */
export function isDangerButton(button: string): boolean {
  // The switch button names what it stops, so only the words around that are fixed.
  const [head = "", tail = ""] = t("ui.switch_confirm.stop_and_switch", { what: "\u0000" }).split("\u0000");
  return dangerous().has(button) || (button.startsWith(head) && button.endsWith(tail));
}
