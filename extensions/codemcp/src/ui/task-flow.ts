/**
 * The person's side of a browser chat task and of a provider's sign-in.
 *
 * CodeMCP never sends a prompt to a provider and never reads a reply from a page: the person opens a private chat, copies
 * the prompt, sends it in the provider's own page and pastes the reply back. Every step here is an explicit user action
 * behind a prompt that says what happens, and nothing in this module starts a browser on its own.
 */
import { sanitizeDiagnostic } from "@codemcp/protocol";

export interface FlowUi {
  /** A yes/no Quick Pick with one confirming button (Cancel is the default); true only when the user confirmed. */
  confirm(message: string, detail: string, button: string): Promise<boolean>;
  /** A Quick Pick with several buttons (Cancel is always last); resolves to the chosen button, or undefined when dismissed. */
  choose(message: string, detail: string, buttons: string[]): Promise<string | undefined>;
  /** Asks for the reply text (multi-line paste); undefined when cancelled. */
  paste(title: string, prompt: string): Promise<string | undefined>;
  copy(text: string): Promise<void>;
  info(message: string): void;
  warn(message: string): void;
}

export interface FlowDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  host(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  identity(): string | undefined;
  ui: FlowUi;
}

export interface TaskRef {
  agentId: string;
  provider: string;
  attempt: number;
}

const bool = (o: Record<string, unknown>, k: string): boolean => o[k] === true;
const text = (o: Record<string, unknown>, k: string): string => (typeof o[k] === "string" ? o[k] : "");
const message = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : "request failed");

const MODE_WORDS: Record<string, string> = { "temporary-chat-unpersonalized": "Temporary Chat", "incognito-chat": "Incognito" };

/**
 * Opens a NEW private chat for the task and returns once the person may send: the privacy mode was confirmed in the
 * page, or the person explicitly chose an ordinary chat. Returns false when the person stopped or a sign-in is needed.
 */
export async function openPrivateChat(d: FlowDeps, t: TaskRef): Promise<boolean> {
  const identity = d.identity();
  if (!identity) throw new Error("this window is not attached to the gateway yet");
  let allowRegular = false;
  let chat: Record<string, unknown>;
  try {
    chat = await d.gateway("providers.chat.open", { provider: t.provider, agentId: t.agentId, attempt: t.attempt });
  } catch (e) {
    const why = message(e);
    if (/sign|log ?in/i.test(why)) {
      await d.host("agents.monitor", { identity, report: t.agentId, kind: "awaiting_login" });
      d.ui.warn(`CodeMCP: sign in to the provider first (Browser & Providers, Log in). ${why}`);
    } else {
      d.ui.warn(`CodeMCP: the chat could not be opened. ${why}`);
    }
    return false;
  }
  while (!bool(chat, "readyToSend")) {
    const wanted = MODE_WORDS[text(chat, "modeRequested")] ?? "the provider's private mode";
    const pick = await d.ui.choose(
      `The chat is not in ${wanted} yet`,
      `${text(chat, "needs")}\n\nSwitch the chat to ${wanted} in the browser tab, then choose Re-check. Nothing has been sent.`,
      ["Re-check", "Use an ordinary chat"],
    );
    if (pick === undefined) return false;
    if (pick === "Use an ordinary chat") {
      const ok = await d.ui.confirm(
        "Use an ordinary chat?",
        "An ordinary chat may be saved in the provider's history and used under its own data settings. The task will record that you chose this.",
        "Use ordinary chat",
      );
      if (!ok) continue;
      allowRegular = true;
    }
    try {
      chat = await d.gateway("providers.chat.recheck", { agentId: t.agentId, attempt: t.attempt, allowRegular });
    } catch (e) {
      d.ui.warn(`CodeMCP: the chat could not be checked. ${message(e)}`);
      return false;
    }
  }
  await d.host("agents.monitor", { identity, report: t.agentId, kind: "needs_user_action", chatMode: text(chat, "modeUsed") });
  return true;
}

/** Copies the prompt the person has to send. Only after the chat is ready, and only when the person confirms. */
export async function copyPrompt(d: FlowDeps, t: TaskRef): Promise<boolean> {
  const identity = d.identity();
  if (!identity) throw new Error("this window is not attached to the gateway yet");
  const out = await d.host("agents.monitor", { identity, prompt: t.agentId });
  const p = out["prompt"];
  const prompt = typeof p === "object" && p !== null ? Reflect.get(p, "prompt") : undefined;
  if (typeof prompt !== "string") throw new Error("no prompt is waiting for this task");
  const shown = prompt.length > 600 ? `${prompt.slice(0, 300)}\n… (${prompt.length - 600} characters not shown) …\n${prompt.slice(-300)}` : prompt;
  const ok = await d.ui.confirm(
    "Copy the prompt to the clipboard?",
    `It will leave this machine only when YOU paste and send it in the provider's chat.\n\n${shown}`,
    "Copy prompt",
  );
  if (!ok) return false;
  await d.ui.copy(prompt);
  d.ui.info("CodeMCP: prompt copied. Paste it into the chat, send it yourself, then choose Paste reply.");
  return true;
}

/** Hands the reply back to the task. It is stored as untrusted text with no authority. */
export async function pasteReply(d: FlowDeps, t: TaskRef): Promise<boolean> {
  const identity = d.identity();
  if (!identity) throw new Error("this window is not attached to the gateway yet");
  const reply = await d.ui.paste(`Reply for ${t.agentId}`, "Paste the provider's reply. It is kept as untrusted text: it cannot run tools, edit files or commit.");
  if (reply === undefined || reply.trim() === "") return false;
  await d.host("agents.monitor", { identity, deliver: t.agentId, text: reply });
  return true;
}

/** Closes the chat tabs of tasks that ended, once each. Returns the ids that were handled. */
export async function closeFinishedChats(d: Pick<FlowDeps, "gateway">, rows: { agentId: string; state: string }[], closed: Set<string>): Promise<void> {
  const ended = new Set(["completed", "failed", "cancelled", "interrupted", "provider_blocked", "uncertain"]);
  for (const r of rows) {
    if (!ended.has(r.state) || closed.has(r.agentId)) continue;
    closed.add(r.agentId);
    await d.gateway("providers.chat.closeTask", { agentId: r.agentId }).catch(() => undefined);
  }
}

export interface ProviderRef {
  id: string;
  name: string;
}

/** The person signs in by hand in the tab that opens; nothing here types a credential. */
export async function providerLogin(d: FlowDeps, p: ProviderRef): Promise<void> {
  const ok = await d.ui.confirm(
    `Open ${p.name} to sign in?`,
    `A browser tab opens on ${p.name}. You sign in yourself; CodeMCP never sees or stores your password, cookies or tokens. Choose Done signing in when you are back, then Check.`,
    "Open sign-in tab",
  );
  if (!ok) return;
  await d.gateway("providers.login", { provider: p.id });
}

/** The check reads whether the signed-in composer is visible in your open tab. It reads no page text or cookies. */
/** What the check saw, in words. The reason is one of a fixed set of codes the gateway derives from four booleans. */
const SEEN: Record<string, string> = {
  off_provider_host: "the tab is not on the provider's site yet",
  challenge: "the page is showing a bot check; finish it in the tab",
  login_screen: "the page still shows a sign-in screen",
  no_composer: "the page does not show a signed-in screen yet",
};

function outcome(r: Record<string, unknown>): string {
  if (text(r, "status") === "connected_verified") return "signed in";
  const why = SEEN[text(r, "lastErrorCode")];
  return why ? `not signed in yet: ${why}. The sign-in tab stays open; finish there, then choose Done again.` : text(r, "status").replace(/_/g, " ");
}

export async function providerVerify(d: FlowDeps, p: ProviderRef): Promise<string> {
  const r = await d.gateway("providers.verify", { provider: p.id });
  return outcome(r);
}

export async function providerDone(d: FlowDeps, p: ProviderRef): Promise<string> {
  const r = await d.gateway("providers.finish", { provider: p.id });
  return outcome(r);
}

export async function providerDisconnect(d: FlowDeps, p: ProviderRef): Promise<void> {
  const ok = await d.ui.confirm(`Disconnect ${p.name}?`, "CodeMCP forgets that you are connected and closes its tabs. Your account is not signed out of the provider's site in your own browser.", "Disconnect");
  if (ok) await d.gateway("providers.disconnect", { provider: p.id });
}

export async function providerForget(d: FlowDeps, p: ProviderRef): Promise<void> {
  const ok = await d.ui.confirm(`Forget ${p.name} sign-in data?`, "Deletes the sign-in profile CodeMCP kept for this provider (only used with an installed browser you chose). You will have to sign in again.", "Forget");
  if (ok) await d.gateway("providers.forget", { provider: p.id });
}
