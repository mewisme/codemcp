/**
 * The person's side of a browser chat task and of a provider's sign-in.
 *
 * CodeMCP never sends a prompt to a provider and never reads a reply from a page: the person opens a private chat, copies
 * the prompt, sends it in the provider's own page and pastes the reply back. Every step here is an explicit user action
 * behind a prompt that says what happens, and nothing in this module starts a browser on its own.
 */
import { sanitizeDiagnostic } from "@codemcp/protocol";
import { t } from "../i18n.js";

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
const message = (e: unknown): string => sanitizeDiagnostic(e instanceof Error ? e.message : t("common.request_failed"));

const modeWord = (mode: string): string | undefined => (mode === "temporary-chat-unpersonalized" ? t("presentation.copy.temporary_chat") : mode === "incognito-chat" ? t("presentation.copy.incognito") : undefined);

/**
 * Opens a NEW private chat for the task and returns once the person may send: the privacy mode was confirmed in the
 * page, or the person explicitly chose an ordinary chat. Returns false when the person stopped or a sign-in is needed.
 */
export async function openPrivateChat(d: FlowDeps, taskRef: TaskRef): Promise<boolean> {
  const identity = d.identity();
  if (!identity) throw new Error(t("ui.manage.this_window_is_not_attached_to"));
  let allowRegular = false;
  let chat: Record<string, unknown>;
  try {
    chat = await d.gateway("providers.chat.open", { provider: taskRef.provider, agentId: taskRef.agentId, attempt: taskRef.attempt });
  } catch (e) {
    const why = message(e);
    if (/sign|log ?in/i.test(why)) {
      await d.host("agents.monitor", { identity, report: taskRef.agentId, kind: "awaiting_login" });
      d.ui.warn(t("ui.task_flow.codemcp_sign_in_to_the_provider", { why }));
    } else {
      d.ui.warn(t("ui.task_flow.codemcp_the_chat_could_not_be_2", { why }));
    }
    return false;
  }
  while (!bool(chat, "readyToSend")) {
    const wanted = modeWord(text(chat, "modeRequested")) ?? t("ui.task_flow.the_provider_s_private_mode");
    const recheck = t("ui.task_flow.re_check");
    const ordinary = t("ui.task_flow.use_an_ordinary_chat");
    const pick = await d.ui.choose(
      t("ui.task_flow.the_chat_is_not_in_yet", { wanted }),
      `${text(chat, "needs")}\n\n${t("ui.task_flow.switch_the_chat_to_in_the", { wanted })}`,
      [recheck, ordinary],
    );
    if (pick === undefined) return false;
    if (pick === ordinary) {
      const ok = await d.ui.confirm(
        t("ui.task_flow.use_an_ordinary_chat_2"),
        t("ui.task_flow.an_ordinary_chat_may_be_saved"),
        t("ui.task_flow.use_ordinary_chat"),
      );
      if (!ok) continue;
      allowRegular = true;
    }
    try {
      chat = await d.gateway("providers.chat.recheck", { agentId: taskRef.agentId, attempt: taskRef.attempt, allowRegular });
    } catch (e) {
      d.ui.warn(t("ui.task_flow.codemcp_the_chat_could_not_be", { value: message(e) }));
      return false;
    }
  }
  await d.host("agents.monitor", { identity, report: taskRef.agentId, kind: "needs_user_action", chatMode: text(chat, "modeUsed") });
  return true;
}

/** Copies the prompt the person has to send. Only after the chat is ready, and only when the person confirms. */
export async function copyPrompt(d: FlowDeps, taskRef: TaskRef): Promise<boolean> {
  const identity = d.identity();
  if (!identity) throw new Error(t("ui.manage.this_window_is_not_attached_to"));
  const out = await d.host("agents.monitor", { identity, prompt: taskRef.agentId });
  const p = out["prompt"];
  const prompt = typeof p === "object" && p !== null ? Reflect.get(p, "prompt") : undefined;
  if (typeof prompt !== "string") throw new Error(t("ui.task_flow.no_prompt_is_waiting_for_this"));
  const shown = prompt.length > 600 ? `${prompt.slice(0, 300)}\n${t("ui.task_flow.characters_not_shown", { value: prompt.length - 600 })}\n${prompt.slice(-300)}` : prompt;
  const ok = await d.ui.confirm(
    t("ui.task_flow.copy_the_prompt_to_the_clipboard"),
    `${t("ui.task_flow.it_will_leave_this_machine_only")}\n\n${shown}`,
    t("presentation.selectors.copy_prompt"),
  );
  if (!ok) return false;
  await d.ui.copy(prompt);
  d.ui.info(t("ui.task_flow.codemcp_prompt_copied_paste_it_into"));
  return true;
}

/** Hands the reply back to the task. It is stored as untrusted text with no authority. */
export async function pasteReply(d: FlowDeps, taskRef: TaskRef): Promise<boolean> {
  const identity = d.identity();
  if (!identity) throw new Error(t("ui.manage.this_window_is_not_attached_to"));
  const reply = await d.ui.paste(t("ui.task_flow.reply_for", { agentId: taskRef.agentId }), t("ui.task_flow.paste_the_provider_s_reply_it"));
  if (reply === undefined || reply.trim() === "") return false;
  await d.host("agents.monitor", { identity, deliver: taskRef.agentId, text: reply });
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
    t("ui.task_flow.open_to_sign_in", { name: p.name }),
    t("ui.task_flow.a_browser_tab_opens_on_you", { name: p.name }),
    t("ui.task_flow.open_sign_in_tab"),
  );
  if (!ok) return;
  await d.gateway("providers.login", { provider: p.id });
}

/** The check reads whether the signed-in composer is visible in your open tab. It reads no page text or cookies. */
/** What the check saw, in words. The reason is one of a fixed set of codes the gateway derives from four booleans. */
const seen = (code: string): string | undefined => {
  switch (code) {
    case "off_provider_host": return t("ui.task_flow.the_tab_is_not_on_the");
    case "challenge": return t("ui.task_flow.the_page_is_showing_a_bot");
    case "login_screen": return t("ui.task_flow.the_page_still_shows_a_sign");
    case "no_composer": return t("ui.task_flow.the_page_does_not_show_a");
    default: return undefined;
  }
};

function outcome(r: Record<string, unknown>): string {
  if (text(r, "status") === "connected_verified") return t("ui.task_flow.signed_in");
  const why = seen(text(r, "lastErrorCode"));
  return why ? t("ui.task_flow.not_signed_in_yet_the_sign", { why }) : text(r, "status").replace(/_/g, " ");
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
  const ok = await d.ui.confirm(t("ui.task_flow.disconnect", { name: p.name }), t("ui.task_flow.codemcp_forgets_that_you_are_connected"), t("common.disconnect"));
  if (ok) await d.gateway("providers.disconnect", { provider: p.id });
}

export async function providerForget(d: FlowDeps, p: ProviderRef): Promise<void> {
  const ok = await d.ui.confirm(t("ui.task_flow.forget_sign_in_data", { name: p.name }), t("ui.task_flow.deletes_the_sign_in_profile_codemcp"), t("presentation.copy.forget"));
  if (ok) await d.gateway("providers.forget", { provider: p.id });
}
