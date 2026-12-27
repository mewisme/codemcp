// What the Control Center shows, as plain data: blocks of sanitized text and allowlisted buttons. Built from the same
// summaries as the sidebar. Only the facts of the page being shown are included (the host fetches nothing else), and no token,
// key, cookie, URL query or local path is ever put in a block.
import type { Health, UiState } from "../models.js";
import type { Route } from "./actions.js";
import type { Block, Forms, Page } from "./blocks.js";
import { operationsHead, operationsPage, type OpTab } from "./pages-core.js";
import { permissionsHead, permissionsPage } from "./permissions-page.js";
import { managedBlocks, managedDetailPage } from "./managed-page.js";
import { backendsBlocks, type BackendsTab } from "./backends-page.js";
import type { EndpointsView } from "./endpoints-page.js";
import { browserBlocks, browserHead, type BrowserTab } from "./browser-page.js";
import { activityHead, traceCallPage } from "./activity-page.js";
import { authenticationBlocks, type AuthFormView, type AuthTab } from "./oauth-page.js";
import { connectionsBlocks, connectionsHead, type ConnTab } from "./connections-page.js";
import { freshTokensView, type TokensView } from "./tokens-page.js";
import { telegramBlocks, telegramHead, telegramTopics, type TelegramEphemeral, type TelegramTab } from "./telegram-page.js";
import { settingsBlocks } from "./settings-page.js";
import { modeWords, policyView } from "./selectors.js";
import { whatsNewBlocks, whatsNewHead } from "./whats-new-page.js";
import { runtimesBlocks, runtimesHead, type RuntimeTab } from "./runtimes-page.js";
import { plansBlocks, plansHead, type PlanTab } from "./plans-page.js";
import { capabilitiesBlocks, capabilitiesHead, capabilitiesTopics, type CapTab, type CapToolFilter } from "./capabilities-page.js";
import { overview, overviewHead } from "./overview-page.js";
import { agents } from "./agents-page.js";
import { about, aboutHead, diagnostics, diagnosticsHead } from "./system-pages.js";
import { activity, capabilities, changes, memory, reviews, skills } from "./tools-pages.js";
import { agentTabs } from "./tabs.js";
import { titleOf } from "./titles.js";
import type { AgentGroup } from "./selectors.js";
import type { Topic } from "./store.js";

export interface ViewState {
  agentFilter: AgentGroup | "all";
  selectedAgent?: string;
  activityFilter: string;
  /** Operations page: kind filter (`all` or an operation kind), state filter and the row whose details are open. */
  opKind: string;
  opState: "all" | "active" | "ended" | "unknown";
  selectedOperation?: string | undefined;
  /** Operations page: the section being shown and the caller filter (`all` or a key made from a caller's name). */
  opTab: OpTab;
  opCaller: string;
  /** Runtimes page: the section being shown. */
  runtimeTab: RuntimeTab;
  /** Connections page: the first row of the authorized-clients page being shown. */
  oauthOffset: number;
  /** Managed agents page: the agent whose details are open. */
  selectedManaged?: string | undefined;
  /** Plans page: the plan whose details are open and the section being shown. */
  selectedPlan?: string | undefined;
  planTab: PlanTab;
  /** Authentication page: the section being shown. */
  authTab: AuthTab;
  /** Bearer tokens tab: the status filter and the open form. */
  tokens: TokensView;
  /** Sign-in tab: the host's answer to the last Save of the authentication switches. */
  authForm?: AuthFormView | undefined;
  /** Connections page: the transport being shown. */
  connTab: ConnTab;
  /** Permissions page: the mode being looked at (never applied by looking) and whether the comparison is shown. */
  permissionPreview?: string | undefined;
  /** Counts deep links to a selected item, so its details expand again even when the selection did not change. */
  reveal?: number | undefined;
  backendsTab: BackendsTab;
  /** Model endpoints: which profile, form or list is open, and the backend the reader came from. */
  endpointsView?: EndpointsView | undefined;
  /** Browser page: the section being shown. */
  browserTab: BrowserTab;
  /** Settings page: the search words. */
  settingsQuery: string;
  /** Telegram page: the section being shown, and the activity type filter (`all` or a type present on the page). */
  telegramTab: TelegramTab;
  telegramActivityType: string;
  /** Capabilities page: the section being shown, the server whose details are open and the search words. */
  capTab: CapTab;
  capSelected?: string | undefined;
  capQuery: string;
  capFilter?: CapToolFilter | undefined;
  capAttentionPage?: number | undefined;
  /** Set while the window-wide list of drafts is open: its page, from 0. */
  draftsPage?: number | undefined;
}
export const freshView = (): ViewState => ({ planTab: "draft", agentFilter: "all", activityFilter: "", opKind: "all", opState: "all", opTab: "running", opCaller: "all", runtimeTab: "runtimes", oauthOffset: 0, authTab: "methods", tokens: freshTokensView(), connTab: "overview", backendsTab: "backends", browserTab: "overview", settingsQuery: "", telegramTab: "overview", telegramActivityType: "all", capTab: "overview", capQuery: "" });

/** `eph` is what a page may show that never lives in the shared state (the Telegram pairing code): given only while that page is on screen. */
export function pageOf(route: Route, st: UiState, v: ViewState, forms: Forms = new Map(), eph: TelegramEphemeral = {}): Page {
  const blocks: Block[] = (() => {
    switch (route) {
      case "overview": return overview(st);
      case "operations": return operationsPage(st, v);
      case "permissions": return permissionsPage(st, v.permissionPreview);
      case "agents": return agents(st, v);
      case "managed": return [agentTabs("managed", st.agents?.length), ...managedBlocks(st)];
      case "backends": return backendsBlocks(st, v.backendsTab, forms, v.endpointsView);
      case "browser": return browserBlocks(st, v.browserTab, forms);
      case "telegram": return telegramBlocks(st, v.telegramTab, eph, v.telegramActivityType);
      case "connections": return connectionsBlocks(st, v.connTab, forms);
      case "authentication": return authenticationBlocks(st, v.authTab, v.tokens, v.authForm);
      case "settings": return settingsBlocks(v.settingsQuery, forms, st.snapshot, modeWords(policyView(st)));
      case "runtimes": return runtimesBlocks(st, forms, v.runtimeTab);
      case "diagnostics": return diagnostics(st);
      case "about": return about(st);
      case "whatsNew": return whatsNewBlocks(st.snapshot);
      case "tools.activity": return activity(st);
      case "tools.reviews": return reviews(st);
      case "tools.changes": return changes(st);
      case "tools.capabilities": return capabilities(st);
      case "tools.skills": return skills(st);
      case "tools.memory": return memory(st);
      case "plans": return plansBlocks(st, v);
      case "capabilities": return capabilitiesBlocks(st, v);
      case "managed.detail": return managedDetailPage(st, v.selectedManaged).blocks;
      case "tools.call": return traceCallPage(st).blocks;
    }
  })();
  const title = route === "managed.detail" ? managedDetailPage(st, v.selectedManaged).title : route === "tools.call" ? traceCallPage(st).title : titleOf(route);
  const accessHead = route === "permissions" ? permissionsHead(st) : route === "connections" ? connectionsHead() : undefined;
  const workHead = route === "operations" ? operationsHead(st) : route === "runtimes" ? runtimesHead() : route === "tools.activity" ? activityHead() : route === "plans" ? plansHead(st, v) : route === "capabilities" ? capabilitiesHead(v.capTab) : undefined;
  const head = workHead ?? accessHead ?? (route === "browser" ? browserHead(st) : route === "telegram" ? telegramHead(st)
    : route === "overview" ? overviewHead(st) : route === "diagnostics" ? diagnosticsHead() : route === "about" ? aboutHead() : route === "whatsNew" ? whatsNewHead(st.snapshot) : undefined);
  return { route, title, blocks, ...(head ? { head } : {}) };
}

/** Which remote facts a page needs: the host fetches only these while it is shown. */
export function topicsFor(route: Route, v?: Pick<ViewState, "telegramTab" | "selectedPlan"> & Partial<Pick<ViewState, "capTab">>): Topic[] {
  switch (route) {
    case "overview": return ["agents", "accounts", "info", "operations", "policy", "approvals", "plans", "runtimes", "browserHub"];
    case "operations": return ["operations", "approvals", "logs"];
    case "permissions": return ["policy"];
    case "agents": return ["agents", "accounts"];
    case "managed": return ["managed"];
    case "backends": return ["managed", "endpoints", "accounts", "browserHub"];
    case "managed.detail": return ["managed", "managedDetail"];
    case "tools.call": return ["trace", "changes", "logs"];
    case "browser": return ["accounts", "browserHub"];
    case "telegram": return telegramTopics(v?.telegramTab ?? "overview");
    case "connections": return ["info", "authPolicy"];
    case "authentication": return ["info", "oauth", "oauthGrants", "oauthClients", "tokens", "authPolicy"];
    case "settings": return ["policy"];
    case "runtimes": return ["runtimes"];
    case "diagnostics": return ["info", "accounts"];
    case "about": return ["info"];
    case "whatsNew": return [];
    case "capabilities": return capabilitiesTopics(v?.capTab ?? "overview");
    case "tools.activity": return ["trace", "changes", "logs"];
    case "tools.reviews": return ["work"];
    case "tools.changes": return ["changes"];
    case "tools.capabilities": return ["capabilities", "info", "oauth", "operations"];
    case "tools.skills": return ["skills"];
    case "tools.memory": return ["memory"];
    case "plans": return v?.selectedPlan !== undefined ? ["plans", "planDetail", "planSessions"] : ["plans", "planSessions"];
  }
}

export type { Health };