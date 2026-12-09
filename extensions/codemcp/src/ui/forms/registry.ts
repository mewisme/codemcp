// The allowlist of editable forms. Everything a form can touch is declared here, in trusted code: which VS Code setting or
// which secret a field stands for, what values it accepts, and which changes need a confirmation. The page only ever sees
// field ids; it cannot name a setting key, a secret, a command or a gateway method. Pure data and checks (no `vscode`), so
// the decoder, the host and the tests share it.
import { validateAppId, validateConnectorName, validateProfileFolder } from "../managed-flow.js";
import { MAX_AGENTS_LIMIT } from "../managed.js";
import type { FieldKind, FieldOption, FieldValue, Impact } from "./types.js";

export const FORM_SCHEMA_VERSION = 1;

export type SecretId = "openai.apiKey" | "cloudflare.named.token";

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

const asString = (v: FieldValue): string => (typeof v === "string" ? v : "");
const asList = (v: FieldValue): string[] => (Array.isArray(v) ? v : []);

const config = (key: string, def: FieldValue, machine = true): Storage => ({ kind: "config", key, machine, default: def });

export const FIELDS: readonly FieldDef[] = [
  { id: "approvals.timeoutSeconds", kind: "number", label: "Approval timeout (seconds)", help: "How long an approval prompt may stay unanswered before it counts as a denial. Applies when the gateway next starts.", storage: config("approvals.timeoutSeconds", 120), impact: "restart", min: 10, max: 600, integer: true },
  { id: "ast.downloadGrammars", kind: "boolean", label: "Allow structural-search grammar downloads", help: "Let less common language grammars be downloaded from the pinned release when an agent asks and you approve. Only the module is requested; no project data is sent. Turn off to stay offline.", storage: config("ast.downloadGrammars", true), impact: "live" },

  { id: "openai.enabled", kind: "boolean", label: "Connect the OpenAI Secure MCP Tunnel", help: "Needs the tunnel ID and an API key. The connection is outbound only.", storage: config("openai.enabled", false, false), impact: "reconnect" },
  { id: "openai.tunnelId", kind: "text", label: "Tunnel ID", help: "The ID of your OpenAI Secure MCP Tunnel. Not secret.", storage: config("openai.tunnelId", ""), impact: "reconnect", maxLength: 128, placeholder: "tunnel id", check: (v) => (asString(v) === "" || TUNNEL_ID.test(asString(v)) ? undefined : "Use 1-128 letters, digits, '_' or '-'.") },
  { id: "openai.apiKey", kind: "secret", label: "API key", help: "Kept in the editor's secret storage. It is never shown again, written to settings or logged. Leave empty to keep the stored key.", storage: { kind: "secret", secret: "openai.apiKey" }, impact: "reconnect", maxLength: 4096 },

  { id: "localHttp.enabled", kind: "boolean", label: "Local MCP over HTTP", help: "A loopback-only endpoint protected by a random bearer token, for local MCP clients. Off means no listening socket and no token. Tunnels and OAuth do not need it.", storage: config("localHttp.enabled", false), impact: "live" },

  { id: "cloudflare.named.enabled", kind: "boolean", label: "Connect the Cloudflare Named Tunnel", help: "The gateway connects to Cloudflare itself: no cloudflared and no local port. Needs the tunnel token and hostname, and in Access mode the Access settings.", storage: config("cloudflare.named.enabled", false), impact: "reconnect" },
  { id: "cloudflare.named.token", kind: "secret", label: "Tunnel token", help: "The run token of your Named Tunnel. Kept in the editor's secret storage and sent only to the local gateway. It is never shown again. Leave empty to keep the stored token.", storage: { kind: "secret", secret: "cloudflare.named.token" }, impact: "reconnect", maxLength: 4096 },
  { id: "cloudflare.named.hostname", kind: "text", label: "Public hostname", help: "The hostname of the public route, for example mcp.example.com. Add a public hostname route for this tunnel in the Cloudflare Dashboard with exactly this hostname.", storage: config("cloudflare.named.hostname", ""), impact: "reconnect", maxLength: 253, placeholder: "mcp.example.com", check: (v) => (asString(v).trim() === "" || HOSTNAME.test(asString(v).trim()) ? undefined : "Enter a hostname only, such as mcp.example.com (no https://, path or port).") },
  { id: "cloudflare.named.authMode", kind: "select", label: "Who may call", help: "Access: Cloudflare Access verifies every caller. OAuth: the OAuth sign-in served by CodeMCP (needs OAuth on and the same hostname as its public URL). Changing this is never done for you.", storage: config("cloudflare.named.authMode", "access"), impact: "reconnect", options: [{ value: "access", label: "Cloudflare Access" }, { value: "oauth", label: "OAuth" }] },
  { id: "cloudflare.named.teamDomain", kind: "text", label: "Access team domain", help: "Your Cloudflare Access team domain, <team>.cloudflareaccess.com.", storage: config("cloudflare.named.teamDomain", ""), impact: "reconnect", maxLength: 253, placeholder: "team.cloudflareaccess.com", showWhen: { field: "cloudflare.named.authMode", equals: "access" }, check: (v) => (asString(v).trim() === "" || TEAM_DOMAIN.test(asString(v).trim()) ? undefined : "Use <team>.cloudflareaccess.com.") },
  { id: "cloudflare.named.audience", kind: "text", label: "Access audience (AUD)", help: "The audience tag of the Access application that protects the hostname.", storage: config("cloudflare.named.audience", ""), impact: "reconnect", maxLength: 200, showWhen: { field: "cloudflare.named.authMode", equals: "access" }, check: (v) => (asString(v).trim() === "" || AUDIENCE.test(asString(v).trim()) ? undefined : "Use letters, digits, '.', '_' or '-' only.") },
  { id: "cloudflare.named.allowedCallers", kind: "tags", label: "Allowed callers", help: "Emails or service-token client IDs allowed to call tools. Access alone is not authorization: an empty list denies everyone. One per line.", storage: config("cloudflare.named.allowedCallers", []), impact: "reconnect", maxItems: 100, maxLength: 200, showWhen: { field: "cloudflare.named.authMode", equals: "access" }, check: (v) => (asList(v).every((x) => CALLER.test(x)) ? undefined : "Callers cannot contain spaces or control characters.") },
  { id: "cloudflare.named.scopes", kind: "multiselect", label: "Tool categories exposed", help: "Which kinds of tools callers may use through the Named Tunnel. Writes and commands still ask you first.", storage: config("cloudflare.named.scopes", ["read"]), impact: "reconnect", options: SCOPES.map((s) => ({ value: s, label: s })), showWhen: { field: "cloudflare.named.authMode", equals: "access" } },
  { id: "cloudflare.named.allowedOrigins", kind: "tags", label: "Allowed browser origins", help: "Browser origins (https://…) allowed to call the tunnel, besides its own hostname. One per line.", storage: config("cloudflare.named.allowedOrigins", []), impact: "reconnect", maxItems: 50, maxLength: 260, check: (v) => (asList(v).every((x) => ORIGIN.test(x)) ? undefined : "Each origin must look like https://example.com (no path).") },

  { id: "browser.backend", kind: "select", label: "Browser backend", help: "Which browser CodeMCP browser tools and provider sign-in use. There is no automatic fallback between the two.", storage: config("browser.backend", "integrated"), impact: "live", options: [{ value: "integrated", label: "Integrated Browser (in the editor)" }, { value: "external", label: "Installed browser" }] },
  { id: "browser.external.enabled", kind: "boolean", label: "Allow an installed browser", help: "Allow CodeMCP to start the installed browser chosen below. Off by default; nothing is started while this is off.", storage: config("browser.external.enabled", false), impact: "live" },
  { id: "browser.external.executablePath", kind: "text", label: "Installed browser program", help: "The full path of the browser program CodeMCP may start. “Choose installed browser…” picks one that passed a DevTools probe.", storage: config("browser.external.executablePath", ""), impact: "live", maxLength: 1024, placeholder: "full path to the browser program", check: (v) => { const s = asString(v).trim(); return s === "" || (noControl(s) && (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith("/") || s.startsWith("\\\\")) && !/(^|[\\/])\.\.([\\/]|$)/.test(s)) ? undefined : "Enter the full path of the program (absolute, without “..”)."; } },
  { id: "browser.headless", kind: "boolean", label: "Run the installed browser without a window", help: "For tests and servers. Interactive sign-in needs a visible window.", storage: config("browser.headless", false), impact: "live" },
  { id: "providers.verifyInContext", kind: "boolean", label: "Check chat sign-in inside my open tab", help: "Let “Check” read, inside your own open sign-in tab, only whether the signed-in chat composer is visible (four yes/no facts: no page text, no cookies, no tokens). Off treats every provider as unverified.", storage: config("providers.verifyInContext", true), impact: "live" },

  { id: "managed.connectorName", kind: "text", label: "Connector name", help: "The name of your CodeMCP connector as it appears in the ChatGPT composer. Required before managed agents can start.", storage: { kind: "managed", key: "connectorName", default: "" }, impact: "live", maxLength: 64, check: (v) => validateConnectorName(asString(v)) },
  { id: "managed.connectorAppId", kind: "text", label: "Connector app id (optional)", help: "An extra way to recognise the connector's chip in ChatGPT. Leave empty if you do not know it.", storage: { kind: "managed", key: "connectorAppId", default: "" }, impact: "live", maxLength: 128, check: (v) => validateAppId(asString(v)) },
  { id: "managed.adapter", kind: "select", label: "Browser for managed agents", help: "Where managed agents open ChatGPT. Sign in there yourself; CodeMCP never signs in for you.", storage: { kind: "managed", key: "adapter", default: "integrated" }, impact: "live", options: [{ value: "integrated", label: "Integrated Browser (in the editor)" }, { value: "installed", label: "Installed Chrome profile" }] },
  { id: "managed.userDataDir", kind: "text", label: "Chrome profile folder", help: "The one Chrome profile managed agents use (installed browser only). Empty lets CodeMCP choose. Existing profiles and their sign-ins are not touched by saving this.", storage: { kind: "managed", key: "userDataDir", default: "" }, impact: "live", maxLength: 1024, check: (v) => validateProfileFolder(asString(v)) },
  { id: "managed.maxAgents", kind: "number", label: "Managed agents running at once", help: "How many may run at the same time.", storage: { kind: "managed", key: "maxAgents", default: 1 }, impact: "live", min: 1, max: MAX_AGENTS_LIMIT, integer: true },

  { id: "cloudflare.named.originPort", kind: "readonly", label: "Named Tunnel origin port", help: "", storage: config("cloudflare.named.originPort", 8788), impact: "live", legacy: "No longer used. CodeMCP answers Cloudflare requests inside the gateway; there is no origin port and nothing listens on one." },
  { id: "cloudflare.cloudflaredPath", kind: "readonly", label: "cloudflared path", help: "", storage: config("cloudflare.cloudflaredPath", ""), impact: "live", legacy: "No longer used. CodeMCP connects to Cloudflare itself; nothing is installed or started." },
  { id: "cloudflare.cloudflaredSha256", kind: "readonly", label: "cloudflared checksum", help: "", storage: config("cloudflare.cloudflaredSha256", ""), impact: "live", legacy: "No longer used. CodeMCP connects to Cloudflare itself; nothing is installed or started." },
];

export const FIELD_BY_ID: ReadonlyMap<string, FieldDef> = new Map(FIELDS.map((f) => [f.id, f]));

export const FORMS: readonly FormDef[] = [
  {
    id: "connection.openai", title: "OpenAI Secure MCP Tunnel", fields: ["openai.enabled", "openai.tunnelId", "openai.apiKey"], confirms: [],
    description: "An outbound connection from this machine's gateway to your tunnel. Nothing listens for inbound connections. OAuth is not needed.",
  },
  {
    id: "connection.named", title: "Cloudflare Named Tunnel", confirms: [
      { field: "cloudflare.named.enabled", when: (from, to) => to === true && from !== true, title: "Enable the Cloudflare Named Tunnel?", detail: () => "A Cloudflare Named Tunnel publishes this machine's CodeMCP endpoint on your public hostname. Only requests carrying a valid Cloudflare Access token for your team and audience are served; read and write tools may be reachable by every caller you allow. Make sure the Access policy is what you intend.", button: "Enable Named Tunnel" },
    ],
    fields: ["cloudflare.named.token", "cloudflare.named.hostname", "cloudflare.named.authMode", "cloudflare.named.teamDomain", "cloudflare.named.audience", "cloudflare.named.allowedCallers", "cloudflare.named.scopes", "cloudflare.named.allowedOrigins", "cloudflare.named.enabled"],
    description: "Token, hostname and who may call, in one place.",
  },
  { id: "connection.local", title: "Local MCP over HTTP", fields: ["localHttp.enabled"], confirms: [], description: "Off by default. While on it listens on this machine only, protected by a random bearer token." },
  {
    id: "settings.general", title: "Security and tools", fields: ["approvals.timeoutSeconds", "ast.downloadGrammars"], confirms: [],
  },
  {
    id: "settings.connections", title: "Connection settings", confirms: [
      { field: "cloudflare.named.enabled", when: (from, to) => to === true && from !== true, title: "Enable the Cloudflare Named Tunnel?", detail: () => "A Cloudflare Named Tunnel publishes this machine's CodeMCP endpoint on your public hostname. Only requests carrying a valid Cloudflare Access token for your team and audience are served; read and write tools may be reachable by every caller you allow. Make sure the Access policy is what you intend.", button: "Enable Named Tunnel" },
    ],
    fields: ["openai.enabled", "openai.tunnelId", "localHttp.enabled", "cloudflare.named.hostname", "cloudflare.named.authMode", "cloudflare.named.teamDomain", "cloudflare.named.audience", "cloudflare.named.allowedCallers", "cloudflare.named.scopes", "cloudflare.named.allowedOrigins", "cloudflare.named.enabled"],
    description: "The tokens and keys are on the Connections page. They are stored in secret storage and cannot be edited here.",
  },
  {
    id: "settings.browser", title: "Browser and sign-in checks", description: "Chrome profiles and signed-in sessions are never touched by these settings.",
    fields: ["browser.backend", "browser.external.enabled", "browser.external.executablePath", "browser.headless", "providers.verifyInContext"],
    confirms: [
      { field: "browser.external.enabled", when: (from, to) => to === true && from !== true, title: "Allow CodeMCP to start an installed browser?", detail: () => "CodeMCP will start the installed browser you chose when a browser tool or a provider sign-in needs it, using its own profile folder. Nothing is started until you use a browser tool. You can turn this off at any time.", button: "Allow installed browser" },
      // eslint-disable-next-line no-control-regex
      { field: "browser.external.executablePath", when: (from, to) => typeof to === "string" && to.trim() !== "" && from !== to, title: "Allow CodeMCP to start this program?", detail: (to) => `CodeMCP will be able to start the program at ${typeof to === "string" ? to.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300) : ""} when installed browsers are on. Only choose a browser you installed yourself.`, button: "Use this program" },
    ],
  },
  { id: "settings.providers", title: "Sign-in checks", description: "Signing in is always done by you in the provider's own page; CodeMCP never reads cookies, passwords or page text.", fields: ["providers.verifyInContext"], confirms: [] },
  {
    id: "managed.config", title: "Managed agents settings", confirms: [],
    description: "Turning managed agents on or off, and checking readiness, keep their own confirmations above. Saving here does not start, stop or restart any agent.",
    fields: ["managed.connectorName", "managed.connectorAppId", "managed.adapter", "managed.userDataDir", "managed.maxAgents"],
  },
  { id: "settings.legacy", title: "No longer used", description: "These keys are ignored. They are listed so an old settings file is not a mystery; they cannot be changed here.", fields: ["cloudflare.named.originPort", "cloudflare.cloudflaredPath", "cloudflare.cloudflaredSha256"], confirms: [] },
];

export const FORM_BY_ID: ReadonlyMap<string, FormDef> = new Map(FORMS.map((f) => [f.id, f]));
export const isFormId = (v: unknown): v is string => typeof v === "string" && FORM_BY_ID.has(v);

/** The fields of a form, in the form's order. */
export function fieldsOf(form: FormDef): FieldDef[] {
  return form.fields.flatMap((id) => { const f = FIELD_BY_ID.get(id); return f ? [f] : []; });
}

/** Writable fields keep their manifest key; used by the coverage test and by the host. */
export const configKeyOf = (f: FieldDef): string | undefined => (f.storage.kind === "config" ? `codemcp.${f.storage.key}` : undefined);

export const SECRET_REMOVE_BUTTON = "Remove";

/** What each secret's value must look like (checked in the host before anything is stored). */
export function checkSecret(id: SecretId, value: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return "A key or token has no spaces or control characters.";
  if (id === "openai.apiKey") return value.length >= 8 && value.length <= 4096 ? undefined : "That does not look like an API key (at least 8 characters).";
  return value.length >= 20 && value.length <= 4096 ? undefined : "That does not look like a tunnel token.";
}
