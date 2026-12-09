/**
 * The person's side of a browser chat task and of a provider's sign-in.
 *
 * CodeMCP never sends a prompt to a provider and never reads a reply from a page: the person opens a private chat, copies
 * the prompt, sends it in the provider's own page and pastes the reply back. Every step here is an explicit user action
 * behind a prompt that says what happens, and nothing in this module starts a browser on its own.
 */
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { tr } from "../i18n.js";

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
const message = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : tr("request failed"));

const modeWord = (mode: string): string | undefined => (mode === "temporary-chat-unpersonalized" ? tr("Temporary Chat") : mode === "incognito-chat" ? tr("Incognito") : undefined);

/**
 * Opens a NEW private chat for the task and returns once the person may send: the privacy mode was confirmed in the
 * page, or the person explicitly chose an ordinary chat. Returns false when the person stopped or a sign-in is needed.
 */
export async function openPrivateChat(d: FlowDeps, t: TaskRef): Promise<boolean> {
  const identity = d.identity();
  if (!identity) throw new Error(tr("this window is not attached to the gateway yet"));
  let allowRegular = false;
  let chat: Record<string, unknown>;
  try {
    chat = await d.gateway("providers.chat.open", { provider: t.provider, agentId: t.agentId, attempt: t.attempt });
  } catch (e) {
    const why = message(e);
    if (/sign|log ?in/i.test(why)) {
      await d.host("agents.monitor", { identity, report: t.agentId, kind: "awaiting_login" });
      d.ui.warn(tr("CodeMCP: sign in to the provider first (Browser & Providers, Log in). {0}", why));
    } else {
      d.ui.warn(tr("CodeMCP: the chat could not be opened. {0}", why));
    }
    return false;
  }
  while (!bool(chat, "readyToSend")) {
    const wanted = modeWord(text(chat, "modeRequested")) ?? tr("the provider's private mode");
    const recheck = tr("Re-check");
    const ordinary = tr("Use an ordinary chat");
    const pick = await d.ui.choose(
      tr("The chat is not in {0} yet", wanted),
      `${text(chat, "needs")}\n\n${tr("Switch the chat to {0} in the browser tab, then choose Re-check. Nothing has been sent.", wanted)}`,
      [recheck, ordinary],
    );
    if (pick === undefined) return false;
    if (pick === ordinary) {
      const ok = await d.ui.confirm(
        tr("Use an ordinary chat?"),
        tr("An ordinary chat may be saved in the provider's history and used under its own data settings. The task will record that you chose this."),
        tr("Use ordinary chat"),
      );
      if (!ok) continue;
      allowRegular = true;
    }
    try {
      chat = await d.gateway("providers.chat.recheck", { agentId: t.agentId, attempt: t.attempt, allowRegular });
    } catch (e) {
      d.ui.warn(tr("CodeMCP: the chat could not be checked. {0}", message(e)));
      return false;
    }
  }
  await d.host("agents.monitor", { identity, report: t.agentId, kind: "needs_user_action", chatMode: text(chat, "modeUsed") });
  return true;
}

/** Copies the prompt the person has to send. Only after the chat is ready, and only when the person confirms. */
export async function copyPrompt(d: FlowDeps, t: TaskRef): Promise<boolean> {
  const identity = d.identity();
  if (!identity) throw new Error(tr("this window is not attached to the gateway yet"));
  const out = await d.host("agents.monitor", { identity, prompt: t.agentId });
  const p = out["prompt"];
  const prompt = typeof p === "object" && p !== null ? Reflect.get(p, "prompt") : undefined;
  if (typeof prompt !== "string") throw new Error(tr("no prompt is waiting for this task"));
  const shown = prompt.length > 600 ? `${prompt.slice(0, 300)}\n${tr("… ({0} characters not shown) …", prompt.length - 600)}\n${prompt.slice(-300)}` : prompt;
  const ok = await d.ui.confirm(
    tr("Copy the prompt to the clipboard?"),
    `${tr("It will leave this machine only when YOU paste and send it in the provider's chat.")}\n\n${shown}`,
    tr("Copy prompt"),
  );
  if (!ok) return false;
  await d.ui.copy(prompt);
  d.ui.info(tr("CodeMCP: prompt copied. Paste it into the chat, send it yourself, then choose Paste reply."));
  return true;
}

/** Hands the reply back to the task. It is stored as untrusted text with no authority. */
export async function pasteReply(d: FlowDeps, t: TaskRef): Promise<boolean> {
  const identity = d.identity();
  if (!identity) throw new Error(tr("this window is not attached to the gateway yet"));
  const reply = await d.ui.paste(tr("Reply for {0}", t.agentId), tr("Paste the provider's reply. It is kept as untrusted text: it cannot run tools, edit files or commit."));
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
    tr("Open {0} to sign in?", p.name),
    tr("A browser tab opens on {0}. You sign in yourself; CodeMCP never sees or stores your password, cookies or tokens. Choose Done signing in when you are back, then Check.", p.name),
    tr("Open sign-in tab"),
  );
  if (!ok) return;
  await d.gateway("providers.login", { provider: p.id });
}

/** The check reads whether the signed-in composer is visible in your open tab. It reads no page text or cookies. */
/** What the check saw, in words. The reason is one of a fixed set of codes the gateway derives from four booleans. */
const seen = (code: string): string | undefined => {
  switch (code) {
    case "off_provider_host": return tr("the tab is not on the provider's site yet");
    case "challenge": return tr("the page is showing a bot check; finish it in the tab");
    case "login_screen": return tr("the page still shows a sign-in screen");
    case "no_composer": return tr("the page does not show a signed-in screen yet");
    default: return undefined;
  }
};

function outcome(r: Record<string, unknown>): string {
  if (text(r, "status") === "connected_verified") return tr("signed in");
  const why = seen(text(r, "lastErrorCode"));
  return why ? tr("not signed in yet: {0}. The sign-in tab stays open; finish there, then choose Done again.", why) : text(r, "status").replace(/_/g, " ");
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
  const ok = await d.ui.confirm(tr("Disconnect {0}?", p.name), tr("CodeMCP forgets that you are connected and closes its tabs. Your account is not signed out of the provider's site in your own browser."), tr("Disconnect"));
  if (ok) await d.gateway("providers.disconnect", { provider: p.id });
}

export async function providerForget(d: FlowDeps, p: ProviderRef): Promise<void> {
  const ok = await d.ui.confirm(tr("Forget {0} sign-in data?", p.name), tr("Deletes the sign-in profile CodeMCP kept for this provider (only used with an installed browser you chose). You will have to sign in again."), tr("Forget"));
  if (ok) await d.gateway("providers.forget", { provider: p.id });
}
