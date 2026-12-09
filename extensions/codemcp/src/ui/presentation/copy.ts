// All user-facing wording of the sidebar and the Control Center, in one place so it can be reviewed and tested. State words are
// short and say what is true now; the long explanations live on detail pages. Provider and task text from outside is never
// mixed into these strings except through `plain`.

export const PROVIDER_NAMES: Record<string, string> = { "chatgpt-web": "ChatGPT Web", "claude-chat": "Claude Chat" };
export const providerName = (id: string): string => PROVIDER_NAMES[id] ?? plain(id, 40);

export const MODE_WORDS: Record<string, string> = {
  "temporary-chat-unpersonalized": "Temporary Chat",
  "incognito-chat": "Incognito",
  regular: "Ordinary chat (the provider keeps its history)",
  none: "Private mode not confirmed",
};

export const MANUAL_CHAT_NOTE = "CodeMCP does not send messages for you. For each chat task you open the provider's chat, send the prompt yourself and paste the reply back.";
export const MANUAL_CHAT_STEPS = [
  "Open chat: CodeMCP opens a new private chat in your browser and checks that Temporary Chat or Incognito is on.",
  "Copy prompt: the task's prompt goes to your clipboard. Nothing is sent.",
  "You send the prompt in the provider's own page.",
  "Paste reply: you hand the reply text back. It is shown as untrusted text and can never run tools, edit files or commit.",
];

export const LOGIN_EXPLAINER = [
  { term: "Log in", text: "Opens the provider's sign-in page in your browser. You sign in yourself, including any code or passkey." },
  { term: "Done signing in", text: "Tell CodeMCP you finished. It then checks inside your own signed-in tab; it never reads cookies or page text." },
  { term: "Check sign-in", text: "Checks again later. Until a check succeeds the state stays Not verified." },
  { term: "Disconnect", text: "Closes the browser session. Your saved sign-in stays in the profile." },
  { term: "Forget", text: "Deletes the saved sign-in data of this provider from the CodeMCP profile." },
];

/** Removes control characters and collapses whitespace; the result is safe to place in a label. Never cuts a grapheme. */
export function plain(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  return truncate(flat, max);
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
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** A length of time. Running work is shown coarsely (it would otherwise change on every refresh); finished work exactly. */
export function span(ms: number, running: boolean): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (running) {
    if (s < 60) return "under 1 min";
    if (s < 3600) return `${Math.floor(s / 60)} min`;
    return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  }
  if (s < 1) return "under 1 s";
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/** The words every page uses for the five things people confuse. */
export const VOCABULARY = [
  { term: "CodeMCP", text: "This extension and its runtime: the gateway, the workspace host and this window." },
  { term: "MCP client", text: "The program that calls CodeMCP's tools (an AI assistant, an IDE, a script). It is the caller you see in operations and approvals." },
  { term: "Provider", text: "An external chat service you sign in to yourself (ChatGPT Web, Claude Chat)." },
  { term: "Chat task", text: "A workflow where a person sends each prompt in a provider's chat and hands the reply back." },
  { term: "Browser", text: "A runtime adapter CodeMCP drives for browser tools: the editor's Integrated Browser, or an installed browser you turned on." },
];

export const OPERATION_KINDS: Record<string, string> = { call: "Tool call", process: "Process", test: "Test run", debug: "Debug session", browser: "Browser session", chat_task: "Chat task", managed_agent: "Managed agent" };
export const kindLabel = (k: string): string => OPERATION_KINDS[k] ?? plain(k, 24);

export const OPERATION_STATES: Record<string, string> = {
  pending: "Waiting to start", running: "Running", cancel_requested: "Stop requested", terminating: "Stopping",
  completed: "Completed", failed: "Failed", cancelled: "Stopped", unknown: "Outcome unknown", reconciled: "Reconciled",
};
export const stateLabel = (s: string): string => OPERATION_STATES[s] ?? plain(s, 24);

export const INGRESS_LABELS: Record<string, string> = {
  http: "Local MCP", "openai-tunnel": "OpenAI tunnel", "cloudflare-named": "Cloudflare named tunnel", "cloudflare-quick": "Cloudflare quick tunnel", local: "This editor", unknown: "Not known",
};
export const ingressLabel = (i: string): string => INGRESS_LABELS[i] ?? plain(i, 30);

/** Capability categories in the order every permission table shows them. */
export const CATEGORIES = ["read", "write", "execute", "network", "control"] as const;
export const CATEGORY_WORDS: Record<string, string> = { read: "Read", write: "Write", execute: "Execute", network: "Network", control: "Control" };
export const CATEGORY_HELP: Record<string, string> = {
  read: "Read and search files, Git state and diagnostics.",
  write: "Edit, create, rename or delete files; commit.",
  execute: "Run commands, tests and debug sessions.",
  network: "Use the web and the browser.",
  control: "Change CodeMCP's own state, such as starting chat tasks.",
};
/** What a permission value means in words, with the icon that goes with it (never colour alone). */
export const VERDICTS: Record<string, { word: string; icon: string }> = {
  allow: { word: "Allow", icon: "pass" }, deny: { word: "Deny", icon: "circle-slash" }, ask: { word: "Ask", icon: "question" }, auto: { word: "Auto", icon: "zap" },
};

/** The preset names and meanings used when the gateway has not (yet) said. */
export const MODE_FALLBACK: Record<string, { label: string; text: string }> = {
  read_only: { label: "Read Only", text: "MCP clients can read and search. Anything that changes something is refused." },
  ask: { label: "Ask for Approval", text: "Reads run. Every change, command, web action and control asks you first." },
  auto_execute: { label: "Auto Execute", text: "Commands and test runs start without asking. Edits, web actions and control still ask." },
  trusted_workspace: { label: "Trusted Workspace", text: "Reads, edits, commands and test runs start without asking. Web actions and control still ask." },
  full_control: { label: "Full Control", text: "Nothing asks first: edits, commands, web actions and control all run." },
};

export const FULL_CONTROL_WARNING = "Full Control removes the approval prompts for everything an MCP client is already allowed to do in this workspace: editing and deleting files, running commands, using the web and changing CodeMCP's state. Sign-in, connection scopes and Workspace Trust still apply.";
