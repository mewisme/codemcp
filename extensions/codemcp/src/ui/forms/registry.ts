// The allowlist of editable forms. Everything a form can touch is declared here, in trusted code: which VS Code setting or
// which secret a field stands for, what values it accepts, and which changes need a confirmation. The page only ever sees
// field ids; it cannot name a setting key, a secret, a command or a gateway method. Pure data and checks (no `vscode`), so
// the decoder, the host and the tests share it.
import { validateAppId, validateConnectorName, validateProfileFolder } from "../managed-flow.js";
import { MAX_AGENTS_LIMIT } from "../managed.js";
import { t } from "../../i18n.js";
import { BUN_CHANNELS, LIMITS, normalizeBunTag } from "../../workspace/runtime-settings.js";
import { REVEAL_POLICIES, TERMINAL_LIMITS } from "../../workspace/terminal-manager.js";
import type { FieldKind, FieldOption, FieldValue, Impact } from "./types.js";

export const FORM_SCHEMA_VERSION = 1;

export type SecretId = "openai.apiKey" | "cloudflare.named.token" | "telegram.botToken";

export type Storage =
  | { kind: "config"; /** Key under the `codemcp.` section. */ key: string; /** Declared `scope: machine`: only the user level counts, a workspace value is never written or read. */ machine: boolean; default: FieldValue }
  | { kind: "secret"; secret: SecretId }
  /** A setting the gateway owns (managed agents); written only through its own `managed.configure`. */
  | { kind: "managed"; key: ManagedKey; default: FieldValue };

export const MANAGED_KEYS = ["connectorName", "connectorAppId", "adapter", "userDataDir", "maxAgents"] as const;
export type ManagedKey = (typeof MANAGED_KEYS)[number];

export interface FieldDef {
  id: string;
  kind: FieldKind;
  label: string;
  help: string;
  storage: Storage;
  impact: Impact;
  options?: FieldOption[];
  min?: number;
  max?: number;
  /** A text field that holds a path: the page offers a button that opens the editor's own dialog for it. */
  pick?: "file" | "folder";
  integer?: boolean;
  /** What the − / + buttons of a whole-number field add or remove; chosen to suit the value (minutes, MB, hours). */
  step?: number;
  maxLength?: number;
  maxItems?: number;
  placeholder?: string;
  showWhen?: { field: string; equals: string | boolean };
  /** Semantic check of one value; undefined when fine. Runs in the host at save time (the page only bounds shape). */
  check?: (v: FieldValue) => string | undefined;
  /** A deprecated setting: listed read-only with this explanation, never written. */
  legacy?: string;
}

export interface ConfirmRule {
  field: string;
  /** Whether the change from the current to the requested value needs the question. */
  when: (from: FieldValue | undefined, to: FieldValue) => boolean;
  title: string;
  detail: (to: FieldValue) => string;
  button: string;
}

export interface FormDef {
  id: string;
  title: string;
  description?: string;
  fields: string[];
  confirms: ConfirmRule[];
}

const SCOPES = ["read", "write", "execute", "network", "control"] as const;
// eslint-disable-next-line no-control-regex
const noControl = (s: string): boolean => !/[\u0000-\u001f\u007f]/.test(s);

const TUNNEL_ID = /^[A-Za-z0-9_-]{1,128}$/;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const TEAM_DOMAIN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/i;
const ORIGIN = /^https:\/\/[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/;
// eslint-disable-next-line no-control-regex
const CALLER = /^[^\s\u0000-\u001f\u007f]{1,200}$/;
const AUDIENCE = /^[A-Za-z0-9._-]{1,200}$/;
/** A bot token is `<bot id>:<secret>`; the gateway verifies it with Telegram, this only rejects text that cannot be one. */
export const TELEGRAM_TOKEN = /^[0-9]{3,16}:[A-Za-z0-9_-]{8,128}$/;

const asString = (v: FieldValue): string => (typeof v === "string" ? v : "");
const asList = (v: FieldValue): string[] => (Array.isArray(v) ? v : []);

const config = (key: string, def: FieldValue, machine = true): Storage => ({ kind: "config", key, machine, default: def });

export const FIELDS: readonly FieldDef[] = [
  { id: "language", kind: "select", get label() { return t("forms.registry.language"); }, get help() { return t("forms.registry.the_language_of_the_extension_s"); }, storage: config("language", "auto", false), impact: "live", options: [{ value: "auto", get label() { return t("forms.registry.automatic_follow_vs_code"); } }, { value: "en", label: "English" }, { value: "vi", label: "Tiếng Việt" }] },
  { id: "approvals.timeoutSeconds", kind: "number", get label() { return t("forms.registry.approval_timeout_seconds"); }, get help() { return t("forms.registry.how_long_an_approval_prompt_may"); }, storage: config("approvals.timeoutSeconds", 120), impact: "restart", min: 10, max: 600, integer: true, step: 10 },
  { id: "ast.downloadGrammars", kind: "boolean", get label() { return t("forms.registry.allow_structural_search_grammar_downloads"); }, get help() { return t("forms.registry.let_less_common_language_grammars_be"); }, storage: config("ast.downloadGrammars", true), impact: "live" },

  { id: "eval.bun.enabled", kind: "boolean", get label() { return t("forms.registry.run_javascript_and_typescript_bun"); }, get help() { return t("forms.registry.lets_the_eval_tool_run_javascript"); }, storage: config("eval.bun.enabled", true), impact: "live" },
  { id: "eval.bun.releaseChannel", kind: "select", get label() { return t("forms.registry.bun_release_channel"); }, get help() { return t("forms.registry.latest_follow_the_newest_official_release"); }, storage: config("eval.bun.releaseChannel", "latest"), impact: "live", options: BUN_CHANNELS.map((c) => ({ value: c, get label() { return c === "latest" ? t("forms.registry.latest_release") : c === "pinned" ? t("forms.registry.pinned_version") : t("forms.registry.installed_only_never_download"); } })) },
  { id: "eval.bun.version", kind: "text", get label() { return t("forms.registry.pinned_bun_version"); }, get help() { return t("forms.registry.the_exact_bun_release_to_install"); }, storage: config("eval.bun.version", ""), impact: "live", maxLength: 32, placeholder: "1.2.3", showWhen: { field: "eval.bun.releaseChannel", equals: "pinned" }, check: (v) => (asString(v).trim() === "" || normalizeBunTag(asString(v)) !== undefined ? undefined : t("forms.registry.use_a_version_such_as_1")) },
  { id: "eval.python.enabled", kind: "boolean", get label() { return t("forms.registry.run_python"); }, get help() { return t("forms.registry.lets_the_eval_tool_run_python"); }, storage: config("eval.python.enabled", true), impact: "live" },
  { id: "eval.python.interpreter", kind: "text", get label() { return t("forms.registry.python_interpreter"); }, get help() { return t("forms.registry.the_full_path_of_the_python"); }, storage: config("eval.python.interpreter", ""), impact: "live", pick: "file", maxLength: 1024, get placeholder() { return t("forms.registry.empty_find_python_automatically"); }, check: (v) => { const s = asString(v).trim(); return s === "" || (noControl(s) && (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith("/") || s.startsWith("\\\\")) && !/(^|[\\/])\.\.([\\/]|$)/.test(s)) ? undefined : t("forms.registry.enter_the_full_path_of_the"); } },
  { id: "assets.autoDownload", kind: "boolean", get label() { return t("forms.registry.download_runtime_programs_automatically"); }, get help() { return t("forms.registry.download_the_programs_codemcp_needs_currently"); }, storage: config("assets.autoDownload", true), impact: "live" },
  { id: "assets.updateCheckIntervalHours", kind: "number", get label() { return t("forms.registry.update_check_interval_hours"); }, get help() { return t("forms.registry.how_long_a_looked_up_latest"); }, storage: config("assets.updateCheckIntervalHours", LIMITS.updateCheckIntervalHours.default), impact: "live", min: LIMITS.updateCheckIntervalHours.min, max: LIMITS.updateCheckIntervalHours.max, integer: true, step: 6 },
  { id: "assets.maxCacheSizeMB", kind: "number", get label() { return t("forms.registry.largest_download_cache_mb"); }, get help() { return t("forms.registry.older_downloaded_versions_are_removed_beyond"); }, storage: config("assets.maxCacheSizeMB", LIMITS.maxCacheSizeMB.default), impact: "live", min: LIMITS.maxCacheSizeMB.min, max: LIMITS.maxCacheSizeMB.max, integer: true, step: 100 },

  { id: "terminal.cleanup.enabled", kind: "boolean", get label() { return t("forms.registry.close_finished_terminals_automatically"); }, get help() { return t("forms.registry.close_the_terminals_of_finished_commands"); }, storage: config("terminal.cleanup.enabled", true), impact: "live" },
  { id: "terminal.cleanup.maxCompleted", kind: "number", get label() { return t("forms.registry.finished_terminals_to_keep"); }, get help() { return t("forms.registry.how_many_terminals_of_finished_commands"); }, storage: config("terminal.cleanup.maxCompleted", TERMINAL_LIMITS.maxCompleted.default), impact: "live", min: TERMINAL_LIMITS.maxCompleted.min, max: TERMINAL_LIMITS.maxCompleted.max, integer: true, step: 1, showWhen: { field: "terminal.cleanup.enabled", equals: true } },
  { id: "terminal.cleanup.successTtlMinutes", kind: "number", get label() { return t("forms.registry.keep_a_successful_terminal_for_minutes"); }, get help() { return t("forms.registry.minutes_a_terminal_of_a_command_2"); }, storage: config("terminal.cleanup.successTtlMinutes", TERMINAL_LIMITS.successTtlMinutes.default), impact: "live", min: TERMINAL_LIMITS.successTtlMinutes.min, max: TERMINAL_LIMITS.successTtlMinutes.max, integer: true, step: 5, showWhen: { field: "terminal.cleanup.enabled", equals: true } },
  { id: "terminal.cleanup.failureTtlMinutes", kind: "number", get label() { return t("forms.registry.keep_a_failed_terminal_for_minutes"); }, get help() { return t("forms.registry.minutes_a_terminal_of_a_command"); }, storage: config("terminal.cleanup.failureTtlMinutes", TERMINAL_LIMITS.failureTtlMinutes.default), impact: "live", min: TERMINAL_LIMITS.failureTtlMinutes.min, max: TERMINAL_LIMITS.failureTtlMinutes.max, integer: true, step: 10, showWhen: { field: "terminal.cleanup.enabled", equals: true } },
  { id: "terminal.reveal", kind: "select", get label() { return t("forms.registry.show_a_command_s_terminal"); }, get help() { return t("forms.registry.when_the_terminal_of_a_command"); }, storage: config("terminal.reveal", "onError"), impact: "live", options: REVEAL_POLICIES.map((c) => ({ value: c, get label() { return c === "never" ? t("forms.registry.never") : c === "onError" ? t("forms.registry.only_when_it_failed") : c === "first" ? t("forms.registry.only_the_first_command") : t("forms.registry.every_command"); } })) },
  { id: "terminal.cleanup.onDeactivate", kind: "boolean", get label() { return t("forms.registry.close_finished_terminals_when_codemcp_deactivates"); }, get help() { return t("forms.registry.closes_the_terminals_of_finished_commands"); }, storage: config("terminal.cleanup.onDeactivate", true), impact: "live" },
  { id: "logs.enabled", kind: "boolean", get label() { return t("forms.registry.keep_execution_logs"); }, get help() { return t("forms.registry.keep_a_private_log_of_everything"); }, storage: config("logs.enabled", true), impact: "live" },
  { id: "logs.autoCleanup", kind: "boolean", get label() { return t("forms.registry.remove_finished_logs_automatically"); }, get help() { return t("forms.registry.remove_the_log_of_a_finished"); }, storage: config("logs.autoCleanup", true), impact: "live" },
  { id: "logs.retentionHours", kind: "number", get label() { return t("forms.registry.keep_a_finished_log_for_hours"); }, get help() { return t("forms.registry.hours_the_log_of_a_finished"); }, storage: config("logs.retentionHours", 24), impact: "live", min: 1, max: 168, integer: true, step: 6, showWhen: { field: "logs.autoCleanup", equals: true } },
  { id: "logs.logInput", kind: "boolean", get label() { return t("forms.registry.record_input_in_logs"); }, get help() { return t("forms.registry.also_store_the_input_of_each"); }, storage: config("logs.logInput", false), impact: "live" },

  { id: "openai.enabled", kind: "boolean", get label() { return t("forms.registry.connect_the_openai_secure_mcp_tunnel"); }, get help() { return t("forms.registry.needs_the_tunnel_id_and_an"); }, storage: config("openai.enabled", false, false), impact: "reconnect" },
  { id: "openai.tunnelId", kind: "text", get label() { return t("forms.registry.tunnel_id_2"); }, get help() { return t("forms.registry.the_id_of_your_openai_secure"); }, storage: config("openai.tunnelId", ""), impact: "reconnect", maxLength: 128, get placeholder() { return t("forms.registry.tunnel_id"); }, check: (v) => (asString(v) === "" || TUNNEL_ID.test(asString(v)) ? undefined : t("forms.registry.use_1_128_letters_digits_or")) },
  { id: "openai.apiKey", kind: "secret", get label() { return t("forms.registry.api_key"); }, get help() { return t("forms.registry.kept_in_the_editor_s_secret"); }, storage: { kind: "secret", secret: "openai.apiKey" }, impact: "reconnect", maxLength: 4096 },

  { id: "telegram.botToken", kind: "secret", get label() { return t("forms.registry.bot_token"); }, get help() { return t("forms.registry.the_token_botfather_gave_you_for"); }, storage: { kind: "secret", secret: "telegram.botToken" }, impact: "reconnect", maxLength: 256 },

  { id: "localHttp.enabled", kind: "boolean", get label() { return t("forms.registry.local_mcp_over_http"); }, get help() { return t("forms.registry.a_loopback_only_endpoint_protected_by"); }, storage: config("localHttp.enabled", false), impact: "live" },

  { id: "cloudflare.named.enabled", kind: "boolean", get label() { return t("forms.registry.connect_the_cloudflare_named_tunnel"); }, get help() { return t("forms.registry.the_gateway_connects_to_cloudflare_itself"); }, storage: config("cloudflare.named.enabled", false), impact: "reconnect" },
  { id: "cloudflare.named.token", kind: "secret", get label() { return t("forms.registry.tunnel_token"); }, get help() { return t("forms.registry.the_run_token_of_your_named"); }, storage: { kind: "secret", secret: "cloudflare.named.token" }, impact: "reconnect", maxLength: 4096 },
  { id: "cloudflare.named.hostname", kind: "text", get label() { return t("forms.registry.public_hostname"); }, get help() { return t("forms.registry.the_hostname_of_the_public_route"); }, storage: config("cloudflare.named.hostname", ""), impact: "reconnect", maxLength: 253, placeholder: "mcp.example.com", check: (v) => (asString(v).trim() === "" || HOSTNAME.test(asString(v).trim()) ? undefined : t("forms.registry.enter_a_hostname_only_such_as")) },
  { id: "cloudflare.named.authMode", kind: "select", get label() { return t("forms.registry.who_may_call"); }, get help() { return t("forms.registry.access_cloudflare_access_verifies_every_caller"); }, storage: config("cloudflare.named.authMode", "access"), impact: "reconnect", options: [{ value: "access", get label() { return t("forms.registry.cloudflare_access"); } }, { value: "oauth", get label() { return t("forms.registry.oauth"); } }] },
  { id: "cloudflare.named.teamDomain", kind: "text", get label() { return t("forms.registry.access_team_domain"); }, get help() { return t("forms.registry.your_cloudflare_access_team_domain_team"); }, storage: config("cloudflare.named.teamDomain", ""), impact: "reconnect", maxLength: 253, placeholder: "team.cloudflareaccess.com", showWhen: { field: "cloudflare.named.authMode", equals: "access" }, check: (v) => (asString(v).trim() === "" || TEAM_DOMAIN.test(asString(v).trim()) ? undefined : t("forms.registry.use_team_cloudflareaccess_com")) },
  { id: "cloudflare.named.audience", kind: "text", get label() { return t("forms.registry.access_audience_aud"); }, get help() { return t("forms.registry.the_audience_tag_of_the_access"); }, storage: config("cloudflare.named.audience", ""), impact: "reconnect", maxLength: 200, showWhen: { field: "cloudflare.named.authMode", equals: "access" }, check: (v) => (asString(v).trim() === "" || AUDIENCE.test(asString(v).trim()) ? undefined : t("forms.registry.use_letters_digits_or_only")) },
  { id: "cloudflare.named.allowedCallers", kind: "tags", get label() { return t("forms.registry.allowed_callers"); }, get help() { return t("forms.registry.emails_or_service_token_client_ids"); }, storage: config("cloudflare.named.allowedCallers", []), impact: "reconnect", maxItems: 100, maxLength: 200, showWhen: { field: "cloudflare.named.authMode", equals: "access" }, check: (v) => (asList(v).every((x) => CALLER.test(x)) ? undefined : t("forms.registry.callers_cannot_contain_spaces_or_control")) },
  { id: "cloudflare.named.scopes", kind: "multiselect", get label() { return t("forms.registry.tool_categories_exposed"); }, get help() { return t("forms.registry.which_kinds_of_tools_callers_may"); }, storage: config("cloudflare.named.scopes", ["read"]), impact: "reconnect", options: SCOPES.map((s) => ({ value: s, label: s })), showWhen: { field: "cloudflare.named.authMode", equals: "access" } },
  { id: "cloudflare.named.allowedOrigins", kind: "tags", get label() { return t("forms.registry.allowed_browser_origins"); }, get help() { return t("forms.registry.browser_origins_https_allowed_to_call"); }, storage: config("cloudflare.named.allowedOrigins", []), impact: "reconnect", maxItems: 50, maxLength: 260, check: (v) => (asList(v).every((x) => ORIGIN.test(x)) ? undefined : t("forms.registry.each_origin_must_look_like_https")) },

  { id: "browser.backend", kind: "select", get label() { return t("forms.registry.browser_backend"); }, get help() { return t("forms.registry.which_browser_codemcp_browser_tools_and"); }, storage: config("browser.backend", "integrated"), impact: "live", options: [{ value: "integrated", get label() { return t("forms.registry.integrated_browser_in_the_editor"); } }, { value: "external", get label() { return t("common.installed_browser"); } }] },
  { id: "browser.external.enabled", kind: "boolean", get label() { return t("forms.registry.allow_an_installed_browser"); }, get help() { return t("forms.registry.allow_codemcp_to_start_the_installed"); }, storage: config("browser.external.enabled", false), impact: "live" },
  { id: "browser.external.executablePath", kind: "text", get label() { return t("forms.registry.installed_browser_program"); }, get help() { return t("forms.registry.the_full_path_of_the_browser"); }, storage: config("browser.external.executablePath", ""), impact: "live", pick: "file", maxLength: 1024, get placeholder() { return t("forms.registry.full_path_to_the_browser_program"); }, check: (v) => { const s = asString(v).trim(); return s === "" || (noControl(s) && (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith("/") || s.startsWith("\\\\")) && !/(^|[\\/])\.\.([\\/]|$)/.test(s)) ? undefined : t("forms.registry.enter_the_full_path_of_the"); } },
  { id: "browser.headless", kind: "boolean", get label() { return t("forms.registry.run_the_installed_browser_without_a"); }, get help() { return t("forms.registry.for_tests_and_servers_interactive_sign"); }, storage: config("browser.headless", false), impact: "live" },
  { id: "providers.verifyInContext", kind: "boolean", get label() { return t("forms.registry.check_chat_sign_in_inside_my"); }, get help() { return t("forms.registry.let_check_read_inside_your_own"); }, storage: config("providers.verifyInContext", true), impact: "live" },

  { id: "managed.connectorName", kind: "text", get label() { return t("forms.registry.connector_name"); }, get help() { return t("forms.registry.the_name_of_your_codemcp_connector"); }, storage: { kind: "managed", key: "connectorName", default: "" }, impact: "live", maxLength: 64, check: (v) => validateConnectorName(asString(v)) },
  { id: "managed.connectorAppId", kind: "text", get label() { return t("forms.registry.connector_app_id_optional"); }, get help() { return t("forms.registry.an_extra_way_to_recognise_the"); }, storage: { kind: "managed", key: "connectorAppId", default: "" }, impact: "live", maxLength: 128, check: (v) => validateAppId(asString(v)) },
  { id: "managed.adapter", kind: "select", get label() { return t("forms.registry.browser_for_managed_agents"); }, get help() { return t("forms.registry.where_managed_agents_open_chatgpt_sign"); }, storage: { kind: "managed", key: "adapter", default: "integrated" }, impact: "live", options: [{ value: "integrated", get label() { return t("forms.registry.integrated_browser_in_the_editor"); } }, { value: "installed", get label() { return t("forms.registry.installed_chrome_profile"); } }] },
  { id: "managed.userDataDir", kind: "text", get label() { return t("forms.registry.chrome_profile_folder"); }, get help() { return t("forms.registry.the_one_chrome_profile_managed_agents"); }, storage: { kind: "managed", key: "userDataDir", default: "" }, impact: "live", pick: "folder", maxLength: 1024, check: (v) => validateProfileFolder(asString(v)) },
  { id: "managed.maxAgents", kind: "number", get label() { return t("forms.registry.managed_agents_running_at_once"); }, get help() { return t("forms.registry.how_many_may_run_at_the"); }, storage: { kind: "managed", key: "maxAgents", default: 1 }, impact: "live", min: 1, max: MAX_AGENTS_LIMIT, integer: true, step: 1 },

  { id: "cloudflare.named.originPort", kind: "readonly", get label() { return t("forms.registry.named_tunnel_origin_port"); }, help: "", storage: config("cloudflare.named.originPort", 8788), impact: "live", get legacy() { return t("forms.registry.no_longer_used_codemcp_answers_cloudflare"); } },
  { id: "cloudflare.cloudflaredPath", kind: "readonly", get label() { return t("forms.registry.cloudflared_path"); }, help: "", storage: config("cloudflare.cloudflaredPath", ""), impact: "live", get legacy() { return t("forms.registry.no_longer_used_codemcp_connects_to"); } },
  { id: "cloudflare.cloudflaredSha256", kind: "readonly", get label() { return t("forms.registry.cloudflared_checksum"); }, help: "", storage: config("cloudflare.cloudflaredSha256", ""), impact: "live", get legacy() { return t("forms.registry.no_longer_used_codemcp_connects_to"); } },
];

export const FIELD_BY_ID: ReadonlyMap<string, FieldDef> = new Map(FIELDS.map((f) => [f.id, f]));

export const FORMS: readonly FormDef[] = [
  {
    id: "connection.openai", get title() { return t("forms.registry.openai_secure_mcp_tunnel"); }, fields: ["openai.enabled", "openai.tunnelId", "openai.apiKey"], confirms: [],
    get description() { return t("forms.registry.an_outbound_connection_from_this_machine"); },
  },
  {
    id: "connection.named", get title() { return t("common.cloudflare_named_tunnel"); }, confirms: [
      { field: "cloudflare.named.enabled", when: (from, to) => to === true && from !== true, get title() { return t("ui.activate.enable_the_cloudflare_named_tunnel"); }, detail: () => t("ui.activate.a_cloudflare_named_tunnel_publishes_this"), get button() { return t("ui.activate.enable_named_tunnel"); } },
    ],
    fields: ["cloudflare.named.token", "cloudflare.named.hostname", "cloudflare.named.authMode", "cloudflare.named.teamDomain", "cloudflare.named.audience", "cloudflare.named.allowedCallers", "cloudflare.named.scopes", "cloudflare.named.allowedOrigins", "cloudflare.named.enabled"],
    get description() { return t("forms.registry.token_hostname_and_who_may_call"); },
  },
  {
    id: "telegram.config", get title() { return t("forms.registry.telegram_bot_token"); }, fields: ["telegram.botToken"], confirms: [],
    get description() { return t("forms.registry.the_token_of_your_own_telegram"); },
  },
  { id: "connection.local", get title() { return t("forms.registry.local_mcp_over_http"); }, fields: ["localHttp.enabled"], confirms: [], get description() { return t("forms.registry.off_by_default_while_on_it"); } },
  {
    id: "settings.runtimes", get title() { return t("forms.registry.runtimes_and_downloads"); }, confirms: [],
    get description() { return t("forms.registry.what_the_eval_tool_runs_on"); },
    fields: ["eval.bun.enabled", "eval.bun.releaseChannel", "eval.bun.version", "eval.python.enabled", "eval.python.interpreter", "assets.autoDownload", "assets.updateCheckIntervalHours", "assets.maxCacheSizeMB"],
  },
  {
    id: "settings.terminal", get title() { return t("forms.registry.terminal_management"); }, confirms: [],
    get description() { return t("forms.registry.whether_the_terminal_of_a_finished"); },
    fields: ["terminal.cleanup.enabled", "terminal.cleanup.maxCompleted", "terminal.cleanup.successTtlMinutes", "terminal.cleanup.failureTtlMinutes", "terminal.reveal", "terminal.cleanup.onDeactivate"],
  },
  {
    id: "settings.logs", get title() { return t("forms.registry.execution_logs"); }, confirms: [],
    get description() { return t("forms.registry.what_every_command_process_test_run"); },
    fields: ["logs.enabled", "logs.autoCleanup", "logs.retentionHours", "logs.logInput"],
  },
  {
    id: "settings.general", get title() { return t("forms.registry.security_and_tools"); }, fields: ["language", "approvals.timeoutSeconds", "ast.downloadGrammars"], confirms: [],
  },
  {
    id: "settings.connections", get title() { return t("forms.registry.connection_settings"); }, confirms: [
      { field: "cloudflare.named.enabled", when: (from, to) => to === true && from !== true, get title() { return t("ui.activate.enable_the_cloudflare_named_tunnel"); }, detail: () => t("ui.activate.a_cloudflare_named_tunnel_publishes_this"), get button() { return t("ui.activate.enable_named_tunnel"); } },
    ],
    fields: ["openai.enabled", "openai.tunnelId", "localHttp.enabled", "cloudflare.named.hostname", "cloudflare.named.authMode", "cloudflare.named.teamDomain", "cloudflare.named.audience", "cloudflare.named.allowedCallers", "cloudflare.named.scopes", "cloudflare.named.allowedOrigins", "cloudflare.named.enabled"],
    get description() { return t("forms.registry.the_tokens_and_keys_are_on"); },
  },
  {
    id: "settings.browser", get title() { return t("forms.registry.browser_and_sign_in_checks"); }, get description() { return t("forms.registry.chrome_profiles_and_signed_in_sessions"); },
    fields: ["browser.backend", "browser.external.enabled", "browser.external.executablePath", "browser.headless", "providers.verifyInContext"],
    confirms: [
      { field: "browser.external.enabled", when: (from, to) => to === true && from !== true, get title() { return t("forms.registry.allow_codemcp_to_start_an_installed"); }, detail: () => t("forms.registry.codemcp_will_start_the_installed_browser"), get button() { return t("forms.registry.allow_installed_browser"); } },
      // eslint-disable-next-line no-control-regex
      { field: "browser.external.executablePath", when: (from, to) => typeof to === "string" && to.trim() !== "" && from !== to, get title() { return t("forms.registry.allow_codemcp_to_start_this_program"); }, detail: (to) => t("forms.registry.codemcp_will_be_able_to_start", { value: typeof to === "string" ? to.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300) : "" }), get button() { return t("forms.registry.use_this_program"); } },
    ],
  },
  { id: "settings.providers", get title() { return t("forms.registry.sign_in_checks"); }, get description() { return t("forms.registry.signing_in_is_always_done_by"); }, fields: ["providers.verifyInContext"], confirms: [] },
  {
    id: "managed.config", get title() { return t("forms.registry.managed_agents_settings"); }, confirms: [],
    get description() { return t("forms.registry.turning_managed_agents_on_or_off"); },
    fields: ["managed.connectorName", "managed.connectorAppId", "managed.adapter", "managed.userDataDir", "managed.maxAgents"],
  },
  { id: "settings.legacy", get title() { return t("forms.registry.no_longer_used"); }, get description() { return t("forms.registry.these_keys_are_ignored_they_are"); }, fields: ["cloudflare.named.originPort", "cloudflare.cloudflaredPath", "cloudflare.cloudflaredSha256"], confirms: [] },
];

export const FORM_BY_ID: ReadonlyMap<string, FormDef> = new Map(FORMS.map((f) => [f.id, f]));
export const isFormId = (v: unknown): v is string => typeof v === "string" && FORM_BY_ID.has(v);

/** The fields of a form, in the form's order. */
export function fieldsOf(form: FormDef): FieldDef[] {
  return form.fields.flatMap((id) => { const f = FIELD_BY_ID.get(id); return f ? [f] : []; });
}

/** Writable fields keep their manifest key; used by the coverage test and by the host. */
export const configKeyOf = (f: FieldDef): string | undefined => (f.storage.kind === "config" ? `codemcp.${f.storage.key}` : undefined);

/** What each secret's value must look like (checked in the host before anything is stored). */
export function checkSecret(id: SecretId, value: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return t("forms.registry.a_key_or_token_has_no");
  if (id === "openai.apiKey") return value.length >= 8 && value.length <= 4096 ? undefined : t("forms.registry.that_does_not_look_like_an");
  if (id === "telegram.botToken") return TELEGRAM_TOKEN.test(value) ? undefined : t("forms.registry.that_does_not_look_like_a");
  return value.length >= 20 && value.length <= 4096 ? undefined : t("ui.activate.that_does_not_look_like_a");
}
