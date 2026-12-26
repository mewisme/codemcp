// The Chat tasks page (the first half of Agents): the task list on the left, the selected task and its next step on the right.
import { redactReport, type UiState } from "../models.js";
import { t } from "../../i18n.js";
import { manualChatNote, manualChatSteps, plain } from "./copy.js";
import type { Button } from "./actions.js";
import type { Block, Row } from "./blocks.js";
import { agentSummaries, groupLabel, type AgentGroup, type AgentSummary } from "./selectors.js";
import { badge, capped, MAX_ROWS } from "./common.js";
import type { ViewState } from "./pages.js";
import { agentTabs } from "./tabs.js";

const FILTERS: (AgentGroup | "all")[] = ["all", "needs", "active", "blocked", "finished"];
const filterLabel = (f: AgentGroup | "all"): string => (f === "all" ? t("presentation.pages.all_tasks") : groupLabel(f));

interface Step { title: string; text?: string; button: Button; buttons: Button[]; note?: string }

/** The one thing to do with this task now, if there is one: never more than one primary, and only an action that is valid in this state. */
function nextStep(a: AgentSummary): Step | undefined {
  const primary = a.actions.find((x) => x.primary === true);
  const copy: Button = { label: t("presentation.selectors.copy_prompt"), icon: "copy", action: "agent.copyPrompt", target: a.agentId };
  const reply: Button = { label: t("presentation.pages.view_reply"), icon: "eye", action: "agent.viewResult", target: a.agentId };
  const rest = a.actions.filter((x) => x !== primary && !x.danger && x.action !== "ui.agent.select");
  const extra = a.hasResult ? [reply] : [];
  const detail = a.detail === undefined ? {} : { text: a.detail };
  switch (primary?.action) {
    case "agent.openChat": return { title: t("presentation.pages.open_a_private_chat"), text: t("presentation.pages.codemcp_copies_the_prompt_you_choose"), button: primary, buttons: [copy, ...rest, ...extra], note: t("presentation.pages.after_you_receive_a_reply_return") };
    case "agent.pasteReply": return { title: t("presentation.pages.paste_the_reply"), ...detail, button: primary, buttons: [...rest, ...extra] };
    case "account.login": return { title: t("presentation.pages.sign_in_to", { provider: a.providerName }), ...detail, button: primary, buttons: [...rest, ...extra] };
  }
  const again = a.actions.find((x) => x.action === "agent.revive");
  if (again !== undefined) return { title: t("presentation.pages.start_the_task_again"), ...detail, button: again, buttons: extra };
  if (a.hasResult) return { title: t("presentation.pages.read_the_reply"), ...detail, button: reply, buttons: rest.map((x): Button => ({ ...x, primary: false })) };
  return undefined;
}

function agentDetail(a: AgentSummary): Block[] {
  // Cancelling belongs to this task and is rare: it waits in the task's own menu, and the command confirms with its name.
  const cancel = a.actions.find((x) => x.action === "agent.cancel");
  const b: Block[] = [
    { t: "status", status: badge(a), ...(cancel ? { menu: [cancel] } : {}) },
    { t: "heading", text: plain(a.purpose, 300), level: 3 },
    { t: "text", small: true, text: [a.providerName, a.mode ?? t("presentation.pages.no_chat_opened_yet"), t("presentation.pages.attempt_number", { attempt: a.attempt })].join(" · ") },
  ];
  const step = nextStep(a);
  if (step === undefined) {
    if (a.detail) b.push({ t: "text", text: a.detail });
  } else {
    b.push({ t: "heading", text: t("presentation.pages.your_next_step"), level: 2 });
    b.push({ t: "card", tone: a.tone, title: step.title, ...(step.text ? { text: step.text } : {}), button: step.button, ...(step.buttons.length ? { buttons: step.buttons } : {}) });
    if (step.note) b.push({ t: "text", small: true, text: step.note });
  }
  b.push({ t: "disclosure", summary: t("presentation.pages.task_details"), blocks: [{ t: "facts", items: [
    { k: t("presentation.backends_page.backend"), v: a.providerName },
    ...(a.updated ? [{ k: t("common.updated"), v: a.updated }] : []),
    { k: t("presentation.pages.task_id"), v: plain(a.agentId, 40) },
    ...(a.parentId ? [{ k: t("presentation.pages_core.subtask_of"), v: plain(a.parentId, 40) }] : []),
    { k: t("presentation.pages.reply"), v: a.hasResult ? t("presentation.pages.stored_as_untrusted_text_it_cannot") : t("presentation.managed_page.none_yet") },
  ] }] });
  return b;
}

const rowOf = (a: AgentSummary, selected: boolean): Row => {
  const next = a.group === "needs" ? a.actions[0]?.label : undefined;
  return { id: a.id, title: plain(a.purpose, 100), text: [next ?? a.status, a.updated].filter(Boolean).join(" · "), selected, go: { label: t("common.details"), action: "ui.agent.select", target: a.agentId } };
};

export function agents(st: UiState, v: ViewState): Block[] {
  const blocks: Block[] = [
    agentTabs("agents", st.agents?.length),
    { t: "disclosure", summary: t("presentation.pages.how_chat_tasks_work"), blocks: [{ t: "text", text: manualChatNote() }, { t: "steps", label: t("presentation.pages.how_a_chat_task_works"), items: manualChatSteps() }] },
  ];
  if (!st.agents) {
    blocks.push({ t: "card", tone: "warn", icon: "warning", title: t("presentation.pages.chat_tasks_are_unavailable"), text: st.agentsError ? plain(redactReport(st.agentsError), 200) : t("presentation.pages.the_workspace_host_has_not_answered"), button: { label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" } });
    return blocks;
  }
  const all = agentSummaries(st.agents, st.now);
  if (all.length === 0) {
    blocks.push({ t: "card", tone: "neutral", icon: "comment-discussion", title: t("common.no_chat_tasks_yet"), text: t("presentation.pages.when_an_mcp_client_starts_a"), button: { label: t("presentation.pages.set_up_an_account"), icon: "account", route: "backends" } });
    return blocks;
  }
  const count = (f: AgentGroup | "all"): number => (f === "all" ? all.length : all.filter((a) => a.group === f).length);
  const shown = all.filter((a) => v.agentFilter === "all" || a.group === v.agentFilter);
  const explicit = shown.find((a) => a.agentId === v.selectedAgent);
  const selected = explicit ?? shown[0];
  const list: Block[] = [{ t: "toolbar", label: t("presentation.pages.show"), pickers: [{ id: "agentFilter", label: t("presentation.pages.show"), value: v.agentFilter, action: "ui.agent.filter", options: FILTERS.map((f) => ({ value: f, label: `${filterLabel(f)} (${count(f)})` })) }] }];
  const visible = capped(shown, MAX_ROWS, (a) => a.agentId === selected?.agentId);
  const group = (label: string, items: AgentSummary[], total: number): void => {
    if (items.length === 0) return;
    list.push({ t: "heading", text: t("presentation.pages.group_total", { group: label, total }), level: 2 });
    list.push({ t: "rows", label, items: items.map((a) => rowOf(a, a.agentId === selected?.agentId)) });
  };
  if (v.agentFilter === "all") {
    group(groupLabel("needs"), visible.filter((a) => a.group === "needs"), count("needs"));
    group(t("presentation.pages.other_tasks"), visible.filter((a) => a.group !== "needs"), count("all") - count("needs"));
  } else if (visible.length > 0) group(groupLabel(v.agentFilter), visible, shown.length);
  else list.push({ t: "rows", label: t("presentation.pages.chat_tasks"), items: [], empty: { title: t("presentation.pages.nothing_in_this_group"), text: t("presentation.pages.choose_another_group_above") } });
  if (shown.length > MAX_ROWS) list.push({ t: "text", small: true, text: t("common.showing_of", { count: MAX_ROWS, total: shown.length }) });
  blocks.push({
    t: "split", label: t("presentation.pages.chat_tasks"), primary: list, detail: selected ? agentDetail(selected) : [],
    ...(explicit ? { detailKey: explicit.agentId } : {}),
    ...(v.reveal !== undefined ? { reveal: v.reveal } : {}),
  });
  return blocks;
}
