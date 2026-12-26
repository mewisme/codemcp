// The name of each route.
import { t } from "../../i18n.js";
import type { Route } from "./actions.js";

export function titleOf(route: Route): string {
  switch (route) {
    case "overview": return t("common.overview");
    case "operations": return t("common.operations");
    case "permissions": return t("common.permissions");
    case "connections": return t("presentation.connections_page.connections");
    case "authentication": return t("presentation.pages.authentication");
    case "settings": return t("presentation.pages.settings");
    case "runtimes": return t("presentation.pages.runtimes_assets");
    case "agents": return t("presentation.pages.agents");
    case "managed": return t("presentation.pages.managed_agents");
    case "backends": return t("presentation.pages.agent_backends");
    case "browser": return t("common.browser");
    case "telegram": return t("presentation.pages.telegram");
    case "diagnostics": return t("common.diagnostics");
    case "about": return t("presentation.pages.about");
    case "whatsNew": return t("presentation.whats_new.title");
    case "tools.activity": return t("presentation.pages.activity_approvals");
    case "tools.reviews": return t("presentation.pages.reviews_experiments");
    case "tools.changes": return t("presentation.activity_page.changes");
    case "tools.capabilities": return t("presentation.pages.runtime_features");
    case "capabilities": return t("presentation.pages.capabilities");
    case "tools.skills": return t("presentation.pages.skills");
    case "tools.memory": return t("presentation.pages.memory");
    case "plans": return t("presentation.plans_page.plans");
    case "managed.detail": return t("presentation.pages.managed_agents");
    case "tools.call": return t("presentation.activity_page.tool_calls");
  }
}
