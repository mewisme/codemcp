// All user-facing wording of the sidebar and the Control Center, in one place so it can be reviewed and tested. State words are
// short and say what is true now; the long explanations live on detail pages. Provider and task text from outside is never
// mixed into these strings except through `plain`. Wording is produced by functions, never by import-time constants, so it is
// translated once the language is known.
import { tr } from "../../i18n.js";

export function providerName(id: string): string {
  if (id === "chatgpt-web") return tr("ChatGPT Web");
  if (id === "claude-chat") return tr("Claude Chat");
  return plain(id, 40);
}

/** The private-mode wording, or undefined for a mode this table does not know. */
export function modeWord(id: string): string | undefined {
  switch (id) {
    case "temporary-chat-unpersonalized": return tr("Temporary Chat");
    case "incognito-chat": return tr("Incognito");
    case "regular": return tr("Ordinary chat (the provider keeps its history)");
    case "none": return tr("Private mode not confirmed");
    default: return undefined;
  }
}

/** The suffix the development-only connection title carries; stripped where the title is shown in a short list. */
export const devOnlySuffix = (): string => tr(" (development only)");

export const manualChatNote = (): string => tr("CodeMCP does not send messages for you. For each chat task you open the provider's chat, send the prompt yourself and paste the reply back.");
export const manualChatSteps = (): string[] => [
  tr("Open chat: CodeMCP opens a new private chat in your browser and checks that Temporary Chat or Incognito is on."),
  tr("Copy prompt: the task's prompt goes to your clipboard. Nothing is sent."),
  tr("You send the prompt in the provider's own page."),
  tr("Paste reply: you hand the reply text back. It is shown as untrusted text and can never run tools, edit files or commit."),
];

export const loginExplainer = (): { term: string; text: string }[] => [
  { term: tr("Log in"), text: tr("Opens the provider's sign-in page in your browser. You sign in yourself, including any code or passkey.") },
  { term: tr("Done signing in"), text: tr("Tell CodeMCP you finished. It then checks inside your own signed-in tab; it never reads cookies or page text.") },
  { term: tr("Check sign-in"), text: tr("Checks again later. Until a check succeeds the state stays Not verified.") },
  { term: tr("Disconnect"), text: tr("Closes the browser session. Your saved sign-in stays in the profile.") },
  { term: tr("Forget"), text: tr("Deletes the saved sign-in data of this provider from the CodeMCP profile.") },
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
  if (s < 45) return tr("just now");
  if (s < 3600) return tr("{0}m ago", Math.max(1, Math.round(s / 60)));
  if (s < 86400) return tr("{0}h ago", Math.floor(s / 3600));
  return tr("{0}d ago", Math.floor(s / 86400));
}

/** "3m": the same coarse age without "ago", for "waiting 3m". */
export function agoBare(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 45) return tr("just now");
  if (s < 3600) return tr("{0}m", Math.max(1, Math.round(s / 60)));
  if (s < 86400) return tr("{0}h", Math.floor(s / 3600));
  return tr("{0}d", Math.floor(s / 86400));
}

/** A length of time. Running work is shown coarsely (it would otherwise change on every refresh); finished work exactly. */
export function span(ms: number, running: boolean): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (running) {
    if (s < 60) return tr("under 1 min");
    if (s < 3600) return tr("{0} min", Math.floor(s / 60));
    return tr("{0} h {1} min", Math.floor(s / 3600), Math.floor((s % 3600) / 60));
  }
  if (ms < 1000) return tr("{0} ms", Math.max(0, Math.floor(ms)));
  if (s < 60) return tr("{0} s", s);
  if (s < 3600) return tr("{0} min {1} s", Math.floor(s / 60), s % 60);
  return tr("{0} h {1} min", Math.floor(s / 3600), Math.floor((s % 3600) / 60));
}

/** The words every page uses for the five things people confuse. */
export const vocabulary = (): { term: string; text: string }[] => [
  { term: tr("CodeMCP"), text: tr("This extension and its runtime: the gateway, the workspace host and this window.") },
  { term: tr("MCP client"), text: tr("The program that calls CodeMCP's tools (an AI assistant, an IDE, a script). It is the caller you see in operations and approvals.") },
  { term: tr("Provider"), text: tr("An external chat service you sign in to yourself (ChatGPT Web, Claude Chat).") },
  { term: tr("Chat task"), text: tr("A workflow where a person sends each prompt in a provider's chat and hands the reply back.") },
  { term: tr("Browser"), text: tr("A runtime adapter CodeMCP drives for browser tools: the editor's Integrated Browser, or an installed browser you turned on.") },
];

/** UI wording for known gateway/runtime states. Never display raw protocol snake_case
 * as English UI in Vietnamese; an unknown future state remains visible verbatim. */
export function integrationStateWord(state: string): string {
  switch (state) {
    case "available": return tr("Available");
    case "unavailable": case "unsupported": return tr("Unavailable");
    case "disabled": return tr("Off");
    case "requires_user_action": return tr("Needs your action");
    case "not_configured": return tr("Not configured");
    case "ready": return tr("Ready");
    case "running": return tr("Running");
    case "starting": return tr("Starting…");
    case "stopped": return tr("Stopped");
    case "connected": return tr("Connected");
    case "connecting": return tr("Connecting…");
    case "reconnecting": case "retrying": return tr("Reconnecting…");
    case "failed": return tr("Failed");
    case "auth_failed": return tr("Token refused");
    case "waiting_for_remote_config": return tr("Waiting for remote configuration");
    case "stopping": return tr("Stopping");
    case "not_tested": return tr("Not tested in this window");
    case "unknown": return tr("Unknown");
    case "error": return tr("Error");
    default: return plain(state.replace(/_/g, " "), 80);
  }
}

/** The operation kind as a word, or undefined for a kind this table does not know. */
function knownKind(k: string): string | undefined {
  switch (k) {
    case "call": return tr("Tool call");
    case "process": return tr("Process");
    case "test": return tr("Test run");
    case "debug": return tr("Debug session");
    case "browser": return tr("Browser session");
    case "chat_task": return tr("Chat task");
    case "eval_kernel": return tr("Code kernel");
    case "eval_cell": return tr("Code cell");
    case "asset": return tr("Program download");
    case "managed_agent": return tr("Managed agent");
    default: return undefined;
  }
}
export const kindWord = knownKind;
export const kindLabel = (k: string): string => knownKind(k) ?? plain(k, 24);

function knownState(s: string): string | undefined {
  switch (s) {
    case "pending": return tr("Waiting to start");
    case "running": return tr("Running");
    case "cancel_requested": return tr("Stop requested");
    case "terminating": return tr("Stopping");
    case "completed": return tr("Completed");
    case "failed": return tr("Failed");
    case "cancelled": return tr("Stopped");
    case "unknown": return tr("Outcome unknown");
    case "reconciled": return tr("Reconciled");
    default: return undefined;
  }
}
export const stateLabel = (s: string): string => knownState(s) ?? plain(s, 24);

function knownIngress(i: string): string | undefined {
  switch (i) {
    case "http": return tr("Local MCP");
    case "openai-tunnel": return tr("OpenAI tunnel");
    case "cloudflare-named": return tr("Cloudflare named tunnel");
    case "cloudflare-quick": return tr("Cloudflare quick tunnel");
    case "local": return tr("This editor");
    case "unknown": return tr("Not known");
    default: return undefined;
  }
}
export const ingressLabel = (i: string): string => knownIngress(i) ?? plain(i, 30);

/** Capability categories in the order every permission table shows them. */
export const CATEGORIES = ["read", "write", "execute", "network", "control"] as const;
export function categoryWord(c: string): string {
  switch (c) {
    case "read": return tr("Read");
    case "write": return tr("Write");
    case "execute": return tr("Execute");
    case "network": return tr("Network");
    case "control": return tr("Control");
    default: return c;
  }
}
export function categoryHelp(c: string): string {
  switch (c) {
    case "read": return tr("Read and search files, Git state and diagnostics.");
    case "write": return tr("Edit, create, rename or delete files; commit.");
    case "execute": return tr("Run commands, tests and debug sessions.");
    case "network": return tr("Use the web and the browser.");
    case "control": return tr("Change CodeMCP's own state, such as starting chat tasks.");
    default: return "";
  }
}
/** What a permission value means in words, with the icon that goes with it (never colour alone). */
export function verdictWord(v: string): { word: string; icon: string } | undefined {
  switch (v) {
    case "allow": return { word: tr("Allow"), icon: "pass" };
    case "deny": return { word: tr("Deny"), icon: "circle-slash" };
    case "ask": return { word: tr("Ask"), icon: "question" };
    case "auto": return { word: tr("Auto"), icon: "zap" };
    default: return undefined;
  }
}

/** The preset names and meanings used when the gateway has not (yet) said. */
export const modeFallbacks = (): Record<string, { label: string; text: string }> => ({
  read_only: { label: tr("Read Only"), text: tr("MCP clients can read and search. Anything that changes something is refused.") },
  ask: { label: tr("Ask for Approval"), text: tr("Reads run. Every change, command, web action and control asks you first.") },
  auto_execute: { label: tr("Auto Execute"), text: tr("Commands and test runs start without asking. Edits, web actions and control still ask.") },
  trusted_workspace: { label: tr("Trusted Workspace"), text: tr("Reads, edits, commands and test runs start without asking. Web actions and control still ask.") },
  full_control: { label: tr("Full Control"), text: tr("Nothing asks first: edits, commands, web actions and control all run.") },
});

export const fullControlWarning = (): string => tr("Full Control removes the approval prompts for everything an MCP client is already allowed to do in this workspace: editing and deleting files, running commands, using the web and changing CodeMCP's state. Sign-in, connection scopes and Workspace Trust still apply.");