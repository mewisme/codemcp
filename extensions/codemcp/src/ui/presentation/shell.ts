// The Control Center's frame: the workspace, the gateway, the grouped menus and the index "Find a page" searches.
import type { UiState } from "../models.js";
import { t } from "../../i18n.js";
import { activityOf } from "./activity-status.js";
import type { ActionId, Route } from "./actions.js";
import type { FindEntry, NavGroup, NavGroupId, NavItem, Shell, Tone } from "./blocks.js";
import { agentSummaries, approvalsWaiting, readiness, workspaceSummary } from "./selectors.js";
import { oauthView } from "./oauth-page.js";
import { titleOf } from "./titles.js";
import { BACKENDS_TABS, tabLabel as backendsTab } from "./backends-page.js";
import { BROWSER_TABS, tabLabel as browserTab } from "./browser-page.js";
import { CONN_TABS, tabLabel as connTab } from "./connections-page.js";
import { AUTH_TABS, authTabLabel } from "./oauth-page.js";
import { TELEGRAM_TABS, tabLabel as telegramTab } from "./telegram-page.js";
import { PLAN_TABS, tabLabel as planTab } from "./plans-page.js";
import { CAP_TABS, tabLabel as capTab } from "./capabilities-page.js";

/** Plans an agent submitted that wait for the person's review. */
const pendingPlans = (st: UiState): number => st.plans?.filter((p) => p.status === "in_review" && !p.archived).length ?? 0;

const isTools = (r: Route): boolean => r.startsWith("tools.");

/** What a page is for, in the words "Find a page" shows. */
function pageText(route: Route): string {
  switch (route) {
    case "overview": return t("ui.nav_page.overview");
    case "operations": return t("ui.nav_page.operations");
    case "agents": return t("ui.nav_page.agents");
    case "managed": return t("ui.nav_page.managed");
    case "plans": return t("ui.nav_page.plans");
    case "capabilities": return t("ui.nav_page.capabilities");
    case "tools.activity": return t("ui.nav_page.tools_activity");
    case "tools.reviews": return t("ui.nav_page.tools_reviews");
    case "tools.changes": return t("ui.nav_page.tools_changes");
    case "tools.capabilities": return t("ui.nav_page.tools_capabilities");
    case "tools.skills": return t("ui.nav_page.tools_skills");
    case "tools.memory": return t("ui.nav_page.tools_memory");
    case "connections": return t("ui.nav_page.connections");
    case "authentication": return t("ui.nav_page.authentication");
    case "permissions": return t("ui.nav_page.permissions");
    case "backends": return t("ui.nav_page.backends");
    case "browser": return t("ui.nav_page.browser");
    case "telegram": return t("ui.nav_page.telegram");
    case "runtimes": return t("ui.nav_page.runtimes");
    case "diagnostics": return t("ui.nav_page.diagnostics");
    case "settings": return t("ui.nav_page.settings");
    case "whatsNew": return t("ui.nav_page.whats_new");
    case "about": return t("ui.nav_page.about");
    default: return "";
  }
}

const GROUPS: { id: NavGroupId; icon: string; routes: Route[] }[] = [
  { id: "overview", icon: "home", routes: ["overview"] },
  { id: "work", icon: "pulse", routes: ["operations", "agents", "plans", "tools.activity"] },
  { id: "access", icon: "shield", routes: ["connections", "authentication", "permissions"] },
  { id: "integrations", icon: "plug", routes: ["capabilities", "backends", "browser", "telegram"] },
  { id: "system", icon: "terminal", routes: ["runtimes", "diagnostics", "settings", "whatsNew", "about"] },
];

const ICONS: Partial<Record<Route, string>> = { overview: "home", operations: "pulse", agents: "comment-discussion", plans: "notebook", "tools.activity": "tools", connections: "plug", authentication: "key", permissions: "shield", backends: "server-environment", browser: "browser", telegram: "comment", runtimes: "server-process", diagnostics: "debug-alt", settings: "settings-gear", whatsNew: "megaphone", about: "info", capabilities: "extensions" };

function groupWords(id: NavGroupId): { label: string; description: string } {
  switch (id) {
    case "overview": return { label: t("common.overview"), description: t("ui.nav_group.overview") };
    case "work": return { label: t("ui.nav.work"), description: t("ui.nav_group.work") };
    case "access": return { label: t("ui.nav.access"), description: t("ui.nav_group.access") };
    case "integrations": return { label: t("presentation.pages.integrations"), description: t("ui.nav_group.integrations") };
    case "system": return { label: t("ui.nav.system"), description: t("ui.nav_group.system") };
  }
}

const navTitle = (to: Route): string => (to === "tools.activity" ? t("presentation.pages.tools_data") : titleOf(to));

/** Pages, then the sections inside them, then the Tools & data destinations: every place a person can be sent. */
function findEntries(): FindEntry[] {
  const out: FindEntry[] = [];
  for (const g of GROUPS) {
    for (const route of g.routes) {
      out.push({ id: route, group: g.id, trail: [groupWords(g.id).label], title: navTitle(route), text: pageText(route), route });
    }
  }
  const work = groupWords("work").label;
  out.push({ id: "managed", group: "work", trail: [work, titleOf("agents")], title: titleOf("managed"), text: pageText("managed"), route: "managed" });
  for (const r of ["tools.activity", "tools.reviews", "tools.changes", "tools.capabilities", "tools.skills", "tools.memory"] as const) {
    out.push({ id: `${r}#tab`, group: "work", trail: [work, t("presentation.pages.tools_data")], title: titleOf(r), text: pageText(r), route: r });
  }
  const tabs = <T extends string>(route: Route, group: NavGroupId, ids: readonly T[], label: (id: T) => string, action: ActionId): void => {
    for (const id of ids.slice(1)) out.push({ id: `${route}.${id}`, group, trail: [groupWords(group).label, titleOf(route)], title: label(id), text: pageText(route), route, action, target: id });
  };
  tabs("plans", "work", PLAN_TABS, planTab, "ui.plans.tab");
  tabs("capabilities", "integrations", CAP_TABS, capTab, "ui.capabilities.tab");
  tabs("connections", "access", CONN_TABS, connTab, "ui.connections.tab");
  tabs("authentication", "access", AUTH_TABS, authTabLabel, "ui.auth.tab");
  tabs("backends", "integrations", BACKENDS_TABS, backendsTab, "ui.backends.tab");
  tabs("browser", "integrations", BROWSER_TABS, browserTab, "ui.browser.tab");
  tabs("telegram", "integrations", TELEGRAM_TABS, telegramTab, "ui.telegram.tab");
  return out;
}

export function shellOf(st: UiState, route: Route): Shell {
  const r = readiness(st);
  const w = workspaceSummary(st.snapshot);
  const needs = st.agents ? agentSummaries(st.agents, st.now).filter((a) => a.group === "needs").length : 0;
  const waiting = approvalsWaiting(st);
  const pending = st.telegram?.counts.pending ?? 0;
  const badges: Partial<Record<Route, { badge: number; badgeLabel: string }>> = {
    operations: { badge: waiting, badgeLabel: t("common.approvals_waiting", { count: waiting }) },
    plans: { badge: pendingPlans(st), badgeLabel: t("presentation.plans_page.plans_waiting_for_your_review", { value: pendingPlans(st) }) },
    agents: { badge: needs, badgeLabel: t("presentation.pages.need_you", { count: needs }) },
    authentication: { badge: oauthView(st).pending, badgeLabel: t("presentation.pages.oauth_connections_awaiting_approval", { count: oauthView(st).pending }) },
    telegram: { badge: pending, badgeLabel: pending === 1 ? t("presentation.pages.n_1_pairing_request_awaiting_review") : t("presentation.pages.pairing_requests_awaiting_review", { value: pending }) },
  };
  const item = (to: Route): NavItem => {
    const active = to === route || (to === "tools.activity" && isTools(route)) || (to === "agents" && route === "managed");
    const b = badges[to];
    return { route: to, label: navTitle(to), icon: ICONS[to] ?? "circle-outline", active, ...(b && b.badge > 0 ? b : {}) };
  };
  const nav: NavGroup[] = GROUPS.map((group) => ({ id: group.id, icon: group.icon, ...groupWords(group.id), items: group.routes.map(item) }));
  return {
    headline: r.headline,
    tone: r.tone,
    workspace: { name: w.title, status: w.status, tone: w.tone as Tone, icon: w.icon },
    activity: activityOf(st),
    nav,
    find: findEntries(),
  };
}

/** The shell of a details tab: the page alone. */
export const detailShell = (): Shell => ({ headline: "", tone: "neutral", workspace: { name: "", status: "", tone: "neutral", icon: "" }, activity: { trigger: { status: "", tone: "neutral", icon: "" }, rows: [], links: [] }, nav: [], find: [], detail: true });
