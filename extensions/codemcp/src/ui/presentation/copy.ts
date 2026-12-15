// All user-facing wording of the sidebar and the Control Center, in one place so it can be reviewed and tested. State words are
// short and say what is true now; the long explanations live on detail pages. Provider and task text from outside is never
// mixed into these strings except through `plain`. Wording is produced by functions, never by import-time constants, so it is
// translated once the language is known.
import { t } from "../../i18n.js";

export function providerName(id: string): string {
  if (id === "chatgpt-web") return t("presentation.copy.chatgpt_web");
  if (id === "claude-chat") return t("presentation.copy.claude_chat");
  return plain(id, 40);
}

/** The private-mode wording, or undefined for a mode this table does not know. */
export function modeWord(id: string): string | undefined {
  switch (id) {
    case "temporary-chat-unpersonalized": return t("presentation.copy.temporary_chat");
    case "incognito-chat": return t("presentation.copy.incognito");
    case "regular": return t("presentation.copy.ordinary_chat_the_provider_keeps_its");
    case "none": return t("presentation.copy.private_mode_not_confirmed");
    default: return undefined;
  }
}

/** The suffix the development-only connection title carries; stripped where the title is shown in a short list. */
export const devOnlySuffix = (): string => t("presentation.copy.development_only");

export const manualChatNote = (): string => t("presentation.copy.codemcp_does_not_send_messages_for");
export const manualChatSteps = (): string[] => [
  t("presentation.copy.open_chat_codemcp_opens_a_new"),
  t("presentation.copy.copy_prompt_the_task_s_prompt"),
  t("presentation.copy.you_send_the_prompt_in_the"),
  t("presentation.copy.paste_reply_you_hand_the_reply"),
];

export const loginExplainer = (): { term: string; text: string }[] => [
  { term: t("presentation.copy.log_in"), text: t("presentation.copy.opens_the_provider_s_sign_in") },
  { term: t("presentation.copy.done_signing_in"), text: t("presentation.copy.tell_codemcp_you_finished_it_then") },
  { term: t("presentation.copy.check_sign_in"), text: t("presentation.copy.checks_again_later_until_a_check") },
  { term: t("common.disconnect"), text: t("presentation.copy.closes_the_browser_session_your_saved") },
  { term: t("presentation.copy.forget"), text: t("presentation.copy.deletes_the_saved_sign_in_data") },
];

export function plainFull(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
}

/** Removes control characters and collapses whitespace; the result is safe to place in a label. Never cuts a grapheme. */
export function plain(text: string, max: number): string {
  return truncate(plainFull(text), max);
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let out = "";
  let n = 0;
  for (const { segment } of seg.segment(text)) {
    if (n >= max - 1) return `${out}…`;
    out += segment;
    n++;
  }
  return out;
}

/** "3m ago". Coarse on purpose: a label that changes every second would force the view to redraw. */
export function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 45) return t("ui.oauth_flow.just_now");
  if (s < 3600) return t("presentation.copy.value_m_ago", { value: Math.max(1, Math.round(s / 60)) });
  if (s < 86400) return t("presentation.copy.value_h_ago", { value: Math.floor(s / 3600) });
  return t("presentation.copy.value_d_ago", { value: Math.floor(s / 86400) });
}

/** "3m": the same coarse age without "ago", for "waiting 3m". */
export function agoBare(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 45) return t("ui.oauth_flow.just_now");
  if (s < 3600) return t("presentation.copy.value_m", { value: Math.max(1, Math.round(s / 60)) });
  if (s < 86400) return t("presentation.copy.value_h", { value: Math.floor(s / 3600) });
  return t("presentation.copy.value_d", { value: Math.floor(s / 86400) });
}

/** A length of time. Running work is shown coarsely (it would otherwise change on every refresh); finished work exactly. */
export function span(ms: number, running: boolean): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (running) {
    if (s < 60) return t("presentation.copy.under_1_min");
    if (s < 3600) return t("ui.oauth_flow.value_min", { value: Math.floor(s / 60) });
    return t("presentation.copy.value_h_value2_min", { value: Math.floor(s / 3600), value2: Math.floor((s % 3600) / 60) });
  }
  if (ms < 1000) return t("common.value_ms", { value: Math.max(0, Math.floor(ms)) });
  if (s < 60) return t("common.value_s", { value: s });
  if (s < 3600) return t("ui.approval_detail.value_min_min_s", { value: Math.floor(s / 60), min: s % 60 });
  return t("presentation.copy.value_h_value2_min", { value: Math.floor(s / 3600), value2: Math.floor((s % 3600) / 60) });
}

/** The words every page uses for the five things people confuse. */
export const vocabulary = (): { term: string; text: string }[] => [
  { term: t("ui.models.codemcp"), text: t("presentation.copy.this_extension_and_its_runtime_the") },
  { term: t("presentation.copy.mcp_client"), text: t("presentation.copy.the_program_that_calls_codemcp_s") },
  { term: t("presentation.copy.provider"), text: t("presentation.copy.an_external_chat_service_you_sign") },
  { term: t("presentation.copy.chat_task"), text: t("presentation.copy.a_workflow_where_a_person_sends") },
  { term: t("common.browser"), text: t("presentation.copy.a_runtime_adapter_codemcp_drives_for") },
];

/** UI wording for known gateway/runtime states. Never display raw protocol snake_case
 * as English UI in Vietnamese; an unknown future state remains visible verbatim. */
export function integrationStateWord(state: string): string {
  switch (state) {
    case "available": return t("common.available");
    case "unavailable": case "unsupported": return t("common.unavailable");
    case "disabled": return t("common.off");
    case "requires_user_action": return t("presentation.copy.needs_your_action");
    case "not_configured": return t("presentation.copy.not_configured");
    case "ready": return t("common.ready");
    case "running": return t("common.running");
    case "starting": return t("common.starting_2");
    case "stopped": return t("common.stopped");
    case "connected": return t("common.connected");
    case "connecting": return t("common.connecting");
    case "reconnecting": case "retrying": return t("common.reconnecting");
    case "failed": return t("common.failed");
    case "auth_failed": return t("presentation.copy.token_refused");
    case "waiting_for_remote_config": return t("presentation.connections_page.waiting_for_remote_configuration");
    case "stopping": return t("presentation.copy.stopping");
    case "not_tested": return t("presentation.copy.not_tested_in_this_window");
    case "unknown": return t("common.unknown_2");
    case "error": return t("common.error");
    default: return plain(state.replace(/_/g, " "), 80);
  }
}

/** The operation kind as a word, or undefined for a kind this table does not know. */
function knownKind(k: string): string | undefined {
  switch (k) {
    case "call": return t("presentation.copy.tool_call");
    case "process": return t("presentation.copy.process");
    case "test": return t("presentation.copy.test_run");
    case "debug": return t("presentation.copy.debug_session");
    case "browser": return t("presentation.copy.browser_session");
    case "chat_task": return t("presentation.copy.chat_task");
    case "eval_kernel": return t("presentation.copy.code_kernel");
    case "eval_cell": return t("presentation.copy.code_cell");
    case "asset": return t("presentation.copy.program_download");
    case "managed_agent": return t("common.managed_agent");
    default: return undefined;
  }
}
export const kindWord = knownKind;
export const kindLabel = (k: string): string => knownKind(k) ?? plain(k, 24);

function knownState(s: string): string | undefined {
  switch (s) {
    case "pending": return t("presentation.copy.waiting_to_start");
    case "running": return t("common.running");
    case "cancel_requested": return t("presentation.copy.stop_requested");
    case "terminating": return t("presentation.copy.stopping");
    case "completed": return t("common.completed");
    case "failed": return t("common.failed");
    case "cancelled": return t("common.stopped");
    case "unknown": return t("common.outcome_unknown");
    case "reconciled": return t("presentation.copy.reconciled");
    default: return undefined;
  }
}
export const stateLabel = (s: string): string => knownState(s) ?? plain(s, 24);

function knownIngress(i: string): string | undefined {
  switch (i) {
    case "http": return t("common.local_mcp");
    case "openai-tunnel": return t("common.openai_tunnel");
    case "cloudflare-named": return t("presentation.activity_page.cloudflare_named_tunnel");
    case "cloudflare-quick": return t("presentation.activity_page.cloudflare_quick_tunnel");
    case "local": return t("presentation.activity_page.this_editor");
    case "unknown": return t("presentation.copy.not_known");
    default: return undefined;
  }
}
export const ingressLabel = (i: string): string => knownIngress(i) ?? plain(i, 30);

/** Capability categories in the order every permission table shows them. */
export const CATEGORIES = ["read", "write", "execute", "network", "control"] as const;
export function categoryWord(c: string): string {
  switch (c) {
    case "read": return t("ui.oauth.read");
    case "write": return t("ui.oauth.write");
    case "execute": return t("ui.oauth.execute");
    case "network": return t("ui.oauth.network");
    case "control": return t("ui.oauth.control");
    default: return c;
  }
}
export function categoryHelp(c: string): string {
  switch (c) {
    case "read": return t("ui.oauth.read_and_search_files_git_state");
    case "write": return t("ui.oauth.edit_create_rename_or_delete_files");
    case "execute": return t("ui.oauth.run_commands_tests_and_debug_sessions");
    case "network": return t("ui.oauth.use_the_web_and_the_browser");
    case "control": return t("ui.oauth.change_codemcp_s_own_state_such");
    default: return "";
  }
}
/** What a permission value means in words, with the icon that goes with it (never colour alone). */
export function verdictWord(v: string): { word: string; icon: string } | undefined {
  switch (v) {
    case "allow": return { word: t("common.allow"), icon: "pass" };
    case "deny": return { word: t("common.deny"), icon: "circle-slash" };
    case "ask": return { word: t("presentation.copy.ask"), icon: "question" };
    case "auto": return { word: t("presentation.copy.auto"), icon: "zap" };
    default: return undefined;
  }
}

/** The preset names and meanings used when the gateway has not (yet) said. */
export const modeFallbacks = (): Record<string, { label: string; text: string }> => ({
  read_only: { label: t("presentation.copy.read_only"), text: t("presentation.copy.mcp_clients_can_read_and_search") },
  ask: { label: t("presentation.copy.ask_for_approval"), text: t("presentation.copy.reads_run_every_change_command_web") },
  auto_execute: { label: t("presentation.copy.auto_execute"), text: t("presentation.copy.commands_and_test_runs_start_without") },
  trusted_workspace: { label: t("presentation.copy.trusted_workspace"), text: t("presentation.copy.reads_edits_commands_and_test_runs") },
  full_control: { label: t("presentation.copy.full_control"), text: t("presentation.copy.nothing_asks_first_edits_commands_web") },
});

export const fullControlWarning = (): string => t("presentation.copy.full_control_removes_the_approval_prompts");