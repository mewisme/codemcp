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
