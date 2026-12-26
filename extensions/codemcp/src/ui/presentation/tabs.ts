// The section tabs two pages share.
import { t } from "../../i18n.js";
import type { Block } from "./blocks.js";

/** The two halves of the Agents home: chat tasks you drive by hand and managed agents CodeMCP runs. Each tab is a route; the sidebar entry stays on Agents for both. */
export const agentTabs = (route: "agents" | "managed", chatTasks?: number): Block => ({ t: "tabs", label: t("presentation.pages.agents"), items: [
  { label: t("presentation.pages.chat_tasks_2"), route: "agents", active: route === "agents", ...(chatTasks ? { count: chatTasks } : {}) },
  { label: t("presentation.pages.managed_agents"), route: "managed", active: route === "managed" },
] });
