// The allowlist of editable forms. Everything a form can touch is declared here, in trusted code: which VS Code setting or
// which secret a field stands for, what values it accepts, and which changes need a confirmation. The page only ever sees
// field ids; it cannot name a setting key, a secret, a command or a gateway method. Pure data and checks (no `vscode`), so
// the decoder, the host and the tests share it.
import { validateAppId, validateConnectorName, validateProfileFolder } from "../managed-flow.js";
import { MAX_AGENTS_LIMIT } from "../managed.js";
import { tr } from "../../i18n.js";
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
  integer?: boolean;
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
  { id: "language", kind: "select", get label() { return tr("Language"); }, get help() { return tr("The language of the extension's own messages and pages. Automatic follows the VS Code display language."); }, storage: config("language", "auto", false), impact: "live", options: [{ value: "auto", get label() { return tr("Automatic (follow VS Code)"); } }, { value: "en", label: "English" }, { value: "vi", label: "Tiếng Việt" }] },
  { id: "approvals.timeoutSeconds", kind: "number", get label() { return tr("Approval timeout (seconds)"); }, get help() { return tr("How long an approval prompt may stay unanswered before it counts as a denial. Applies when the gateway next starts."); }, storage: config("approvals.timeoutSeconds", 120), impact: "restart", min: 10, max: 600, integer: true },
  { id: "ast.downloadGrammars", kind: "boolean", get label() { return tr("Allow structural-search grammar downloads"); }, get help() { return tr("Let less common language grammars be downloaded from the pinned release when an agent asks and you approve. Only the module is requested; no project data is sent. Turn off to stay offline."); }, storage: config("ast.downloadGrammars", true), impact: "live" },

  { id: "eval.bun.enabled", kind: "boolean", get label() { return tr("Run JavaScript and TypeScript (Bun)"); }, get help() { return tr("Lets the eval tool run JavaScript and TypeScript in a kept Bun kernel. Bun is downloaded in the background from its official release. Turning it off stops its kernels and any Bun download."); }, storage: config("eval.bun.enabled", true), impact: "live" },
  { id: "eval.bun.releaseChannel", kind: "select", get label() { return tr("Bun release channel"); }, get help() { return tr("Latest: follow the newest official release (checked at most once per update interval). Pinned: install exactly the version below. Installed only: never download; use what is already installed."); }, storage: config("eval.bun.releaseChannel", "latest"), impact: "live", options: BUN_CHANNELS.map((c) => ({ value: c, get label() { return c === "latest" ? tr("Latest release") : c === "pinned" ? tr("Pinned version") : tr("Installed only (never download)"); } })) },
  { id: "eval.bun.version", kind: "text", get label() { return tr("Pinned Bun version"); }, get help() { return tr("The exact Bun release to install on the pinned channel, for example 1.2.3 or bun-v1.2.3."); }, storage: config("eval.bun.version", ""), impact: "live", maxLength: 32, placeholder: "1.2.3", showWhen: { field: "eval.bun.releaseChannel", equals: "pinned" }, check: (v) => (asString(v).trim() === "" || normalizeBunTag(asString(v)) !== undefined ? undefined : tr("Use a version such as 1.2.3 or a tag such as bun-v1.2.3.")) },
  { id: "eval.python.enabled", kind: "boolean", get label() { return tr("Run Python"); }, get help() { return tr("Lets the eval tool run Python in a kept kernel on a Python 3 you installed yourself. CodeMCP never installs Python. Turning it off stops its kernels."); }, storage: config("eval.python.enabled", true), impact: "live" },
  { id: "eval.python.interpreter", kind: "text", get label() { return tr("Python interpreter"); }, get help() { return tr("The full path of the Python program to use. Empty finds one automatically (the active environment, the project's .venv, then the system Python). A path that is not a supported Python 3 is reported on the Runtimes & Assets page."); }, storage: config("eval.python.interpreter", ""), impact: "live", maxLength: 1024, get placeholder() { return tr("empty: find Python automatically"); }, check: (v) => { const s = asString(v).trim(); return s === "" || (noControl(s) && (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith("/") || s.startsWith("\\\\")) && !/(^|[\\/])\.\.([\\/]|$)/.test(s)) ? undefined : tr("Enter the full path of the program (absolute, without “..”)."); } },
  { id: "assets.autoDownload", kind: "boolean", get label() { return tr("Download runtime programs automatically"); }, get help() { return tr("Download the programs CodeMCP needs (currently Bun, from the official oven-sh/bun release) into private extension storage, each checked against the SHA-256 GitHub publishes for it. Off keeps CodeMCP offline; installed versions keep working and you can still start a download from the Runtimes & Assets page."); }, storage: config("assets.autoDownload", true), impact: "live" },
  { id: "assets.updateCheckIntervalHours", kind: "number", get label() { return tr("Update check interval (hours)"); }, get help() { return tr("How long a looked-up latest release is trusted before GitHub is asked again."); }, storage: config("assets.updateCheckIntervalHours", LIMITS.updateCheckIntervalHours.default), impact: "live", min: LIMITS.updateCheckIntervalHours.min, max: LIMITS.updateCheckIntervalHours.max, integer: true },
  { id: "assets.maxCacheSizeMB", kind: "number", get label() { return tr("Largest download cache (MB)"); }, get help() { return tr("Older downloaded versions are removed beyond this size. The active and the previous version are always kept."); }, storage: config("assets.maxCacheSizeMB", LIMITS.maxCacheSizeMB.default), impact: "live", min: LIMITS.maxCacheSizeMB.min, max: LIMITS.maxCacheSizeMB.max, integer: true },

  { id: "terminal.cleanup.enabled", kind: "boolean", get label() { return tr("Close finished terminals automatically"); }, get help() { return tr("Close the terminals of finished commands when there are more than the limit or they are older than the times below. A running command's terminal, the terminal you are looking at and a terminal whose end could not be verified are never closed."); }, storage: config("terminal.cleanup.enabled", true), impact: "live" },
  { id: "terminal.cleanup.maxCompleted", kind: "number", get label() { return tr("Finished terminals to keep"); }, get help() { return tr("How many terminals of finished commands may stay open. The oldest closable ones go first; when none can be closed yet the limit is exceeded until the next check."); }, storage: config("terminal.cleanup.maxCompleted", TERMINAL_LIMITS.maxCompleted.default), impact: "live", min: TERMINAL_LIMITS.maxCompleted.min, max: TERMINAL_LIMITS.maxCompleted.max, integer: true, showWhen: { field: "terminal.cleanup.enabled", equals: true } },
  { id: "terminal.cleanup.successTtlMinutes", kind: "number", get label() { return tr("Keep a successful terminal for (minutes)"); }, get help() { return tr("Minutes a terminal of a command that succeeded stays open after it ended."); }, storage: config("terminal.cleanup.successTtlMinutes", TERMINAL_LIMITS.successTtlMinutes.default), impact: "live", min: TERMINAL_LIMITS.successTtlMinutes.min, max: TERMINAL_LIMITS.successTtlMinutes.max, integer: true, showWhen: { field: "terminal.cleanup.enabled", equals: true } },
  { id: "terminal.cleanup.failureTtlMinutes", kind: "number", get label() { return tr("Keep a failed terminal for (minutes)"); }, get help() { return tr("Minutes a terminal of a command that failed or timed out stays open after it ended. A terminal whose end could not be verified is never closed automatically."); }, storage: config("terminal.cleanup.failureTtlMinutes", TERMINAL_LIMITS.failureTtlMinutes.default), impact: "live", min: TERMINAL_LIMITS.failureTtlMinutes.min, max: TERMINAL_LIMITS.failureTtlMinutes.max, integer: true, showWhen: { field: "terminal.cleanup.enabled", equals: true } },
  { id: "terminal.reveal", kind: "select", get label() { return tr("Show a command's terminal"); }, get help() { return tr("When the terminal of a command is shown. Showing a terminal never takes the keyboard focus. You can always open it from Operations."); }, storage: config("terminal.reveal", "onError"), impact: "live", options: REVEAL_POLICIES.map((c) => ({ value: c, get label() { return c === "never" ? tr("Never") : c === "onError" ? tr("Only when it failed") : c === "first" ? tr("Only the first command") : tr("Every command"); } })) },
  { id: "terminal.cleanup.onDeactivate", kind: "boolean", get label() { return tr("Close finished terminals when CodeMCP deactivates"); }, get help() { return tr("Closes the terminals of finished commands when the extension deactivates. Running commands are not affected."); }, storage: config("terminal.cleanup.onDeactivate", true), impact: "live" },
  { id: "logs.enabled", kind: "boolean", get label() { return tr("Keep execution logs"); }, get help() { return tr("Keep a private log of everything each command, process, test run and eval cell wrote (secrets masked) so you can read it in the editor. Turning this off stops new logs; existing ones stay until you clear them or they expire."); }, storage: config("logs.enabled", true), impact: "live" },
  { id: "logs.autoCleanup", kind: "boolean", get label() { return tr("Remove finished logs automatically"); }, get help() { return tr("Remove the log of a finished run on its own once the time below has passed. Off: logs stay until you clear them; only the limits on count and size remove older ones. Clearing by hand always works."); }, storage: config("logs.autoCleanup", true), impact: "live" },
  { id: "logs.retentionHours", kind: "number", get label() { return tr("Keep a finished log for (hours)"); }, get help() { return tr("Hours the log of a finished run is kept before it is removed. The log of a run that is still going is never removed."); }, storage: config("logs.retentionHours", 24), impact: "live", min: 1, max: 168, integer: true, showWhen: { field: "logs.autoCleanup", equals: true } },
  { id: "logs.logInput", kind: "boolean", get label() { return tr("Record input in logs"); }, get help() { return tr("Also store the input of each run (the command text or the eval cell source) in its log. Off (default): a log holds only a note that input is not recorded, because input can carry passwords or tokens that no pattern recognises. On: known secrets are masked and the values of options such as --password, --token and -p=, Authorization headers and credentials in URLs are hidden, but nothing guarantees that every secret is found. A log's title still shows a shortened, masked form of the command."); }, storage: config("logs.logInput", false), impact: "live" },

  { id: "openai.enabled", kind: "boolean", get label() { return tr("Connect the OpenAI Secure MCP Tunnel"); }, get help() { return tr("Needs the tunnel ID and an API key. The connection is outbound only."); }, storage: config("openai.enabled", false, false), impact: "reconnect" },
  { id: "openai.tunnelId", kind: "text", get label() { return tr("Tunnel ID"); }, get help() { return tr("The ID of your OpenAI Secure MCP Tunnel. Not secret."); }, storage: config("openai.tunnelId", ""), impact: "reconnect", maxLength: 128, get placeholder() { return tr("tunnel id"); }, check: (v) => (asString(v) === "" || TUNNEL_ID.test(asString(v)) ? undefined : tr("Use 1-128 letters, digits, '_' or '-'.")) },
  { id: "openai.apiKey", kind: "secret", get label() { return tr("API key"); }, get help() { return tr("Kept in the editor's secret storage. It is never shown again, written to settings or logged. Leave empty to keep the stored key."); }, storage: { kind: "secret", secret: "openai.apiKey" }, impact: "reconnect", maxLength: 4096 },

  { id: "telegram.botToken", kind: "secret", get label() { return tr("Bot token"); }, get help() { return tr("The token BotFather gave you for your bot. Kept in the editor's secret storage and sent only to the local gateway, which holds it in memory. It is never shown again, written to settings or logged. Leave empty to keep the stored token."); }, storage: { kind: "secret", secret: "telegram.botToken" }, impact: "reconnect", maxLength: 256 },

  { id: "localHttp.enabled", kind: "boolean", get label() { return tr("Local MCP over HTTP"); }, get help() { return tr("A loopback-only endpoint protected by a random bearer token, for local MCP clients. Off means no listening socket and no token. Tunnels and OAuth do not need it."); }, storage: config("localHttp.enabled", false), impact: "live" },

  { id: "cloudflare.named.enabled", kind: "boolean", get label() { return tr("Connect the Cloudflare Named Tunnel"); }, get help() { return tr("The gateway connects to Cloudflare itself: no cloudflared and no local port. Needs the tunnel token and hostname, and in Access mode the Access settings."); }, storage: config("cloudflare.named.enabled", false), impact: "reconnect" },
  { id: "cloudflare.named.token", kind: "secret", get label() { return tr("Tunnel token"); }, get help() { return tr("The run token of your Named Tunnel. Kept in the editor's secret storage and sent only to the local gateway. It is never shown again. Leave empty to keep the stored token."); }, storage: { kind: "secret", secret: "cloudflare.named.token" }, impact: "reconnect", maxLength: 4096 },
  { id: "cloudflare.named.hostname", kind: "text", get label() { return tr("Public hostname"); }, get help() { return tr("The hostname of the public route, for example mcp.example.com. Add a public hostname route for this tunnel in the Cloudflare Dashboard with exactly this hostname."); }, storage: config("cloudflare.named.hostname", ""), impact: "reconnect", maxLength: 253, placeholder: "mcp.example.com", check: (v) => (asString(v).trim() === "" || HOSTNAME.test(asString(v).trim()) ? undefined : tr("Enter a hostname only, such as mcp.example.com (no https://, path or port).")) },
  { id: "cloudflare.named.authMode", kind: "select", get label() { return tr("Who may call"); }, get help() { return tr("Access: Cloudflare Access verifies every caller. OAuth: the OAuth sign-in served by CodeMCP (needs OAuth on and the same hostname as its public URL). Changing this is never done for you."); }, storage: config("cloudflare.named.authMode", "access"), impact: "reconnect", options: [{ value: "access", get label() { return tr("Cloudflare Access"); } }, { value: "oauth", get label() { return tr("OAuth"); } }] },
  { id: "cloudflare.named.teamDomain", kind: "text", get label() { return tr("Access team domain"); }, get help() { return tr("Your Cloudflare Access team domain, <team>.cloudflareaccess.com."); }, storage: config("cloudflare.named.teamDomain", ""), impact: "reconnect", maxLength: 253, placeholder: "team.cloudflareaccess.com", showWhen: { field: "cloudflare.named.authMode", equals: "access" }, check: (v) => (asString(v).trim() === "" || TEAM_DOMAIN.test(asString(v).trim()) ? undefined : tr("Use <team>.cloudflareaccess.com.")) },
  { id: "cloudflare.named.audience", kind: "text", get label() { return tr("Access audience (AUD)"); }, get help() { return tr("The audience tag of the Access application that protects the hostname."); }, storage: config("cloudflare.named.audience", ""), impact: "reconnect", maxLength: 200, showWhen: { field: "cloudflare.named.authMode", equals: "access" }, check: (v) => (asString(v).trim() === "" || AUDIENCE.test(asString(v).trim()) ? undefined : tr("Use letters, digits, '.', '_' or '-' only.")) },
  { id: "cloudflare.named.allowedCallers", kind: "tags", get label() { return tr("Allowed callers"); }, get help() { return tr("Emails or service-token client IDs allowed to call tools. Access alone is not authorization: an empty list denies everyone. One per line."); }, storage: config("cloudflare.named.allowedCallers", []), impact: "reconnect", maxItems: 100, maxLength: 200, showWhen: { field: "cloudflare.named.authMode", equals: "access" }, check: (v) => (asList(v).every((x) => CALLER.test(x)) ? undefined : tr("Callers cannot contain spaces or control characters.")) },
  { id: "cloudflare.named.scopes", kind: "multiselect", get label() { return tr("Tool categories exposed"); }, get help() { return tr("Which kinds of tools callers may use through the Named Tunnel. Writes and commands still ask you first."); }, storage: config("cloudflare.named.scopes", ["read"]), impact: "reconnect", options: SCOPES.map((s) => ({ value: s, label: s })), showWhen: { field: "cloudflare.named.authMode", equals: "access" } },
  { id: "cloudflare.named.allowedOrigins", kind: "tags", get label() { return tr("Allowed browser origins"); }, get help() { return tr("Browser origins (https://…) allowed to call the tunnel, besides its own hostname. One per line."); }, storage: config("cloudflare.named.allowedOrigins", []), impact: "reconnect", maxItems: 50, maxLength: 260, check: (v) => (asList(v).every((x) => ORIGIN.test(x)) ? undefined : tr("Each origin must look like https://example.com (no path).")) },

  { id: "browser.backend", kind: "select", get label() { return tr("Browser backend"); }, get help() { return tr("Which browser CodeMCP browser tools and provider sign-in use. There is no automatic fallback between the two."); }, storage: config("browser.backend", "integrated"), impact: "live", options: [{ value: "integrated", get label() { return tr("Integrated Browser (in the editor)"); } }, { value: "external", get label() { return tr("Installed browser"); } }] },
  { id: "browser.external.enabled", kind: "boolean", get label() { return tr("Allow an installed browser"); }, get help() { return tr("Allow CodeMCP to start the installed browser chosen below. Off by default; nothing is started while this is off."); }, storage: config("browser.external.enabled", false), impact: "live" },
  { id: "browser.external.executablePath", kind: "text", get label() { return tr("Installed browser program"); }, get help() { return tr("The full path of the browser program CodeMCP may start. “Choose installed browser…” picks one that passed a DevTools probe."); }, storage: config("browser.external.executablePath", ""), impact: "live", maxLength: 1024, get placeholder() { return tr("full path to the browser program"); }, check: (v) => { const s = asString(v).trim(); return s === "" || (noControl(s) && (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith("/") || s.startsWith("\\\\")) && !/(^|[\\/])\.\.([\\/]|$)/.test(s)) ? undefined : tr("Enter the full path of the program (absolute, without “..”)."); } },
  { id: "browser.headless", kind: "boolean", get label() { return tr("Run the installed browser without a window"); }, get help() { return tr("For tests and servers. Interactive sign-in needs a visible window."); }, storage: config("browser.headless", false), impact: "live" },
  { id: "providers.verifyInContext", kind: "boolean", get label() { return tr("Check chat sign-in inside my open tab"); }, get help() { return tr("Let “Check” read, inside your own open sign-in tab, only whether the signed-in chat composer is visible (four yes/no facts: no page text, no cookies, no tokens). Off treats every provider as unverified."); }, storage: config("providers.verifyInContext", true), impact: "live" },

  { id: "managed.connectorName", kind: "text", get label() { return tr("Connector name"); }, get help() { return tr("The name of your CodeMCP connector as it appears in the ChatGPT composer. Required before managed agents can start."); }, storage: { kind: "managed", key: "connectorName", default: "" }, impact: "live", maxLength: 64, check: (v) => validateConnectorName(asString(v)) },
  { id: "managed.connectorAppId", kind: "text", get label() { return tr("Connector app id (optional)"); }, get help() { return tr("An extra way to recognise the connector's chip in ChatGPT. Leave empty if you do not know it."); }, storage: { kind: "managed", key: "connectorAppId", default: "" }, impact: "live", maxLength: 128, check: (v) => validateAppId(asString(v)) },
  { id: "managed.adapter", kind: "select", get label() { return tr("Browser for managed agents"); }, get help() { return tr("Where managed agents open ChatGPT. Sign in there yourself; CodeMCP never signs in for you."); }, storage: { kind: "managed", key: "adapter", default: "integrated" }, impact: "live", options: [{ value: "integrated", get label() { return tr("Integrated Browser (in the editor)"); } }, { value: "installed", get label() { return tr("Installed Chrome profile"); } }] },
  { id: "managed.userDataDir", kind: "text", get label() { return tr("Chrome profile folder"); }, get help() { return tr("The one Chrome profile managed agents use (installed browser only). Empty lets CodeMCP choose. Existing profiles and their sign-ins are not touched by saving this."); }, storage: { kind: "managed", key: "userDataDir", default: "" }, impact: "live", maxLength: 1024, check: (v) => validateProfileFolder(asString(v)) },
  { id: "managed.maxAgents", kind: "number", get label() { return tr("Managed agents running at once"); }, get help() { return tr("How many may run at the same time."); }, storage: { kind: "managed", key: "maxAgents", default: 1 }, impact: "live", min: 1, max: MAX_AGENTS_LIMIT, integer: true },

  { id: "cloudflare.named.originPort", kind: "readonly", get label() { return tr("Named Tunnel origin port"); }, help: "", storage: config("cloudflare.named.originPort", 8788), impact: "live", get legacy() { return tr("No longer used. CodeMCP answers Cloudflare requests inside the gateway; there is no origin port and nothing listens on one."); } },
  { id: "cloudflare.cloudflaredPath", kind: "readonly", get label() { return tr("cloudflared path"); }, help: "", storage: config("cloudflare.cloudflaredPath", ""), impact: "live", get legacy() { return tr("No longer used. CodeMCP connects to Cloudflare itself; nothing is installed or started."); } },
  { id: "cloudflare.cloudflaredSha256", kind: "readonly", get label() { return tr("cloudflared checksum"); }, help: "", storage: config("cloudflare.cloudflaredSha256", ""), impact: "live", get legacy() { return tr("No longer used. CodeMCP connects to Cloudflare itself; nothing is installed or started."); } },
];

export const FIELD_BY_ID: ReadonlyMap<string, FieldDef> = new Map(FIELDS.map((f) => [f.id, f]));

export const FORMS: readonly FormDef[] = [
  {
    id: "connection.openai", get title() { return tr("OpenAI Secure MCP Tunnel"); }, fields: ["openai.enabled", "openai.tunnelId", "openai.apiKey"], confirms: [],
    get description() { return tr("An outbound connection from this machine's gateway to your tunnel. Nothing listens for inbound connections. OAuth is not needed."); },
  },
  {
    id: "connection.named", get title() { return tr("Cloudflare Named Tunnel"); }, confirms: [
      { field: "cloudflare.named.enabled", when: (from, to) => to === true && from !== true, get title() { return tr("Enable the Cloudflare Named Tunnel?"); }, detail: () => tr("A Cloudflare Named Tunnel publishes this machine's CodeMCP endpoint on your public hostname. Only requests carrying a valid Cloudflare Access token for your team and audience are served; read and write tools may be reachable by every caller you allow. Make sure the Access policy is what you intend."), get button() { return tr("Enable Named Tunnel"); } },
    ],
    fields: ["cloudflare.named.token", "cloudflare.named.hostname", "cloudflare.named.authMode", "cloudflare.named.teamDomain", "cloudflare.named.audience", "cloudflare.named.allowedCallers", "cloudflare.named.scopes", "cloudflare.named.allowedOrigins", "cloudflare.named.enabled"],
    get description() { return tr("Token, hostname and who may call, in one place."); },
  },
  {
    id: "telegram.config", get title() { return tr("Telegram bot token"); }, fields: ["telegram.botToken"], confirms: [],
    get description() { return tr("The token of your own Telegram bot. Pairing, accounts and notifications are managed on the other Telegram sections."); },
  },
  { id: "connection.local", get title() { return tr("Local MCP over HTTP"); }, fields: ["localHttp.enabled"], confirms: [], get description() { return tr("Off by default. While on it listens on this machine only, protected by a random bearer token."); } },
  {
    id: "settings.runtimes", get title() { return tr("Runtimes and downloads"); }, confirms: [],
    get description() { return tr("What the eval tool runs on, and how the programs it needs are downloaded. Changes apply right away; the Runtimes & Assets page shows the result."); },
    fields: ["eval.bun.enabled", "eval.bun.releaseChannel", "eval.bun.version", "eval.python.enabled", "eval.python.interpreter", "assets.autoDownload", "assets.updateCheckIntervalHours", "assets.maxCacheSizeMB"],
  },
  {
    id: "settings.terminal", get title() { return tr("Terminal management"); }, confirms: [],
    get description() { return tr("Whether the terminal of a finished command is closed on its own, how many stay, how long, and when a terminal is shown. A terminal only shows a run: closing one never stops it."); },
    fields: ["terminal.cleanup.enabled", "terminal.cleanup.maxCompleted", "terminal.cleanup.successTtlMinutes", "terminal.cleanup.failureTtlMinutes", "terminal.reveal", "terminal.cleanup.onDeactivate"],
  },
  {
    id: "settings.logs", get title() { return tr("Execution logs"); }, confirms: [],
    get description() { return tr("What every command, process, test run and eval cell wrote is kept as a masked log in a private folder, separate from the terminal that shows it. Open one from Operations; one button clears them all. Logs are never given to AI tools."); },
    fields: ["logs.enabled", "logs.autoCleanup", "logs.retentionHours", "logs.logInput"],
  },
  {
    id: "settings.general", get title() { return tr("Security and tools"); }, fields: ["language", "approvals.timeoutSeconds", "ast.downloadGrammars"], confirms: [],
  },
  {
    id: "settings.connections", get title() { return tr("Connection settings"); }, confirms: [
      { field: "cloudflare.named.enabled", when: (from, to) => to === true && from !== true, get title() { return tr("Enable the Cloudflare Named Tunnel?"); }, detail: () => tr("A Cloudflare Named Tunnel publishes this machine's CodeMCP endpoint on your public hostname. Only requests carrying a valid Cloudflare Access token for your team and audience are served; read and write tools may be reachable by every caller you allow. Make sure the Access policy is what you intend."), get button() { return tr("Enable Named Tunnel"); } },
    ],
    fields: ["openai.enabled", "openai.tunnelId", "localHttp.enabled", "cloudflare.named.hostname", "cloudflare.named.authMode", "cloudflare.named.teamDomain", "cloudflare.named.audience", "cloudflare.named.allowedCallers", "cloudflare.named.scopes", "cloudflare.named.allowedOrigins", "cloudflare.named.enabled"],
    get description() { return tr("The tokens and keys are on the Connections page. They are stored in secret storage and cannot be edited here."); },
  },
  {
    id: "settings.browser", get title() { return tr("Browser and sign-in checks"); }, get description() { return tr("Chrome profiles and signed-in sessions are never touched by these settings."); },
    fields: ["browser.backend", "browser.external.enabled", "browser.external.executablePath", "browser.headless", "providers.verifyInContext"],
    confirms: [
      { field: "browser.external.enabled", when: (from, to) => to === true && from !== true, get title() { return tr("Allow CodeMCP to start an installed browser?"); }, detail: () => tr("CodeMCP will start the installed browser you chose when a browser tool or a provider sign-in needs it, using its own profile folder. Nothing is started until you use a browser tool. You can turn this off at any time."), get button() { return tr("Allow installed browser"); } },
      // eslint-disable-next-line no-control-regex
      { field: "browser.external.executablePath", when: (from, to) => typeof to === "string" && to.trim() !== "" && from !== to, get title() { return tr("Allow CodeMCP to start this program?"); }, detail: (to) => tr("CodeMCP will be able to start the program at {0} when installed browsers are on. Only choose a browser you installed yourself.", typeof to === "string" ? to.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300) : ""), get button() { return tr("Use this program"); } },
    ],
  },
  { id: "settings.providers", get title() { return tr("Sign-in checks"); }, get description() { return tr("Signing in is always done by you in the provider's own page; CodeMCP never reads cookies, passwords or page text."); }, fields: ["providers.verifyInContext"], confirms: [] },
  {
    id: "managed.config", get title() { return tr("Managed agents settings"); }, confirms: [],
    get description() { return tr("Turning managed agents on or off, and checking readiness, keep their own confirmations above. Saving here does not start, stop or restart any agent."); },
    fields: ["managed.connectorName", "managed.connectorAppId", "managed.adapter", "managed.userDataDir", "managed.maxAgents"],
  },
  { id: "settings.legacy", get title() { return tr("No longer used"); }, get description() { return tr("These keys are ignored. They are listed so an old settings file is not a mystery; they cannot be changed here."); }, fields: ["cloudflare.named.originPort", "cloudflare.cloudflaredPath", "cloudflare.cloudflaredSha256"], confirms: [] },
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
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return tr("A key or token has no spaces or control characters.");
  if (id === "openai.apiKey") return value.length >= 8 && value.length <= 4096 ? undefined : tr("That does not look like an API key (at least 8 characters).");
  if (id === "telegram.botToken") return TELEGRAM_TOKEN.test(value) ? undefined : tr("That does not look like a Telegram bot token (it looks like 123456:ABC-DEF…).");
  return value.length >= 20 && value.length <= 4096 ? undefined : tr("That does not look like a tunnel token.");
}
